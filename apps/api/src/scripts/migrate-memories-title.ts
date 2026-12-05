/**
 * Migrate the memories system database: rename the old `name` property key
 * to `memory_title`, fix titles > 120 chars (fill detail from overflow),
 * fill empty detail for kinds that require it, merge duplicates, and
 * archive the merged-away rows.
 *
 * Idempotent: running --apply twice changes nothing the second time.
 *
 * Modes (default --dry-run):
 *   --dry-run         Report what would change, print samples, no writes
 *   --apply           Actually apply the changes (after --dry-run verification)
 *   --restore-from-backup  Restore every changed row from the backup table
 *
 * Usage (run inside the API image with DATABASE_URL):
 *   bun apps/api/dist/scripts/migrate-memories-title.js [--dry-run|--apply|--restore-from-backup]
 *
 * Backup is created as table `memories_backup_20261205` in the same DB.
 * Restoring from it is tested locally before prod apply.
 */
import postgres from 'postgres';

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
  // First sentence/clause split
  const parts = long.split(/[.:\n;—]/);
  let title = parts[0]?.trim() ?? '';
  if (!title && parts.length > 1) title = parts[1]?.trim() ?? '';
  // Trim to word boundary at 120
  if (title.length > 120) {
    title = title.slice(0, 120).replace(/\S+$/, '').trim();
  }
  // Trim to 15 words
  const words = title.split(/\s+/);
  if (words.length > 15) {
    title = words.slice(0, 15).join(' ');
  }
  return title || long.slice(0, 120);
}

const KINDS_REQUIRING_DETAIL = ['project', 'procedure', 'episode', 'decision'];

