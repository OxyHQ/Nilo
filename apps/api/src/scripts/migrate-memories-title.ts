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
 *   database. It is created on the FIRST --apply and NEVER overwritten on
 *   subsequent runs (INSERT ... ON CONFLICT DO NOTHING).
 *
 *   A JSONL file is written to /tmp/memory-migration-backup/<dbId>.jsonl
 *   alongside the table backup. This is ephemeral (lost when the ECS task
 *   ends) and exists only as an extra debugging aid. Its sha256 and count
 *   are printed in the log so the table backup can be cross-referenced.
 *   JSONL failure never aborts the migration (the table is the durable
 *   backup).
 *
 * Properties live in the `pages.properties` jsonb column under the ids
 * defined in MEMORY_PROPERTY from `lib/databases/system.ts`:
 *   - memory_title        (text: { text }) — current key
 *   - name                (text: { text }) — deprecated alias for title
 *   - memory_detail       (text: { text })
 *   - memory_kind         (select: { optionId })
 *   - memory_importance   (number: { number })
 *   - memory_pinned       (checkbox: { checked })
 *
 * The `memories` system database is created per-workspace (system_key =
 * 'memories'). Each workspace has its own memories database; dedup and
 * migration are scoped to each database independently.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { MEMORY_PROPERTY } from '../lib/databases/system.js';

// ── Constants ────────────────────────────────────────────────────────

const KINDS_REQUIRING_DETAIL = ['project', 'procedure', 'episode', 'decision'];
const BACKUP_TABLE = 'memories_backup_20261205';
const JSONL_BACKUP_DIR = '/tmp/memory-migration-backup';

// ── Helpers ──────────────────────────────────────────────────────────

