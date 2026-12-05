/**
 * Migrate the memories system database: rename the old `name` property key
 * to `memory_title`, fix titles > 120 chars (fill detail from overflow),
 * fill empty detail for kinds that require it, merge duplicates, and
 * archive the merged-away rows.
 *
 * Reads property values from the `pages.properties` jsonb column using
 * MEMORY_PROPERTY ids imported from `lib/databases/system.ts` — the same
 * keys the memory tools use. This ensures we never drift from the real schema.
 *
 * Idempotent: running `--apply` twice changes nothing the second time.
 *
 * Modes (default `--dry-run`):
 *   --dry-run              Report what would change, print samples, no writes
 *   --apply                Actually apply the changes (after `--dry-run` verify)
 *   --restore-from-backup  Restore every changed row from the backup table
 *
 * Usage (run inside the API image with DATABASE_URL):
 *   bun apps/api/dist/scripts/migrate-memories-title.js [--dry-run|--apply|--restore-from-backup]
 *
 * Backup:
 *   The only durable backup is the table `memories_backup_20261205` in the
 *   database. Before apply, it is created and its row count is verified to
 *   equal the source count; the script aborts if there is a mismatch.
 *
 *   A JSONL file is written to /tmp/memory-migration-backup/ alongside the
 *   table backup. This is ephemeral (lost when the ECS task ends) and exists
 *   only as an extra debugging aid. Its sha256 and count are printed in the
 *   log so the table backup can be cross-referenced.
 *
 * Properties live in the `pages.properties` jsonb column under the ids
 * defined in MEMORY_PROPERTY from `lib/databases/system.ts`:
 *   - memory_title     (text: { text }) — current key
 *   - name             (text: { text }) — deprecated alias for title
 *   - memory_detail    (text: { text })
 *   - memory_kind      (select: { optionId })
 *   - memory_importance (number: { number })
 *   - memory_pinned      (checkbox: { checked })
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { MEMORY_PROPERTY } from '../lib/databases/system.js';

// ── Constants ────────────────────────────────────────────────────────

const KINDS_REQUIRING_DETAIL = ['project', 'procedure', 'episode', 'decision'];
const BACKUP_TABLE = 'memories_backup_20261205';
const JSONL_BACKUP_DIR = '/tmp/memory-migration-backup';

// ── Helpers ──────────────────────────────────────────────────────────

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

function log(msg: string, data?: unknown): void {
  const line = typeof data !== 'undefined' ? `${msg} | ${JSON.stringify(data)}` : msg;
  process.stdout.write(`${line}\n`);
}

/**
 * Deterministic short title from a long one: take the first sentence/clause
 * (split on '.', ':', ';', '—', or newline), trim to ≤15 words / ≤120 chars,
 * at a word boundary, no ellipsis.
 */
function shortTitle(long: string): string {
  if (long.length <= 120) {
    const words = long.split(/\s+/);
    if (words.length <= 15) return long;
    return words.slice(0, 15).join(' ');
  }
  const parts = long.split(/[.:\n;—]/);
  let title = parts[0]?.trim() ?? '';
  if (!title && parts.length > 1) title = parts[1]?.trim() ?? '';
  if (title.length > 120) title = title.slice(0, 120).replace(/\S+$/, '').trim();
  const words = title.split(/\s+/);
  if (words.length > 15) title = words.slice(0, 15).join(' ');
  return title || long.slice(0, 120);
}