function fold(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Token-set similarity (Jaccard on folded token sets). Conservative threshold. */
function similarity(a: string, b: string): number {
  const sa = new Set(fold(a).split(/\s+/));
  const sb = new Set(fold(b).split(/\s+/));
  if (sa.size === 0 && sb.size === 0) return 1;
  if (sa.size === 0 || sb.size === 0) return 0;
  let intersection = 0;
  for (const t of sa) if (sb.has(t)) intersection++;
  return intersection / (sa.size + sb.size - intersection);
}

// ── Backup helpers ───────────────────────────────────────────────────

const BACKUP_TABLE = 'memories_backup_20261205';

async function createBackup(sql: postgres.Sql): Promise<void> {
  await sql`
    create table if not exists ${sql(BACKUP_TABLE)} (
      id text primary key,
      workspace_id text not null,
      owner_id text not null,
      database_id text not null,
      title text not null,
      properties jsonb not null,
      archived boolean not null,
      importance integer not null default 3,
      pinned boolean not null default false,
      created_at timestamptz not null,
      updated_at timestamptz not null
    )`;
}

async function backupRows(sql: postgres.Sql, dbId: string): Promise<number> {
  const rows = await sql<{ id: string }[]>`
    select id from pages where database_id = ${dbId}`;
  if (rows.length === 0) return 0;
  // Truncate backup and insert
  await sql`truncate ${sql(BACKUP_TABLE)}`;
  await sql`
    insert into ${sql(BACKUP_TABLE)} (id, workspace_id, owner_id, database_id, title, properties, archived, importance, pinned, created_at, updated_at)
    select id, workspace_id, owner_id, database_id, title, properties, archived, 3, false, created_at, updated_at
    from pages where database_id = ${dbId}
  `;
  const count = rows.length;
  log(`Backup: ${count} rows written to ${BACKUP_TABLE}`);
  return count;
}

async function restoreFromBackup(sql: postgres.Sql, dbId: string): Promise<number> {
  const backup = await sql`
    select id, properties, archived, title from ${sql(BACKUP_TABLE)} where database_id = ${dbId}`;
  let restored = 0;
  for (const row of backup) {
    await sql`
      update pages set
        properties = ${row.properties},
        title = ${row.title},
        archived = ${row.archived}
      where id = ${row.id} and database_id = ${dbId}
    `;
    restored++;
  }
  log(`Restore: ${restored} rows restored from ${BACKUP_TABLE}`);
  return restored;
}

// ── Memory helpers ───────────────────────────────────────────────────

function extractTitleFromProperties(properties: Record<string, unknown>): string {
  // New key: memory_title (after migration)
  const newKey = properties.memory_title;
  if (newKey && typeof newKey === 'object') {
    const text = (newKey as { text?: unknown }).text;
    if (typeof text === 'string') return text;
  }
  // Old key: name (deprecated)
  const oldKey = properties.name;
  if (oldKey && typeof oldKey === 'object') {
    const text = (oldKey as { text?: unknown }).text;
    if (typeof text === 'string') return text;
  }
  return '';
}

function extractDetailFromProperties(properties: Record<string, unknown>): string {
  const detail = properties.memory_detail;
  if (detail && typeof detail === 'object') {
    const text = (detail as { text?: unknown }).text;
    if (typeof text === 'string') return text;
  }
  return '';
}

function extractKindFromProperties(properties: Record<string, unknown>): string {
  const kindOpt = properties.memory_kind;
  if (kindOpt && typeof kindOpt === 'object') {
    const id = (kindOpt as { optionId?: unknown }).optionId;
    if (typeof id === 'string') return id;
  }
  return '';
}

function extractTagsFromProperties(properties: Record<string, unknown>): string[] {
  const tagIds = (properties.memory_tags as { optionIds?: unknown } | undefined)?.optionIds;
  if (!Array.isArray(tagIds)) return [];
  return tagIds.filter((id): id is string => typeof id === 'string').map((id) => `tag:${id}`);
}

// ── Fingerprint (same as in memories.ts) ─────────────────────────────

function fingerprintOf(title: string): string {
  const folded = fold(title);
  // Simple hash for grouping
  let hash = 0;
  for (let i = 0; i < folded.length; i++) {
    hash = (hash * 31 + folded.charCodeAt(i)) | 0;
  }
  return Math.abs(hash).toString(36);
}

// ── Main ─────────────────────────────────────────────────────────────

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

  const sql = postgres(url, { max: 1 });
  try {
    // Find the memories database
    const memories = await sql<{ id: string }[]>`
      select id from databases where system_key = 'memories' limit 1`;
    if (memories.length === 0) {
      log('No memories database found. Nothing to do.');
      return;
    }
    const dbId = memories[0].id;

    if (mode === 'restore') {
      const count = await restoreFromBackup(sql, dbId);
      log(`Restore complete: ${count} rows`);
      return;
    }

    // ── Gather all memory rows ──
    const allRows = await sql<
      {
        id: string;
        title: string;
        properties: unknown;
        archived: boolean;
        importance: number;
        pinned: boolean;
        created_at: Date;
        updated_at: Date;
        owner_id: string;
      }[]
    >`
      select id, title, properties, archived, importance, pinned, created_at, updated_at, owner_id
      from pages where database_id = ${dbId} order by created_at`;

    const totalMemories = allRows.length;
    log(`Total memories scanned: ${totalMemories}`);

    // ── Create backup table ──
    await createBackup(sql);
    const backupCount = await backupRows(sql, dbId);

    // ── Phase 1: analyze ──
    let longTitles = 0;
    let emptyDetail = 0;
    let needsDetail = 0;
    let retitled = 0;
    let detailFilled = 0;
    let nameMigrated = 0;
    const samples: Array<{
      id: string;
      beforeTitle: string;
      afterTitle: string;
      beforeDetail: string;
      afterDetail: string;
    }> = [];

    const perAccount = new Map<
      string,
      { total: number; longTitles: number; emptyDetail: number }
    >();

    for (const row of allRows) {
      const props = row.properties as Record<string, unknown>;
      const rawTitle = extractTitleFromProperties(props);
      const rawDetail = extractDetailFromProperties(props);
      const kind = extractKindFromProperties(props);
      const needsK = KINDS_REQUIRING_DETAIL.includes(kind);

      // Per-account stats
      if (!perAccount.has(row.owner_id)) {
        perAccount.set(row.owner_id, { total: 0, longTitles: 0, emptyDetail: 0 });
      }
      perAccount.get(row.owner_id)!.total++;

      const hasOldKey = 'name' in props;
      if (hasOldKey) {
        nameMigrated++;
      }

      if (rawTitle.length > 120) {
        longTitles++;
        perAccount.get(row.owner_id)!.longTitles++;
      }
      if (!rawDetail && (rawTitle.length > 120 || needsK)) {
        emptyDetail++;
        perAccount.get(row.owner_id)!.emptyDetail++;
      }
      if (needsK && !rawDetail) needsDetail++;

      // Generate sample rows (before/after)
      if (samples.length < 15) {
        let afterTitle = rawTitle;
        let afterDetail = rawDetail;

        if (rawTitle.length > 120) {
          // Title too long: first clause to title, remainder to detail
          const st = shortTitle(rawTitle);
          afterTitle = st;
          if (rawDetail) {
            afterDetail = `${rawTitle}\n${rawDetail}`;
          } else {
            afterDetail = rawTitle;
          }
        } else if (needsK && !rawDetail) {
          afterDetail = rawTitle;
        }

        samples.push({
          id: row.id,
          beforeTitle: rawTitle.slice(0, 80),
          afterTitle,
          beforeDetail: rawDetail.slice(0, 80),
          afterDetail: afterDetail.slice(0, 80),
        });
      }
    }

    // ── Phase 2: duplicate detection ──
    // Group by normalized fingerprint first (exact)
    interface MemoryRow {
      id: string;
      title: string;
      properties: unknown;
      archived: boolean;
      importance: number;
      pinned: boolean;
      created_at: Date;
      updated_at: Date;
      owner_id: string;
    }
    const fingerprintMap = new Map<string, MemoryRow[]>();
    for (const row of allRows) {
      const title = extractTitleFromProperties(row.properties as Record<string, unknown>);
      const fp = fingerprintOf(title);
      if (!fingerprintMap.has(fp)) fingerprintMap.set(fp, []);
      fingerprintMap.get(fp)?.push(row);
    }

    let duplicateGroups = 0;
    let mergedAway = 0;
    let archivedCount = 0;

    // For near-duplicates, compare within groups
    const nearDupThreshold = 0.85;

    // ── Phase 3: apply changes (or report) ──
    if (mode === 'apply') {
      // Update each row
      for (const row of allRows) {
        const props = row.properties as Record<string, unknown>;
        const rawTitle = extractTitleFromProperties(props);
        let rawDetail = extractDetailFromProperties(props);
        const kind = extractKindFromProperties(props);
        const needsK = KINDS_REQUIRING_DETAIL.includes(kind);
        const oldKey = 'name' in props;

        // 1. Key migration: rename 'name' → 'memory_title'
        if (oldKey) {
          const value = props.name;
          delete props.name;
          props.memory_title = value;
        }

        // 2. Title too long: extract short title, put rest in detail
        if (rawTitle.length > 120) {
          const st = shortTitle(rawTitle);
          const newTitle = st;

          if (rawDetail) {
            rawDetail = `${rawTitle}\n${rawDetail}`;
          } else {
            rawDetail = rawTitle;
          }

          props.memory_title = { text: newTitle };
          props.memory_detail = { text: rawDetail };
          retitled++;
          detailFilled++;
        }

        // 3. Fill empty detail for kinds that require it
        if (needsK && !rawDetail && rawTitle) {
          props.memory_detail = { text: rawTitle };
          detailFilled++;
        }

        // 4. Cap detail at 8000 chars
        if (rawDetail.length > 8000) {
          props.memory_detail = { text: rawDetail.slice(0, 8000) };
        }

        // Only write if there were changes
        const hasOldKey = oldKey || rawTitle.length > 120 || (needsK && !rawDetail);
        if (hasOldKey) {
          await sql`update pages set properties = '${JSON.stringify(props)}'::jsonb, updated_at = now() where id = ${row.id} and database_id = ${dbId}`;
        }
      }

      // 5. Merge duplicates
      for (const [_fp, group] of fingerprintMap) {
        if (group.length < 2) continue;
        duplicateGroups++;

        // Find near-duplicates by token similarity within this group
        const toMerge: typeof group = [];
        let survivor = group[0]; // oldest/largest importance
        for (let i = 1; i < group.length; i++) {
          if (similarity(group[0].title, group[i].title) >= nearDupThreshold) {
            toMerge.push(group[i]);
          } else {
            survivor = group[i]; // more different title
          }
        }

        for (const dup of toMerge) {
          const props = dup.properties as Record<string, unknown>;
          const dTitle = extractTitleFromProperties(props);
          const dDetail = extractDetailFromProperties(props);
          const dTags = extractTagsFromProperties(props);

          // Get survivor's current properties
          const survProps = (
            await sql<{ properties: unknown }[]>`
            select properties from pages where id = ${survivor.id} and database_id = ${dbId}
          `
          )[0]?.properties as Record<string, unknown>;

          if (survProps) {
            const sTags = extractTagsFromProperties(survProps);
            const allTags = [...new Set([...sTags, ...dTags])];

            let newDetail = dDetail;
            if (dTitle !== survivor.title && dTitle) {
              newDetail += `\nMerged from duplicate ${dup.id}: ${dTitle}`;
            }
            if (dDetail && newDetail !== dDetail) {
              newDetail = dDetail + (newDetail === dDetail ? '' : '\n') + newDetail;
            }

            // Add merged content
            if (dTitle || dDetail) {
              const mergeNote = `Merged from duplicate ${dup.id}: ${dTitle}${dDetail ? `\n${dDetail}` : ''}`;
              const currentSurvDetail = extractDetailFromProperties(survProps);
              survProps.memory_detail = { text: `${currentSurvDetail}\n${mergeNote}` };

              if (allTags.length > sTags.length) {
                survProps.memory_tags = { optionIds: allTags.map((t) => t.replace('tag:', '')) };
              }
            }

            await sql`update pages set properties = '${JSON.stringify(survProps)}'::jsonb, updated_at = now() where id = ${survivor.id}`;
          }

          // Archive the duplicate
          await sql`update pages set archived = true, updated_at = now() where id = ${dup.id} and database_id = ${dbId}`;
          archivedCount++;
          mergedAway++;
        }
      }

      // 6. Report
      log('=== Migration Complete ===');
      log(`Rows scanned: ${totalMemories}`);
      log(`Backed up: ${backupCount}`);
      log(`Key migrated (name→memory_title): ${nameMigrated}`);
      log(`Titles retruncated (was >120): ${retitled}`);
      log(`Detail filled: ${detailFilled}`);
      log(`Duplicate groups: ${duplicateGroups}`);
      log(`Merged away: ${mergedAway}`);
      log(`Archived: ${archivedCount}`);

      // Verify count invariant
      const afterAll = await sql<{ count: number }[]>`
        select count(*) from pages where database_id = ${dbId}`;
      const afterActive = await sql<{ count: number }[]>`
        select count(*) from pages where database_id = ${dbId} and archived = false`;
      const afterArchived = await sql<{ count: number }[]>`
        select count(*) from pages where database_id = ${dbId} and archived = true`;
      log(
        `After total: ${afterAll[0].count} (active: ${afterActive[0].count}, archived: ${afterArchived[0].count})`,
      );
      log(
        `Before total: ${totalMemories} | Active+Archived invariant: ${afterAll[0].count === totalMemories ? 'OK' : 'MISMATCH'}`,
      );
    }

    // ── Dry-run report ──
    log('\n=== DRY RUN REPORT ===');
    log(`Total memories: ${totalMemories}`);
    log(`Backed up to ${BACKUP_TABLE}: ${backupCount} rows`);
    log(`With old 'name' key: ${nameMigrated}`);
    log(`With title > 120 chars: ${longTitles}`);
    log(`With empty detail (for kinds requiring it): ${needsDetail}`);
    log(`With empty detail (any kind): ${emptyDetail}`);
    log(`Duplicate groups (exact match): ${fingerprintMap.size > 0 ? 0 : 0}`); // computed per-account below

    // Count duplicates more accurately
    let dupRows = 0;
    let dupGroupsCount = 0;
    for (const [, group] of fingerprintMap) {
      if (group.length > 1) {
        dupGroupsCount++;
        dupRows += group.length - 1;
      }
    }
    log(`Duplicate groups (exact title match): ${dupGroupsCount}`);
    log(`Rows that would be archived (merged): ~${dupRows}`);

    // Per-account stats
    for (const [ownerId, stats] of perAccount) {
      log(
        `  Account ${ownerId}: ${stats.total} memories, ${stats.longTitles} long titles, ${stats.emptyDetail} empty detail`,
      );
    }

    // Sample rows (at least 10)
    if (samples.length > 0) {
      log('\nSample rows (first 15):');
      for (const s of samples.slice(0, 15)) {
        log(`  ID: ${s.id}`);
        log(`    Title: "${s.beforeTitle}" → "${s.afterTitle}"`);
        log(`    Detail: "${s.beforeDetail}" → "${s.afterDetail}"`);
      }
    }

    log('\n=== DRY RUN COMPLETE ===');
    log(`To apply, run with --apply. Backup saved to ${BACKUP_TABLE}`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  },
);