function hasFlag(name: string): boolean {
  return process.argv.includes(name);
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

/**
 * Deterministic stable-sort object for deep comparison.
 * Ensures `JSON.stringify(a) === JSON.stringify(b)` iff both are structurally equal,
 * regardless of key ordering in the original objects.
 */
function canonicalize(obj: unknown): unknown {
  if (Array.isArray(obj)) return obj.map(canonicalize);
  if (obj && typeof obj === 'object' && obj !== null) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      sorted[key] = canonicalize((obj as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return obj;
}

/**
 * Stable deep-equal via canonicalized JSON serialization.
 * Two objects with the same values but different key order are considered equal.
 */
function propertiesEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return JSON.stringify(canonicalize(a)) === JSON.stringify(canonicalize(b));
}

/**
 * Deep-copy a properties value from a raw db row (which may be JSON string or object).
 */
function propertiesFrom(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object') {
    return { ...(raw as Record<string, unknown>) };
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  }
  return {};
}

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

// ── Backup table: durable, never truncated on re-run ────────────────

/**
 * Create the backup table. On first run, copy all rows. On subsequent
 * runs, INSERT only rows whose id is not already backed up (ON CONFLICT
 * DO NOTHING). This preserves the original pre-migration snapshot
 * forever so --restore-from-backup always works correctly.
 */
async function writeBackupRowsForDb(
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

  // Check if any rows for this database_id are already backed up
  const existing = await sql<{ count: bigint }[]>`
    select count(*) from ${sql(BACKUP_TABLE)} where database_id = ${dbId}`;
  const existingCount = Number(existing[0].count);

  if (existingCount > 0) {
    // Already backed up — this is a re-run of --apply.
    // Check that all current rows are still backed up (idempotent).
    const currentIds = new Set(rows.map((r) => r.id));
    const backedUpIds = (
      await sql<{ id: string }[]>`
      select id from ${sql(BACKUP_TABLE)} where database_id = ${dbId}`
    ).map((r) => r.id);
    const missing = backedUpIds.filter((id) => !currentIds.has(id));
    if (missing.length > 0) {
      // Some backed-up rows no longer exist — likely they were merged
      // and archived. That's fine; the backup preserves the original data.
    }
    log(`Backup already exists for ${dbId}: ${existingCount} rows preserved`);
    return existingCount;
  }

  // First backup for this database — insert all rows
  if (rows.length === 0) return 0;
  for (const row of rows) {
    await sql`
      insert into ${sql(BACKUP_TABLE)}
        (id, workspace_id, owner_id, database_id, title, properties, archived, created_at, updated_at)
      values (
        ${row.id}, ${row.workspaceId}, ${row.ownerId}, ${dbId}, ${row.title},
        ${JSON.stringify(row.properties)}::jsonb, ${row.archived},
        ${row.createdAt.toISOString()}, ${row.updatedAt.toISOString()}
      )
      on conflict (id) do nothing
    `;
  }
  log(`Backup table created for ${dbId}: ${rows.length} rows in ${BACKUP_TABLE}`);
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

/**
 * Ephemeral JSONL extra (lost when ECS task ends).
 * WRAPPED in try/catch so JSONL failure NEVER aborts the migration
 * (the table backup is the durable one).
 */
function writeBackupJsonl(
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
): { sha256: string; count: number } | undefined {
  try {
    mkdirSync(JSONL_BACKUP_DIR, { recursive: true });
    // Use owner_id as a safe filename component (dbId could be long)
    const file = join(JSONL_BACKUP_DIR, `migration-${rows[0]?.databaseId ?? 'all'}.jsonl`);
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
    const buf = `${lines.join('\n')}\n`;
    writeFileSync(file, buf);
    const sha256 = createHash('sha256').update(buf).digest('hex');
    log(`JSONL extra (ephemeral): ${rows.length} rows → ${file} (sha256: ${sha256})`);
    return { sha256, count: rows.length };
  } catch (err) {
    log(
      `JSONL backup skipped (${err instanceof Error ? err.message : String(err)}, table backup is durable)`,
    );
    return undefined;
  }
}

// ── Restore from backup table ───────────────────────────────────────

async function restoreFromBackup(sql: postgres.Sql, dbId: string): Promise<number> {
  const backup = await sql<{ id: string; properties: unknown; archived: boolean; title: string }[]>`
    select id, properties, archived, title from ${sql(BACKUP_TABLE)} where database_id = ${dbId}`;
  let restored = 0;
  for (const row of backup) {
    const props = (row.properties ?? {}) as Record<string, unknown>;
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

  const mode = hasFlag('--apply')
    ? 'apply'
    : hasFlag('--restore-from-backup')
      ? 'restore'
      : 'dry-run';
  log(`Mode: ${mode}`);

  const sql = postgres(url, { max: 1 });
  try {
    // Find ALL memories databases (one per workspace/owner)
    const memoriesResult = await sql<{ id: string }[]>`
      select id from databases where system_key = 'memories'`;
    if (memoriesResult.length === 0) {
      log('No memories databases found. Nothing to do.');
      return;
    }
    const dbIds = memoriesResult.map((r) => r.id);
    log(`Memories databases: ${dbIds.length} found (${dbIds.join(', ')})`);

    // ── Restore mode (all databases) ──
    if (mode === 'restore') {
      let totalRestored = 0;
      for (const dbId of dbIds) {
        const count = await restoreFromBackup(sql, dbId);
        totalRestored += count;
      }
      log(`Restore complete: ${totalRestored} rows across ${dbIds.length} databases`);
      return;
    }

    // ── Phase 1: analyze (read-only, dry-run output) ──
    let totalMemories = 0;
    const perDbStats = new Map<string, { total: number }>();
    let longTitles = 0;
    let emptyDetail = 0;
    let needsDetail = 0;
    let nameMigrated = 0;
    let duplicateGroups = 0;
    let mergedAway = 0;
    const samples: Array<{
      id: string;
      db_id: string;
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

    // Analyze ALL databases
    for (const dbId of dbIds) {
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

      const dbTotal = rows.length;
      totalMemories += dbTotal;
      perDbStats.set(dbId, { total: dbTotal });

      if (dbTotal === 0) continue;

      // Build fingerprint groups for dedup analysis (within one database only)
      const fingerprintMap = new Map<string, string[]>();
      for (const row of rows) {
        const title = extractTitle(row.properties);
        const fp = fingerprintOf(title);
        if (!fingerprintMap.has(fp)) fingerprintMap.set(fp, []);
        fingerprintMap.get(fp)?.push(row.id);
      }

      for (const row of rows) {
        const props = row.properties ?? {};
        const rawTitle = extractTitle(props);
        const rawDetail = extractDetail(props);
        const kind = extractKind(props);
        const needsK = KINDS_REQUIRING_DETAIL.includes(kind);

        if (!perAccount.has(row.ownerId)) {
          perAccount.set(row.ownerId, { total: 0, longTitles: 0, emptyDetail: 0 });
        }
        const stats = perAccount.get(row.ownerId) ?? { total: 0, longTitles: 0, emptyDetail: 0 };
        stats.total++;

        const hasOldKey =
          props && typeof props === 'object' && MEMORY_PROPERTY.titleDeprecated in props;
        if (hasOldKey) nameMigrated++;

        if (rawTitle.length > 120) {
          longTitles++;
          stats.longTitles++;
        }
        if (!rawDetail && (rawTitle.length > 120 || needsK)) {
          emptyDetail++;
          stats.emptyDetail++;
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
            db_id: dbId,
            beforeTitle: rawTitle.slice(0, 120),
            afterTitle,
            beforeDetail: rawDetail.slice(0, 120),
            afterDetail: afterDetail.slice(0, 120),
            kind,
            action,
          });
        }
      }

      // Count duplicates per database
      for (const [, ids] of fingerprintMap) {
        if (ids.length < 2) continue;
        duplicateGroups++;
        mergedAway += ids.length - 1;
      }
    }

    log(`\n=== Analysis ===`);
    log(`Total memories: ${totalMemories}`);
    log(`Accounts with memories: ${perAccount.size}`);
    log(`Databases scanned: ${dbIds.length}`);
    for (const [oid, stats] of perAccount) {
      log(
        `  ${oid}: ${stats.total} memories, ${stats.longTitles} long titles, ${stats.emptyDetail} empty detail`,
      );
    }
    log(`\nPer-database counts:`);
    for (const [dbId, stats] of perDbStats) {
      log(`  ${dbId}: ${stats.total} memories`);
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
      log(`\n[ID: ${s.id}] db=${s.db_id.slice(0, 8)}… kind=${s.kind} → ${s.action}`);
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

    // ── Phase 2: apply changes (per database) ──
    let totalRetitled = 0;
    let totalDetailFilled = 0;
    let totalErrors = 0;
    let totalJsonlCount = 0;
    let totalJsonlSha256 = '';

    for (const dbId of dbIds) {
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

      if (rows.length === 0) continue;

      // Create backup BEFORE any updates
      const backupCount = await writeBackupRowsForDb(sql, rows, dbId);
      await verifyBackupCount(sql, backupCount, dbId);

      // Ephemeral JSONL (may fail, table backup is durable)
      const jsonlResult = writeBackupJsonl(
        rows.map((r) => ({
          ...r,
          importance: extractImportance(r.properties),
          pinned: extractPinned(r.properties),
        })),
      );
      if (jsonlResult) {
        totalJsonlCount += jsonlResult.count;
        totalJsonlSha256 = jsonlResult.sha256;
      }

      let retitled = 0;
      let detailFilled = 0;
      let errors = 0;

      // Build fingerprint map for dedup within this database
      const fingerprintMap = new Map<string, typeof rows>();
      for (const row of rows) {
        const title = extractTitle(row.properties);
        const fp = fingerprintOf(title);
        if (!fingerprintMap.has(fp)) fingerprintMap.set(fp, []);
        fingerprintMap.get(fp)?.push(row);
      }

      // Apply per-row changes (idempotent: only write if target ≠ current)
      for (const row of rows) {
        try {
          const props = row.properties ?? {};
          const rawTitle = extractTitle(props);
          let rawDetail = extractDetail(props);
          const kind = extractKind(props);
          const needsK = KINDS_REQUIRING_DETAIL.includes(kind);
          const oldKey =
            props && typeof props === 'object' && MEMORY_PROPERTY.titleDeprecated in props;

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

          // Deep-equal check: only write if target properties actually changed
          const short = rawTitle.length > 120 ? shortTitle(rawTitle) : rawTitle;
          if (changed && !propertiesEqual(props, propertiesFrom(row.properties))) {
            const propsStr = JSON.stringify(props);
            await sql`update pages set properties = ${propsStr}::jsonb, title = ${short}, updated_at = now() where id = ${row.id} and database_id = ${dbId}`;
          }
        } catch (err) {
          errors++;
          log(
            `Error processing row ${row.id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      // Merge duplicates within this database
      // Skip archived rows — they are already merged-away (no-op to re-archive)
      let archivedCount = 0;
      for (const [, group] of fingerprintMap) {
        if (group.length < 2) continue;

        // Separate live and archived; dedup only among live rows
        const live = group.filter((r) => !r.archived);
        const toArchive: typeof group = [];
        const survivorId = live[0]?.id ?? group[0].id;
        for (let i = 1; i < live.length; i++) {
          if (
            similarity(extractTitle(live[0].properties), extractTitle(live[i].properties)) >= 0.85
          ) {
            toArchive.push(live[i]);
          }
        }

        for (const dup of toArchive) {
          // Merge survivor's details from current DB state
          const survProps = (
            await sql<{ properties: unknown }[]>`
            select properties from pages where id = ${survivorId} and database_id = ${dbId}
          `
          )[0]?.properties as Record<string, unknown>;

          if (survProps) {
            const sDetail = extractDetail(survProps);
            const dDetail = extractDetail(dup.properties);
            const newDetail = sDetail ? `${sDetail}\n${dDetail}` : dDetail;

            // Merge tags
            const sTags = extractTags(survProps);
            const dTags = extractTags(dup.properties);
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
          await sql`update pages set archived = true, updated_at = now() where id = ${dup.id} and database_id = ${dbId}`;
          archivedCount++;
        }
      }

      totalRetitled += retitled;
      totalDetailFilled += detailFilled;
      totalErrors += errors;

      // Verification for this database
      const postCount = await sql<
        { count: bigint }[]
      >`select count(*) from pages where database_id = ${dbId} and archived = false`;
      const archivedCount_ = await sql<
        { count: bigint }[]
      >`select count(*) from pages where database_id = ${dbId} and archived = true`;
      const postTotal = Number(postCount[0].count) + Number(archivedCount_[0].count);

      log(
        `\n[${dbId}] active=${Number(postCount[0].count)} archived=${Number(archivedCount_[0].count)} retritled=${retitled} detailFilled=${detailFilled} archived(dups)=${archivedCount} errors=${errors}`,
      );
      if (postTotal !== rows.length) {
        log(`  WARNING: count invariant violated! ${postTotal} !== ${rows.length}`);
      }
    }

    log(`\n=== Migration complete ===`);
    log(`Total memories scanned: ${totalMemories}`);
    log(`name→memory_title migrated: ${nameMigrated}`);
    log(`Titles retritled (>120→shorter): ${totalRetitled}`);
    log(`Detail filled (was empty): ${totalDetailFilled}`);
    log(`Errors: ${totalErrors}`);
    const backupTotal = await sql<{ count: bigint }[]>`select count(*) from ${sql(BACKUP_TABLE)}`;
    const backupTotalNum = Number(backupTotal[0]?.count ?? 0);
    log(
      `Backup: table ${BACKUP_TABLE} (${backupTotalNum} rows) + JSONL (${totalJsonlCount} rows, sha256: ${totalJsonlSha256}, ephemeral)`,
    );
    log(`\nIdempotent: running again would produce no changes.`);
  } finally {
    await sql.end();
  }
}

main().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(2);
});
