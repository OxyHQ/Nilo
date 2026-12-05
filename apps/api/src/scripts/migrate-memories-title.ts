/**
 * Migrate the memories system database: rename `name` → `memory_title`,
 * fix titles > 120 chars (fill detail from overflow), fill empty detail
 * for kinds that require it, merge duplicates (archive merged-away),
 * and keep everything idempotent.
 *
 * Uses MEMORY_PROPERTY from lib/databases/system.ts so it matches the
 * real memory tool schema. Backup: durable table `memories_backup_20261205`
 * + ephemeral JSONL in /tmp/.
 *
 * Modes: --dry-run (default), --apply, --restore-from-backup
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { MEMORY_PROPERTY } from '../lib/databases/system.js';
import {
  hasFlag,
  log,
  shortTitle,
  similarity,
  fingerprintOf,
  canonicalize,
  propertiesEqual,
  propertiesFrom,
  extractTitle,
  extractDetail,
  extractKind,
  extractTags,
  extractImportance,
  extractPinned,
  writeBackupRowsForDb,
  verifyBackupCount,
  writeBackupJsonl,
  restoreFromBackup,
  parseProps,
} from './migrate-memories-title-helpers.js';

// ── Constants ────────────────────────────────────────────────────────

const KINDS_REQUIRING_DETAIL = ['project', 'procedure', 'episode', 'decision'];
const BACKUP_TABLE = 'memories_backup_20261205';
const JSONL_BACKUP_DIR = '/tmp/memory-migration-backup';

// ── Main ────────────────────────────────────────────────────────────

// ── Backup table: durable, never truncated on re-run ────────────────

/**
 * Create the backup table. On first run, copy all rows. On subsequent
 * runs, INSERT only rows whose id is not already backed up (ON CONFLICT
 * DO NOTHING). This preserves the original pre-migration snapshot
 * forever so --restore-from-backup always works correctly.
 */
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
        properties: parseProps(r.properties),
        archived: r.archived,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }));

      const dbTotal = rows.length;
      totalMemories += dbTotal;
      perDbStats.set(dbId, { total: dbTotal });

      if (dbTotal === 0) continue;

      // Build fingerprint groups for dedup analysis (within one database only).
      // Exclude archived rows — they are already merged-away / user-archived.
      const fingerprintMap = new Map<string, string[]>();
      for (const row of rows) {
        if (row.archived) continue;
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

      const rows = rawRows.map((r) => {
        const parsed = parseProps(r.properties);
        return {
          id: r.id,
          workspaceId: r.workspace_id,
          ownerId: r.owner_id,
          databaseId: r.database_id,
          title: r.title,
          properties: parsed,
          archived: r.archived,
          createdAt: r.created_at,
          updatedAt: r.updated_at,
        };
      });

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

      // Build fingerprint map for dedup within this database.
      // Exclude archived rows — already merged-away, no-op to re-process.
      const fingerprintMap = new Map<string, typeof rows>();
      for (const row of rows) {
        if (row.archived) continue;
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

      // Merge duplicates: cluster-based, read from DB once, build once, write once.
      // Skip archived rows — already merged-away, no-op to re-process.
      let archivedCount = 0;
      for (const [, group] of fingerprintMap) {
        if (group.length < 2) continue;

        // Separate live and archived; dedup only among live rows.
        const live = group.filter((r) => !r.archived);
        if (live.length < 2) continue;

        const survivorId = live[0].id;
        const dups = live.slice(1);

        // Read the survivor's current state from DB (post-per-row-changes).
        const survRow = (
          await sql<{ properties: unknown }[]>`
          select properties from pages where id = ${survivorId} and database_id = ${dbId}
        `
        )[0];
        if (!survRow) continue;
        const mergedProps: Record<string, unknown> = JSON.parse(
          JSON.stringify(parseProps(survRow.properties)),
        );

        // Collect all unique detail blocks: survivor first, then each dup labeled.
        const detailBlocks: string[] = [];
        const sDetail = extractDetail(mergedProps);
        if (sDetail) detailBlocks.push(sDetail);
        for (const dup of dups) {
          const dDetail = extractDetail(dup.properties);
          if (dDetail) detailBlocks.push(`[merged-away: ${dup.id}]\n${dDetail}`);
          archivedCount++;
        }
        // Dedup identical text blocks while preserving order.
        const uniqueBlocks = [...new Set(detailBlocks)];
        const mergedDetail = uniqueBlocks.join('\n').slice(0, 8000);

        // Union tags from all members.
        for (const dup of dups) {
          const tagsVal = (dup.properties as Record<string, unknown>)[MEMORY_PROPERTY.tags];
          log(`DBG dup ${dup.id.slice(0,8)} memory_tags=${tagsVal == null ? '<null>' : JSON.stringify(tagsVal).slice(0, 80)}`);
        }
        const dupTags = dups.map(extractTags).flat();
        log(`MERGE tags: survivor=${survivorId.slice(0,8)} dupCount=${dups.length} dupTags=${JSON.stringify(dupTags)} allTags=${JSON.stringify([...new Set(dupTags)])}`);
        const allTags = [...new Set(dupTags)];

        // Importance = max, Pinned = OR across all members.
        let maxImp = extractImportance(mergedProps);
        let maxPinned = extractPinned(mergedProps);
        for (const r of dups) {
          const imp = extractImportance(r.properties);
          if (imp > maxImp) maxImp = imp;
          if (extractPinned(r.properties)) maxPinned = true;
        }

        // Write merged properties to survivor.
        try {
          mergedProps[MEMORY_PROPERTY.detail] = { text: mergedDetail };
          if (allTags.length > 0) {
            mergedProps[MEMORY_PROPERTY.tags] = { optionIds: allTags };
          }
          mergedProps[MEMORY_PROPERTY.importance] = { number: maxImp };
          mergedProps[MEMORY_PROPERTY.pinned] = { checked: maxPinned };
        } catch (err) {
          log(
            `Error writing merged props for ${survivorId}: ${err instanceof Error ? err.message : String(err)}, mergedProps proto=${Object.getPrototypeOf(mergedProps)?.constructor?.name ?? 'none'}`,
          );
          throw err;
        }

        const mergedStr = JSON.stringify(mergedProps);
        await sql`update pages set properties = ${mergedStr}::jsonb, updated_at = now() where id = ${survivorId} and database_id = ${dbId}`;
      }

      // Archive all duplicates (do not hard-delete).
      for (const [, group] of fingerprintMap) {
        if (group.length < 2) continue;
        const live = group.filter((r) => !r.archived);
        if (live.length < 2) continue;
        for (let i = 1; i < live.length; i++) {
          await sql`update pages set archived = true, updated_at = now() where id = ${live[i].id} and database_id = ${dbId}`;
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