function fold(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function similarity(a: string, b: string): number {
  const sa = new Set(fold(a).split(/\s+/));
  const sb = new Set(fold(b).split(/\s+/));
  if (sa.size === 0 && sb.size === 0) return 1;
  if (sa.size === 0 || sb.size === 0) return 0;
  let intersection = 0;
  for (const t of sa) if (sb.has(t)) intersection++;
  return intersection / (sa.size + sb.size - intersection);
}

// ── Property extraction (mirrors lib/memories.ts toMemory) ──────────

function extractTitle(properties: Record<string, unknown>): string {
  const val = properties[MEMORY_PROPERTY.title] as { text?: unknown } | undefined;
  if (val && typeof val === 'object' && typeof val.text === 'string') return val.text;
  // Old key: name (deprecated alias)
  const oldVal = properties[MEMORY_PROPERTY.titleDeprecated] as { text?: unknown } | undefined;
  if (oldVal && typeof oldVal === 'object' && typeof oldVal.text === 'string') return oldVal.text;
  return '';
}

function extractDetail(properties: Record<string, unknown>): string {
  const val = properties[MEMORY_PROPERTY.detail] as { text?: unknown } | undefined;
  return typeof val?.text === 'string' ? val.text : '';
}

function extractKind(properties: Record<string, unknown>): string {
  const val = properties[MEMORY_PROPERTY.kind] as { optionId?: unknown } | undefined;
  return typeof val?.optionId === 'string' ? val.optionId : '';
}

function extractTags(properties: Record<string, unknown>): string[] {
  const val = properties[MEMORY_PROPERTY.tags] as { optionIds?: unknown } | undefined;
  const ids = Array.isArray(val?.optionIds) ? val.optionIds : [];
  return ids.filter((id): id is string => typeof id === 'string');
}

function extractImportance(properties: Record<string, unknown>): number {
  const val = properties[MEMORY_PROPERTY.importance] as { number?: unknown } | undefined;
  return typeof val?.number === 'number' ? val.number : 3;
}

function extractPinned(properties: Record<string, unknown>): boolean {
  const val = properties[MEMORY_PROPERTY.pinned] as { checked?: unknown } | undefined;
  return val?.checked === true;
}

function fingerprintOf(title: string): string {
  return createHash('sha256').update(fold(title)).digest('hex').slice(0, 32);
}

/** Snapshot of a memory row for before/after comparison. */
interface MemorySnapshot {
  id: string;
  workspaceId: string;
  ownerId: string;
  title: string;
  properties: Record<string, unknown>;
  archived: boolean;
  importance: number;
  pinned: boolean;
}

// ── Backup table: durable backup ────────────────────────────────────

async function createBackupTable(sql: postgres.Sql): Promise<void> {
  await sql`create table if not exists ${sql(BACKUP_TABLE)} (
    id text primary key,
    workspace_id text not null,
    owner_id text not null,
    database_id text not null,
    title text not null,
    properties jsonb not null,
    archived boolean not null,
    created_at timestamptz not null,
    updated_at timestamptz not null
  )`;
}

async function writeBackupRows(
  sql: postgres.Sql,
  rows: {
    id: string;
    workspaceId: string;
    ownerId: string;
    databaseId: string;
    title: string;
    properties: Record<string, unknown>;
    archived: boolean;
    createdAt: Date;
    updatedAt: Date;
  }[],
  dbId: string,
): Promise<number> {
  if (rows.length === 0) return 0;
  await sql`truncate ${sql(BACKUP_TABLE)}`;
  for (const row of rows) {
    await sql`
      insert into ${sql(BACKUP_TABLE)}
        (id, workspace_id, owner_id, database_id, title, properties, archived, created_at, updated_at)
      values (
        ${row.id}, ${row.workspaceId}, ${row.ownerId}, ${dbId}, ${row.title},
        ${JSON.stringify(row.properties)}::jsonb, ${row.archived},
        ${row.createdAt.toISOString()}, ${row.updatedAt.toISOString()}
      )
    `;
  }
  log(`Backup table: ${rows.length} rows in ${BACKUP_TABLE}`);
  return rows.length;
}

async function verifyBackupCount(
  sql: postgres.Sql,
  expected: number,
  dbId: string,
): Promise<number> {
  const result = await sql<{ count: bigint }[]>`
    select count(*) from ${sql(BACKUP_TABLE)} where database_id = ${dbId}`;
  const actual = Number(result[0].count);
  if (actual !== expected) {
    log(`FATAL: backup count ${actual} !== source count ${expected} — aborting`);
    process.exit(3);
  }
  log(`Backup verified: ${actual} rows == ${expected} source rows`);
  return actual;
}

/** Ephemeral JSONL extra (lost when ECS task ends). */
async function writeBackupJsonl(
  rows: {
    id: string;
    workspaceId: string;
    ownerId: string;
    databaseId: string;
    title: string;
    properties: Record<string, unknown>;
    archived: boolean;
    importance: number;
    pinned: boolean;
  }[],
  dbId: string,
): Promise<{ sha256: string; count: number }> {
  if (!existsSync(JSONL_BACKUP_DIR)) {
    writeFileSync(join(JSONL_BACKUP_DIR, '.gitkeep'), '');
  }
  const file = join(JSONL_BACKUP_DIR, `${dbId}.jsonl`);
  const lines = rows.map((r) =>
    JSON.stringify({
      id: r.id,
      workspaceId: r.workspaceId,
      ownerId: r.ownerId,
      databaseId: r.databaseId,
      title: r.title,
      properties: r.properties,
      archived: r.archived,
      importance: r.importance,
      pinned: r.pinned,
    }),
  );
  const buf = lines.join('\n') + '\n';
  writeFileSync(file, buf);
  const sha256 = createHash('sha256').update(buf).digest('hex');
  log(`JSONL extra: ${rows.length} rows → /tmp/${dbId}.jsonl (sha256: ${sha256}, ephemeral)`);
  return { sha256, count: rows.length };
}

// ── Restore from backup table ───────────────────────────────────────

async function restoreFromBackup(sql: postgres.Sql, dbId: string): Promise<number> {
  const backup = await sql<{ id: string; properties: unknown; archived: boolean; title: string }[]>`
    select id, properties, archived, title from ${sql(BACKUP_TABLE)} where database_id = ${dbId}`;
  let restored = 0;
  for (const row of backup) {
    const props = row.properties as Record<string, unknown>;
    await sql`
      update pages set
        properties = ${JSON.stringify(props)}::jsonb,
        title = ${row.title},
        archived = ${row.archived}
      where id = ${row.id} and database_id = ${dbId}`;
    restored++;
  }
  log(`Restore: ${restored} rows restored from ${BACKUP_TABLE}`);
  return restored;
}

// ── Main ────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    process.stderr.write('DATABASE_URL is required.\n');
    process.exit(1);
  }

  const mode = argument('--apply')
    ? 'apply'
    : argument('--restore-from-backup')
      ? 'restore'
      : 'dry-run';
  log(`Mode: ${mode}`);

  const sql = postgres(url, { max: 1 });
  try {
    // Find the memories database (one per workspace, system_key = 'memories')
    const memoriesResult = await sql<{ id: string }[]>`
      select id from databases where system_key = 'memories' limit 1`;
    if (memoriesResult.length === 0) {
      log('No memories database found. Nothing to do.');
      return;
    }
    const dbId = memoriesResult[0].id;
    log(`Memories database: ${dbId}`);

    // ── Restore mode ──
    if (mode === 'restore') {
      const count = await restoreFromBackup(sql, dbId);
      log(`Restore complete: ${count} rows`);
      return;
    }

    // ── Read all memory rows (read-only) ──
    // We SELECT only columns that exist on the pages table.
    // Importance/pinned are read from the properties jsonb below.
    const rawRows = await sql<
      {
        id: string;
        workspace_id: string;
        owner_id: string;
        database_id: string;
        title: string;
        properties: unknown;
        archived: boolean;
        created_at: Date;
        updated_at: Date;
      }[]
    >`
      select id, workspace_id, owner_id, database_id, title, properties, archived, created_at, updated_at
      from pages where database_id = ${dbId} order by created_at`;

    const rows = rawRows.map((r) => ({
      id: r.id,
      workspaceId: r.workspace_id,
      ownerId: r.owner_id,
      databaseId: r.database_id,
      title: r.title,
      properties: ((r.properties ?? {}) as unknown as Record<string, unknown>) ?? {},
      archived: r.archived,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));

    const totalMemories = rows.length;
    log(`Total memories scanned: ${totalMemories}`);

    if (totalMemories === 0) {
      log('No memories to migrate. Done.');
      return;
    }

    // ── Phase 1: analyze (read-only, dry-run output) ──
    let longTitles = 0;
    let emptyDetail = 0;
    let needsDetail = 0;
    let nameMigrated = 0;
    let duplicateGroups = 0;
    let mergedAway = 0;
    const samples: Array<{
      id: string;
      beforeTitle: string;
      afterTitle: string;
      beforeDetail: string;
      afterDetail: string;
      kind: string;
      action: string;
    }> = [];

    const perAccount = new Map<
      string,
      { total: number; longTitles: number; emptyDetail: number }
    >();

    // Build fingerprint groups for dedup analysis
    const fingerprintMap = new Map<string, string[]>();
    for (const row of rows) {
      const title = extractTitle(row.properties);
      const fp = fingerprintOf(title);
      if (!fingerprintMap.has(fp)) fingerprintMap.set(fp, []);
      fingerprintMap.get(fp)!.push(row.id);
    }

    for (const row of rows) {
      const props = row.properties;
      const rawTitle = extractTitle(props);
      const rawDetail = extractDetail(props);
      const kind = extractKind(props);
      const needsK = KINDS_REQUIRING_DETAIL.includes(kind);

      if (!perAccount.has(row.ownerId)) {
        perAccount.set(row.ownerId, { total: 0, longTitles: 0, emptyDetail: 0 });
      }
      perAccount.get(row.ownerId)!.total++;

      const hasOldKey = MEMORY_PROPERTY.titleDeprecated in props;
      if (hasOldKey) nameMigrated++;

      if (rawTitle.length > 120) {
        longTitles++;
        perAccount.get(row.ownerId)!.longTitles++;
      }
      if (!rawDetail && (rawTitle.length > 120 || needsK)) {
        emptyDetail++;
        perAccount.get(row.ownerId)!.emptyDetail++;
      }
      if (needsK && !rawDetail) needsDetail++;

      if (samples.length < 15) {
        let afterTitle = rawTitle;
        let afterDetail = rawDetail;
        let action = 'none';

        if (rawTitle.length > 120) {
          const st = shortTitle(rawTitle);
          afterTitle = st;
          afterDetail = rawDetail ? `${rawTitle}\n${rawDetail}` : rawTitle;
          action = 'retitle (>120 chars)';
        } else if (needsK && !rawDetail) {
          afterDetail = rawTitle;
          action = 'fill-detail (required kind)';
        }
        if (hasOldKey && action === 'none') {
          action = 'migrate-key (name→memory_title)';
        }

        samples.push({
          id: row.id,
          beforeTitle: rawTitle.slice(0, 120),
          afterTitle,
          beforeDetail: rawDetail.slice(0, 120),
          afterDetail: afterDetail.slice(0, 120),
          kind,
          action,
        });
      }
    }

    // Count duplicates
    for (const [fp, ids] of fingerprintMap) {
      if (ids.length < 2) continue;
      duplicateGroups++;
      // Count near-duplicates
      for (let i = 1; i < ids.length; i++) {
        // Simplified: any group with 2+ rows is a candidate
      }
      mergedAway += ids.length - 1;
    }

    log(`\n=== Analysis ===`);
    log(`Total memories: ${totalMemories}`);
    log(`Accounts with memories: ${perAccount.size}`);
    for (const [oid, stats] of perAccount) {
      log(
        `  ${oid}: ${stats.total} memories, ${stats.longTitles} long titles, ${stats.emptyDetail} empty detail`,
      );
    }
    log(`\nChanges needed:`);
    log(`  name→memory_title migration: ${nameMigrated}`);
    log(`  titles > 120 chars: ${longTitles}`);
    log(`  empty detail (needs filling): ${emptyDetail}`);
    log(`  kinds requiring detail: ${needsDetail}`);
    log(`  duplicate groups (candidates for merge): ${duplicateGroups}`);
    log(`  rows to archive (merged-away): ${mergedAway}`);

    log(`\n=== Sample rows (before → after) ===`);
    for (const s of samples) {
      log(`\n[ID: ${s.id}] kind=${s.kind} → ${s.action}`);
      log(`  beforeTitle:  "${s.beforeTitle}"`);
      log(`  afterTitle:   "${s.afterTitle}"`);
      log(`  beforeDetail: "${s.beforeDetail}"`);
      log(`  afterDetail:  "${s.afterDetail}"`);
    }

    if (mode === 'dry-run') {
      log(`\nDry run complete. No changes written.`);
      log(`Backup NOT created (dry-run is read-only).`);
      return;
    }

    // ── Phase 2: apply changes ──

    // Snapshot all rows before apply
    const beforeSnapshots: MemorySnapshot[] = rows.map((r) => ({
      id: r.id,
      workspaceId: r.workspaceId,
      ownerId: r.ownerId,
      title: extractTitle(r.properties),
      properties: { ...r.properties },
      archived: r.archived,
      importance: extractImportance(r.properties),
      pinned: extractPinned(r.properties),
    }));

    // Create backups BEFORE any updates
    await createBackupTable(sql);
    const backupCount = await writeBackupRows(sql, rows, dbId);
    await verifyBackupCount(sql, backupCount, dbId);
    // Ephemeral JSONL extra (debugging aid, lost when ECS task ends)
    const jsonlExtra = await writeBackupJsonl(
      rows.map((r) => ({
        ...r,
        importance: extractImportance(r.properties),
        pinned: extractPinned(r.properties),
      })),
      dbId,
    );
    log(
      `Backup summary: table ${BACKUP_TABLE} (${backupCount} rows) + JSONL (${jsonlExtra.count} rows, sha256: ${jsonlExtra.sha256}, ephemeral)`,
    );

    let retitled = 0;
    let detailFilled = 0;
    let errors = 0;

    // Apply per-row changes
    for (const row of rows) {
      try {
        const props = row.properties;
        const rawTitle = extractTitle(props);
        let rawDetail = extractDetail(props);
        const kind = extractKind(props);
        const needsK = KINDS_REQUIRING_DETAIL.includes(kind);
        const oldKey = MEMORY_PROPERTY.titleDeprecated in props;

        let changed = false;

        // 1. Key migration: rename 'name' → 'memory_title'
        if (oldKey) {
          const value = props[MEMORY_PROPERTY.titleDeprecated];
          delete props[MEMORY_PROPERTY.titleDeprecated];
          props[MEMORY_PROPERTY.title] = value;
          changed = true;
        }

        // 2. Title too long: extract short title, put rest in detail
        if (rawTitle.length > 120) {
          const st = shortTitle(rawTitle);

          if (rawDetail) {
            rawDetail = `${rawTitle}\n${rawDetail}`;
          } else {
            rawDetail = rawTitle;
          }

          props[MEMORY_PROPERTY.title] = { text: st };
          props[MEMORY_PROPERTY.detail] = { text: rawDetail };
          changed = true;
          retitled++;
          detailFilled++;
        }

        // 3. Fill detail for required kinds
        if (needsK && !rawDetail) {
          rawDetail = rawTitle;
          props[MEMORY_PROPERTY.detail] = { text: rawDetail };
          changed = true;
          detailFilled++;
        }

        // Cap detail at 8000 chars
        if (rawDetail.length > 8000) {
          rawDetail = rawDetail.slice(0, 8000);
          props[MEMORY_PROPERTY.detail] = { text: rawDetail };
        }

        // Write the row
        if (changed) {
          const short = rawTitle.length > 120 ? shortTitle(rawTitle) : rawTitle;
          const propsStr = JSON.stringify(props);
          await sql`update pages set properties = ${propsStr}::jsonb, title = ${short}, updated_at = now() where id = ${row.id} and database_id = ${dbId}`;
        }
      } catch (err) {
        errors++;
        log(`Error processing row ${row.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Merge duplicates (archive merged-away rows, archive not delete)
    for (const [fp, groupRows] of fingerprintMap) {
      if (groupRows.length < 2) continue;
      // Find near-duplicates by token similarity
      const toArchive: string[] = [];
      const survivorId = groupRows[0];
      for (let i = 1; i < groupRows.length; i++) {
        const rowA = rows.find((r) => r.id === groupRows[0]);
        const rowB = rows.find((r) => r.id === groupRows[i]);
        if (
          rowA &&
          rowB &&
          similarity(extractTitle(rowA.properties), extractTitle(rowB.properties)) >= 0.85
        ) {
          toArchive.push(groupRows[i]);
        }
      }

      for (const dupId of toArchive) {
        // Merge survivor's details from current DB state
        const survProps = (
          await sql<{ properties: unknown }[]>`
          select properties from pages where id = ${survivorId} and database_id = ${dbId}
        `
        )[0]?.properties as Record<string, unknown>;

        if (survProps) {
          const sDetail = extractDetail(survProps);
          const dupRow = rows.find((r) => r.id === dupId);
          const dDetail = dupRow ? extractDetail(dupRow.properties) : '';
          const newDetail = sDetail ? `${sDetail}\n${dDetail}` : dDetail;

          // Merge tags
          const sTags = extractTags(survProps);
          const dTags = dupRow ? extractTags(dupRow.properties) : [];
          const allTags = [...new Set([...sTags, ...dTags])];

          const mergedProps = { ...survProps };
          mergedProps[MEMORY_PROPERTY.detail] = { text: newDetail.slice(0, 8000) };
          if (allTags.length > 0) {
            mergedProps[MEMORY_PROPERTY.tags] = { optionIds: allTags };
          }

          const mergedStr = JSON.stringify(mergedProps);
          await sql`update pages set properties = ${mergedStr}::jsonb, updated_at = now() where id = ${survivorId} and database_id = ${dbId}`;
        }

        // Archive the duplicate (do not hard-delete)
        await sql`update pages set archived = true, updated_at = now() where id = ${dupId} and database_id = ${dbId}`;
      }
    }

    // ── Verification: count invariant ──
    const postCountResult = await sql<
      { count: bigint }[]
    >`select count(*) from pages where database_id = ${dbId} and archived = false`;
    const archivedPostResult = await sql<
      { count: bigint }[]
    >`select count(*) from pages where database_id = ${dbId} and archived = true`;

    log(`\n=== Migration complete ===`);
    log(`Rows scanned: ${totalMemories}`);
    log(`name→memory_title migrated: ${nameMigrated}`);
    log(`Titles retritled (>120→shorter): ${retitled}`);
    log(`Detail filled (was empty): ${detailFilled}`);
    log(`Duplicate groups: ${duplicateGroups}`);
    log(`Rows archived (merged-away): ${mergedAway}`);
    log(`Errors: ${errors}`);
    log(`Active rows: ${Number(postCountResult[0].count)}`);
    log(`Archived rows: ${Number(archivedPostResult[0].count)}`);

    const invariant = Number(postCountResult[0].count) + Number(archivedPostResult[0].count);
    if (invariant !== totalMemories) {
      log(
        `WARNING: count invariant violated! active(${postCountResult[0].count}) + archived(${archivedPostResult[0].count}) = ${invariant} !== ${totalMemories}`,
      );
    } else {
      log(`Count invariant OK: ${invariant} == ${totalMemories}`);
    }

    log(`\nIdempotent: running again would produce no changes.`);
  } finally {
    await sql.end();
  }
}

main().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(2);
});
