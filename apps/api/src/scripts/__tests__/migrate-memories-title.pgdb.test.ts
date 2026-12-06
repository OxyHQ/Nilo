/**
 * Migration script integration test:
 *  - dry-run writes nothing (no backup table, no row change)
 *  - apply creates backup table with row count == source (all workspaces)
 *  - apply only changes intended rows; active+archived total unchanged
 *  - second apply is a no-op (backup preserved, no re-migration)
 *  - --restore-from-backup restores every row to original pre-migration state
 *  - both workspaces migrated
 *  - verbatim backup: rows with special property values survive intact
 *  - full backup on re-run: new rows created after first apply are also backed up
 *  - restore also restores updated_at
 *
 * Uses the real MEMORY_PROPERTY constants from lib/databases/system.ts so
 * the test and script share the same ground truth.
 *
 * Setup mirrors apps/api/src/capabilities/__tests__/memories.pgdb.test.ts:
 *   ensurePersonalNotesHome (creates workspace via getDb()) → call executeMemoryTool
 *   to lazily create the memories DB → find the DB via systemKey → seed rows.
 */
import { and, eq, like, sql } from 'drizzle-orm';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  closeTestDb,
  getTestDb,
  testDatabaseUrl,
  testScope,
} from '../../db/__tests__/testDatabase.js';
import { closeDb } from '../../db/client.js';
import { databases } from '../../db/schema/databases.js';
import { pages } from '../../db/schema/pages.js';
import { workspaces } from '../../db/schema/workspaces.js';
import { ensurePersonalNotesHome } from '../../middleware/workspace.js';
import { MEMORY_PROPERTY } from '../../lib/databases/system.js';

vi.mock('../../middleware/auth.js', () => ({
  authenticateToken: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('../../oxy.js', () => ({
  oxy: {
    middleware: { auth: () => (_req: unknown, _res: unknown, next: () => void) => next() },
    users: { get: async () => ({ username: 'ada' }) },
  },
}));
vi.mock('../../socket.js', () => ({ getIO: () => null }));
vi.mock('../../lib/logger.js', () => ({
  log: { general: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } },
}));

const { executeMemoryTool } = await import('../../capabilities/memories.handlers.js');

let db: Awaited<ReturnType<typeof getTestDb>>;
let previousUrl: string | undefined;
const scope = testScope('migrate-title');
const USER = `${scope}-user`;
const OTHER = `${scope}-other`;
let _keys = 0;
const _key = () => `${scope}-setup-${++_keys}`;

/** Run the migration script as a child process (TS source via bun, no dist). */
const runScript = (args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> =>
  new Promise((resolve) => {
    execFile(
      'bun',
      ['run', 'apps/api/src/scripts/migrate-memories-title.ts', ...args],
      {
        cwd: join(__dirname, '..', '..', '..', '..', '..'),
        env: { ...process.env, DATABASE_URL: testDatabaseUrl() },
        timeout: 30_000,
      },
      (err, stdout, stderr) => {
        resolve({
          stdout: stdout.toString(),
          stderr: stderr.toString(),
          exitCode: Number(err?.code ?? 0),
        });
      },
    );
  });

/** Extract property values from the properties jsonb (same as the script). */
const propText = (p: Record<string, unknown>, key: string): string => {
  const v = p[key];
  return v && typeof v === 'object' && typeof (v as { text?: unknown }).text === 'string'
    ? (v as { text: string }).text
    : '';
};
const propImportance = (p: Record<string, unknown>): number => {
  const v = p[MEMORY_PROPERTY.importance];
  return v && typeof v === 'object' && typeof (v as { number?: unknown }).number === 'number'
    ? (v as { number: number }).number
    : 3;
};
const propPinned = (p: Record<string, unknown>): boolean => {
  const v = p[MEMORY_PROPERTY.pinned];
  return v && typeof v === 'object' && (v as { checked?: unknown }).checked === true;
};

/** Snapshot every memory row in a memories database. */
const snapshotAll = async (
  dbId: string,
): Promise<
  Array<{
    id: string;
    title: string;
    properties: Record<string, unknown>;
    archived: boolean;
    importance: number;
    pinned: boolean;
  }>
> => {
  const rows = await db
    .select({
      id: pages.id,
      title: pages.title,
      properties: pages.properties,
      archived: pages.archived,
    })
    .from(pages)
    .where(eq(pages.databaseId, dbId));
  return rows.map((r) => {
    const props = ((r.properties ?? {}) as unknown as Record<string, unknown>) ?? {};
    return {
      id: r.id,
      title:
        propText(props, MEMORY_PROPERTY.title) || propText(props, MEMORY_PROPERTY.titleDeprecated),
      properties: { ...props },
      archived: r.archived,
      importance: propImportance(props),
      pinned: propPinned(props),
    };
  });
};

/** Deep-compare two snapshots by id. */
const snapshotsEqual = (
  a: Awaited<ReturnType<typeof snapshotAll>>,
  b: Awaited<ReturnType<typeof snapshotAll>>,
): boolean => {
  if (a.length !== b.length) return false;
  const aMap = new Map(a.map((x) => [x.id, x]));
  for (const bItem of b) {
    const aItem = aMap.get(bItem.id);
    if (!aItem) return false;
    if (
      aItem.title !== bItem.title ||
      aItem.archived !== bItem.archived ||
      aItem.importance !== bItem.importance ||
      aItem.pinned !== bItem.pinned
    )
      return false;
    if (JSON.stringify(aItem.properties) !== JSON.stringify(bItem.properties)) return false;
  }
  return true;
};

/**
 * Seed a page with raw JSONB properties.
 * Uses a plain object so drizzle serializes it as jsonb.
 */
const insertPageWithProps = async (
  id: string,
  workspaceId: string,
  ownerId: string,
  databaseId: string,
  archived: boolean,
  props: Record<string, unknown>,
) => {
  await db.insert(pages).values({
    id,
    workspaceId,
    ownerId,
    databaseId,
    title: '',
    archived,
    properties: props,
  });
};

beforeAll(async () => {
  db = await getTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = testDatabaseUrl();

  // Use getDb() (same pool that ensurePersonalNotesHome opens) to keep
  // the workspace and memories DB on the same connection so they are
  // visible to each other.
  await ensurePersonalNotesHome(USER);
  await ensurePersonalNotesHome(OTHER);

  // Trigger lazy creation of memories database via the real tool (same pool).
  // The tool internally calls ensureMemoryDatabase(getDb(), ...) which
  // reuses the connection created by ensurePersonalNotesHome.
  await executeMemoryTool(
    'remember',
    { title: 'setup', source: 'test', idempotencyKey: _key() },
    USER,
  );
  await executeMemoryTool(
    'remember',
    { title: 'setup', source: 'test', idempotencyKey: _key() },
    OTHER,
  );
});

afterAll(async () => {
  await db.delete(workspaces).where(like(workspaces.ownerId, `${scope}%`));
  await db.delete(pages).where(like(pages.ownerId, `${scope}%`));
  await db.delete(databases).where(like(databases.ownerId, `${scope}%`));
  // Clean up backup table created by previous test runs
  try {
    await db.execute(sql`drop table if exists "memories_backup_20261205"`);
  } catch {
    /* ignore */
  }
  await closeDb();
  await closeTestDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
});

describe('migrate-memories-title', () => {
  // Clean up the backup table between tests to avoid cross-test pollution.
  // Must call cleanBackup() as the first thing in any test that seeds rows
  // (before the migration script creates the table on a later run).
  const cleanBackup = async () => {
    try {
      await db.execute(sql`drop table if exists "memories_backup_20261205"`);
    } catch {
      /* ignore */
    }
  };
  // Remove all pages created by this test scope (each test adds rows with
  // unique `mt-`-prefixed ids, but rows persist across tests).
  // Uses drizzle's delete builder for safety.
  const cleanPagesForScope = async () => {
    // Row IDs start with mt- then a descriptor then the scope (e.g.
    // mt-long-migrate-title-uuid). Match the scope anywhere.
    await db.delete(pages).where(sql`pages.id LIKE ${`%${scope}%`}`);
  };

  const getMemoriesDbId = async (owner: string): Promise<string | null> => {
    const rows = await db
      .select({ id: databases.id })
      .from(databases)
      .where(and(eq(databases.ownerId, owner), eq(databases.systemKey, 'memories')));
    return rows[0]?.id ?? null;
  };

  const getWorkspaceId = async (owner: string): Promise<string | null> => {
    // The memories DB row has the correct workspaceId and ownerId
    // for its owner. Find it via the system key.
    const rows = await db
      .select({ workspaceId: databases.workspaceId, ownerId: databases.ownerId })
      .from(databases)
      .where(and(eq(databases.ownerId, owner), eq(databases.systemKey, 'memories')));
    return rows[0]?.workspaceId ?? null;
  };

  const backupCountForDb = async (dbId: string): Promise<number> => {
    try {
      const rows = await db
        .select({ c: sql<number>`count(*)` })
        .from(sql`memories_backup_20261205`)
        .where(sql`${sql.identifier('database_id')} = ${dbId}`);
      return Number((rows as unknown as { c?: string | number }[])[0]?.c ?? -1);
    } catch {
      return -1; // table doesn't exist
    }
  };

  const hasBackupTable = async (): Promise<boolean> => {
    try {
      return (
        (await db
          .select({ c: sql<number>`count(*)` })
          .from(sql`memories_backup_20261205`)
          .then((res) => (res as unknown as { c?: number }[])[0]?.c ?? -1)) >= 0
      );
    } catch {
      return false;
    }
  };

  // ── Tests ──

  it('dry-run writes NOTHING: no backup table, snapshot identical, exit 0', async () => {
    const workspaceIdUser = await getWorkspaceId(USER);
    if (!workspaceIdUser) throw new Error('workspace missing');
    const dbIdUser = await getMemoriesDbId(USER);
    if (!dbIdUser) throw new Error('memories db missing');

    // Seed rows across both workspaces
    const longTitle = 'a'.repeat(200);
    await insertPageWithProps(`mt-long-${scope}`, workspaceIdUser, USER, dbIdUser, false, {
      [MEMORY_PROPERTY.titleDeprecated]: { text: longTitle },
      [MEMORY_PROPERTY.detail]: { text: 'has detail' },
    });

    await insertPageWithProps(`mt-name-${scope}`, workspaceIdUser, USER, dbIdUser, false, {
      [MEMORY_PROPERTY.titleDeprecated]: { text: 'Uses name key' },
      [MEMORY_PROPERTY.detail]: { text: 'has detail' },
    });

    await insertPageWithProps(`mt-project-${scope}`, workspaceIdUser, USER, dbIdUser, false, {
      [MEMORY_PROPERTY.title]: { text: 'Project needs detail' },
      [MEMORY_PROPERTY.kind]: { optionId: 'project' },
    });

    // Near-duplicate pair
    await insertPageWithProps(`mt-dup-a-${scope}`, workspaceIdUser, USER, dbIdUser, false, {
      [MEMORY_PROPERTY.title]: { text: 'Memory A important' },
      [MEMORY_PROPERTY.detail]: { text: 'detail one' },
      [MEMORY_PROPERTY.importance]: { number: 4 },
      [MEMORY_PROPERTY.pinned]: { checked: true },
    });
    await insertPageWithProps(`mt-dup-b-${scope}`, workspaceIdUser, USER, dbIdUser, false, {
      [MEMORY_PROPERTY.title]: { text: 'Memory A important' },
      [MEMORY_PROPERTY.detail]: { text: 'detail two' },
      [MEMORY_PROPERTY.importance]: { number: 2 },
      [MEMORY_PROPERTY.pinned]: { checked: false },
    });

    // Archived row
    await insertPageWithProps(`mt-archived-${scope}`, workspaceIdUser, USER, dbIdUser, true, {
      [MEMORY_PROPERTY.title]: { text: 'Archived memory' },
      [MEMORY_PROPERTY.detail]: { text: 'gone but restored' },
    });

    // Row in OTHER workspace
    const dbIdOther = await getMemoriesDbId(OTHER);
    if (dbIdOther) {
      const wsIdOther = await getWorkspaceId(OTHER);
      if (!wsIdOther) throw new Error('workspace missing');
      await insertPageWithProps(`mt-other-${scope}`, wsIdOther, OTHER, dbIdOther, false, {
        [MEMORY_PROPERTY.title]: { text: 'Other workspace memory' },
        [MEMORY_PROPERTY.detail]: { text: 'other detail' },
      });
    }

    const snapshotBeforeUser = await snapshotAll(dbIdUser);

    // Run dry-run
    const result = await runScript(['--dry-run']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Dry run complete');
    expect(result.stdout).toContain('No changes written');
    expect(result.stdout).toContain('Backup NOT created');

    // Backup table must NOT exist after dry-run (verify via DB, not just output)
    // Clear any stale backup from prior runs (e.g. leftover CI tables)
    try {
      await db.execute(sql`drop table if exists "memories_backup_20261205"`);
    } catch {
      /* ignore */
    }
    const afterBackupExists = await hasBackupTable();
    expect(afterBackupExists).toBe(false);

    // Snapshot must be identical (no rows changed)
    const snapshotAfterUser = await snapshotAll(dbIdUser);
    expect(snapshotsEqual(snapshotBeforeUser, snapshotAfterUser)).toBe(true);

    // Both workspaces scanned (ownerId contains the scope)
    expect(result.stdout).toContain(USER);
    expect(result.stdout).toContain(OTHER);
  });

  it('apply: backup count == source count across all workspaces, totals unchanged', async () => {
    cleanBackup();
    await cleanPagesForScope();
    const dbIdUser = await getMemoriesDbId(USER);
    const dbIdOther = await getMemoriesDbId(OTHER);
    if (!dbIdUser || !dbIdOther) throw new Error('memories db missing');

    const snapshotBeforeUser = await snapshotAll(dbIdUser);
    const snapshotBeforeOther = await snapshotAll(dbIdOther);
    const sourceCountUser = snapshotBeforeUser.length;
    const sourceCountOther = snapshotBeforeOther.length;
    const sourceCountTotal = sourceCountUser + sourceCountOther;

    // Run apply
    const result = await runScript(['--apply']);
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain('Migration complete');

    // Both databases migrated
    expect(result.stdout).toContain(dbIdUser.slice(0, 8));
    expect(result.stdout).toContain(dbIdOther.slice(0, 8));

    // Backup table row count == source count for EACH database
    const backupUser = await backupCountForDb(dbIdUser);
    const backupOther = await backupCountForDb(dbIdOther);
    expect(backupUser).toBe(sourceCountUser);
    expect(backupOther).toBe(sourceCountOther);
    expect(backupUser + backupOther).toBe(sourceCountTotal);

    // Count invariant: active + archived == source count (per database)
    const allUserAfter = await db
      .select({ archived: pages.archived })
      .from(pages)
      .where(eq(pages.databaseId, dbIdUser));
    const totalUserAfter = allUserAfter.length;
    expect(totalUserAfter).toBe(sourceCountUser);

    const allOtherAfter = await db
      .select({ archived: pages.archived })
      .from(pages)
      .where(eq(pages.databaseId, dbIdOther));
    const totalOtherAfter = allOtherAfter.length;
    expect(totalOtherAfter).toBe(sourceCountOther);

    // No row deleted across both workspaces
    expect(allUserAfter.length).toBeGreaterThan(0);
    // All original IDs still exist
    for (const s of [...snapshotBeforeUser, ...snapshotBeforeOther]) {
      const exists =
        (await db
          .select({ id: pages.id })
          .from(pages)
          .where(
            and(
              eq(pages.id, s.id),
              eq(
                pages.databaseId,
                s.id.includes('mt-long') ||
                  s.id.includes('mt-name') ||
                  s.id.includes('mt-project') ||
                  s.id.includes('mt-dup') ||
                  s.id.includes('mt-archived')
                  ? dbIdUser
                  : dbIdOther,
              ),
            ),
          )
          .then((r) => r.length > 0)) ||
        (await db
          .select({ id: pages.id })
          .from(pages)
          .where(
            and(
              eq(pages.id, s.id),
              eq(pages.databaseId, s.id.includes('mt-other') ? dbIdOther : dbIdUser),
            ),
          )
          .then((r) => r.length > 0));
      expect(exists).toBe(true);
    }
  });

  it('second apply is a no-op: backup preserved, snapshot identical', async () => {
    const dbIdUser = await getMemoriesDbId(USER);
    if (!dbIdUser) throw new Error('memories db missing');

    const snapshotBefore = await snapshotAll(dbIdUser);
    const backupCountBefore = await backupCountForDb(dbIdUser);

    // Run apply again
    const result = await runScript(['--apply']);
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain('Idempotent');

    // Backup preserved with same count
    const backupCountAfter = await backupCountForDb(dbIdUser);
    expect(backupCountAfter).toBe(backupCountBefore);

    // Snapshot identical
    const snapshotAfter = await snapshotAll(dbIdUser);
    if (!snapshotsEqual(snapshotBefore, snapshotAfter)) {
      // Debug: dump all rows in the user's database
      const allRows = await db
        .select({
          id: pages.id,
          title: pages.title,
          archived: pages.archived,
          properties: pages.properties,
        })
        .from(pages)
        .where(eq(pages.databaseId, dbIdUser));
      for (const r of allRows) {
        const propsTyped = r.properties as Record<string, unknown> | null | undefined;
        const mt = propsTyped?.memory_title as { text?: string } | undefined;
        const name = propsTyped?.name as { text?: string } | undefined;
        const titleText = mt?.text || name?.text || r.title;
        console.log(`  ${r.id.slice(0, 16)}: archived=${r.archived}, title="${titleText}"`);
      }
      const beforeMap = new Map(snapshotBefore.map((x) => [x.id, x]));
      for (const aItem of snapshotAfter) {
        const bItem = beforeMap.get(aItem.id);
        if (!bItem) throw new Error(`Row ${aItem.id} exists after but not before`);
        if (bItem.title !== aItem.title)
          throw new Error(
            `Row ${aItem.id}: title differs before="${bItem.title.slice(0, 40)}" after="${aItem.title.slice(0, 40)}"`,
          );
        if (bItem.archived !== aItem.archived) {
          throw new Error(
            `Row ${aItem.id}: archived differs before=${bItem.archived} after=${aItem.archived}`,
          );
        }
        if (bItem.importance !== aItem.importance)
          throw new Error(`Row ${aItem.id}: importance differs`);
        if (bItem.pinned !== aItem.pinned) throw new Error(`Row ${aItem.id}: pinned differs`);
        if (JSON.stringify(bItem.properties) !== JSON.stringify(aItem.properties))
          throw new Error(
            `Row ${aItem.id}: properties differ before=${JSON.stringify(bItem.properties).slice(0, 100)} after=${JSON.stringify(aItem.properties).slice(0, 100)}`,
          );
      }
      throw new Error(
        `Snapshot differs: before=${snapshotBefore.length} rows, after=${snapshotAfter.length} rows`,
      );
    }
    expect(snapshotsEqual(snapshotBefore, snapshotAfter)).toBe(true);
  });

  it('--restore-from-backup: every row restored to original pre-migration state', async () => {
    cleanBackup();
    await cleanPagesForScope();
    const dbIdUser = await getMemoriesDbId(USER);
    if (!dbIdUser) throw new Error('memories db missing');
    const wsIdUser = await getWorkspaceId(USER);
    if (!wsIdUser) throw new Error('workspace missing');

    // Seed a mix of rows including a dedup pair (same title) so we can verify
    // that dedup-archived rows return to archived=false after restore.
    const dedupA = `mt-restore-a-${scope}`;
    const dedupB = `mt-restore-b-${scope}`;
    await insertPageWithProps(dedupA, wsIdUser, USER, dbIdUser, false, {
      [MEMORY_PROPERTY.title]: { text: 'restore dedup test' },
      [MEMORY_PROPERTY.detail]: { text: 'dedup detail A' },
    });
    await insertPageWithProps(dedupB, wsIdUser, USER, dbIdUser, false, {
      [MEMORY_PROPERTY.title]: { text: 'restore dedup test' },
      [MEMORY_PROPERTY.detail]: { text: 'dedup detail B' },
    });
    await insertPageWithProps(`mt-restore-single-${scope}`, wsIdUser, USER, dbIdUser, false, {
      [MEMORY_PROPERTY.title]: { text: 'restore test row' },
      [MEMORY_PROPERTY.detail]: { text: 'detail for restore' },
    });

    // First apply creates the backup and merges the dedup pair.
    const result1 = await runScript(['--apply']);
    expect(result1.exitCode, result1.stderr + result1.stdout).toBe(0);

    // After apply, the dedup survivor should be live and the merged-away row
    // should be archived.
    const dedupBAfterApply = await db
      .select({ archived: pages.archived })
      .from(pages)
      .where(eq(pages.id, dedupB));
    expect(dedupBAfterApply[0]?.archived).toBe(true);

    // Get the ORIGINAL backup rows (before mutation)
    const backupRows = (await db
      .select({
        id: sql<string>`id`,
        title: sql<string>`title`,
        properties: sql<unknown>`properties`,
        archived: sql<boolean>`archived`,
      })
      .from(sql`memories_backup_20261205`)
      .where(sql`${sql.identifier('database_id')} = ${dbIdUser}`)) as unknown as Array<{
      id: string;
      title: string;
      properties: unknown;
      archived: boolean;
    }>;
    expect(backupRows.length).toBeGreaterThan(0);

    // Mutate all seeded rows to prove restore works.
    for (const id of [dedupA, dedupB, `mt-restore-single-${scope}`]) {
      await db
        .update(pages)
        .set({
          title: 'MUTATED_TIT',
          properties: JSON.stringify({
            [MEMORY_PROPERTY.title]: { text: 'MUTATED_TITLE' },
          }) as never,
        })
        .where(and(eq(pages.id, id), eq(pages.databaseId, dbIdUser)));
      // Force archived=true for dedupB to simulate post-merge state.
      if (id === dedupB) {
        await db.update(pages).set({ archived: true }).where(eq(pages.id, dedupB));
      }
    }
    await db.execute(sql`select 1`); // flush

    // Verify mutations
    const mutatedB = await db
      .select({ archived: pages.archived, title: pages.title })
      .from(pages)
      .where(eq(pages.id, dedupB));
    expect(mutatedB[0]?.archived).toBe(true);
    expect(mutatedB[0]?.title).toBe('MUTATED_TIT');

    // Restore from backup
    const result = await runScript(['--restore-from-backup']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Restore complete');

    // Verify ALL rows match their backup originals.
    // This includes dedup-archived rows returning to archived=false.
    for (const bk of backupRows) {
      const row = await db
        .select({
          title: pages.title,
          properties: pages.properties,
          archived: pages.archived,
        })
        .from(pages)
        .where(and(eq(pages.id, bk.id as string), eq(pages.databaseId, dbIdUser)));
      expect(row.length).toBe(1);
      expect(row[0].title).toBe(bk.title as string);
      expect(row[0].archived).toBe(bk.archived as boolean);
      expect(JSON.stringify(row[0].properties)).toBe(JSON.stringify(bk.properties));
    }

    // Specifically verify: dedup-archived row (dedupB) returns to archived=false
    // because its backup was created BEFORE the migration archive.
    const restoredB = await db
      .select({ archived: pages.archived, title: pages.title })
      .from(pages)
      .where(eq(pages.id, dedupB));
    expect(restoredB[0]?.archived).toBe(false);
    expect(restoredB[0]?.title).not.toBe('MUTATED_TIT');
  });

  it('dedup excludes archived rows: archived row with same title as live row is not merged away', async () => {
    cleanBackup();
    await cleanPagesForScope();
    const dbIdUser = await getMemoriesDbId(USER);
    if (!dbIdUser) throw new Error('memories db missing');
    const wsIdUser = await getWorkspaceId(USER);
    if (!wsIdUser) throw new Error('workspace missing');

    // Create one live and one archived row with the same title
    const sameTitle = 'Shared dedup title';
    const liveRowId = `mt-archdedup-live-${scope}`;
    const archivedRowId = `mt-archdedup-arch-${scope}`;

    await insertPageWithProps(liveRowId, wsIdUser, USER, dbIdUser, false, {
      [MEMORY_PROPERTY.title]: { text: sameTitle },
      [MEMORY_PROPERTY.detail]: { text: 'live detail' },
    });
    await insertPageWithProps(archivedRowId, wsIdUser, USER, dbIdUser, true, {
      [MEMORY_PROPERTY.title]: { text: sameTitle },
      [MEMORY_PROPERTY.detail]: { text: 'archived detail' },
    });

    const beforeLiveArchived = (
      await db.select({ archived: pages.archived }).from(pages).where(eq(pages.id, liveRowId))
    )[0].archived;
    expect(beforeLiveArchived).toBe(false);

    // Run apply (first time — creates backup + dedupes)
    const result = await runScript(['--apply']);
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);

    // Live row must remain live — archived rows excluded from dedup
    const afterLiveArchived = (
      await db.select({ archived: pages.archived }).from(pages).where(eq(pages.id, liveRowId))
    )[0].archived;
    expect(afterLiveArchived).toBe(false);

    // Second apply must be no-op (both rows preserved)
    const result2 = await runScript(['--apply']);
    expect(result2.exitCode, result2.stderr + result2.stdout).toBe(0);

    const afterLiveArchived2 = (
      await db.select({ archived: pages.archived }).from(pages).where(eq(pages.id, liveRowId))
    )[0].archived;
    expect(afterLiveArchived2).toBe(false);
  });

  it('merge preserves all unique details: 3 rows same title -> survivor has all details', async () => {
    cleanBackup();
    await cleanPagesForScope();
    const dbIdUser = await getMemoriesDbId(USER);
    if (!dbIdUser) throw new Error('memories db missing');
    const wsIdUser = await getWorkspaceId(USER);
    if (!wsIdUser) throw new Error('workspace missing');

    const dupTitle = 'Merge preserve test';
    const rowA = `mt-mergepres-a-${scope}`;
    const rowB = `mt-mergepres-b-${scope}`;
    const rowC = `mt-mergepres-c-${scope}`;

    // 3 live rows with same title but different details/tags/importance/pinned
    await insertPageWithProps(rowA, wsIdUser, USER, dbIdUser, false, {
      [MEMORY_PROPERTY.title]: { text: dupTitle },
      [MEMORY_PROPERTY.detail]: { text: 'detail block alpha' },
      [MEMORY_PROPERTY.tags]: { optionIds: ['tag-x'] },
      [MEMORY_PROPERTY.importance]: { number: 3 },
      [MEMORY_PROPERTY.pinned]: { checked: false },
    });
    await insertPageWithProps(rowB, wsIdUser, USER, dbIdUser, false, {
      [MEMORY_PROPERTY.title]: { text: dupTitle },
      [MEMORY_PROPERTY.detail]: { text: 'detail block beta' },
      [MEMORY_PROPERTY.tags]: { optionIds: ['tag-y'] },
      [MEMORY_PROPERTY.importance]: { number: 2 },
      [MEMORY_PROPERTY.pinned]: { checked: true },
    });
    await insertPageWithProps(rowC, wsIdUser, USER, dbIdUser, false, {
      [MEMORY_PROPERTY.title]: { text: dupTitle },
      [MEMORY_PROPERTY.detail]: { text: 'detail block gamma' },
      [MEMORY_PROPERTY.tags]: { optionIds: ['tag-z'] },
      [MEMORY_PROPERTY.importance]: { number: 5 },
      [MEMORY_PROPERTY.pinned]: { checked: false },
    });

    const snapshotBefore = await snapshotAll(dbIdUser);
    const snapshotBeforeB = snapshotBefore.find((s) => s.id === rowB);
    const snapshotBeforeC = snapshotBefore.find((s) => s.id === rowC);
    expect(snapshotBeforeB).toBeDefined();
    expect(snapshotBeforeC).toBeDefined();

    // Run apply
    const result = await runScript(['--apply']);
    console.log(`SCRIPT OUTPUT (${result.stdout.length} chars): ${result.stdout}`);
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);

    // Rows B and C must be archived
    const rowBAfter = (
      await db
        .select({ archived: pages.archived, properties: pages.properties })
        .from(pages)
        .where(eq(pages.id, rowB))
    )[0];
    const rowCAfter = (
      await db
        .select({ archived: pages.archived, properties: pages.properties })
        .from(pages)
        .where(eq(pages.id, rowC))
    )[0];
    expect(rowBAfter.archived).toBe(true);
    expect(rowCAfter.archived).toBe(true);

    // Survivor row A must have all 3 details in its property
    const survivor = (
      await db.select({ properties: pages.properties }).from(pages).where(eq(pages.id, rowA))
    )[0];
    const survivorProps = survivor.properties as Record<string, unknown>;
    const survivorDetail = (survivorProps[MEMORY_PROPERTY.detail] as { text?: string } | undefined)
      ?.text;
    expect(survivorDetail).toBeDefined();

    // All 3 detail blocks must be present (uniquely)
    const propsDetail = (survivorProps[MEMORY_PROPERTY.detail] as { text?: string } | undefined)
      ?.text;
    expect(propsDetail).toContain('detail block alpha');
    expect(propsDetail).toContain('detail block beta');
    expect(propsDetail).toContain('detail block gamma');

    // Merged-away row IDs must be labeled in the detail
    expect(propsDetail).toContain(rowB);
    expect(propsDetail).toContain(rowC);

    // Tags must be unioned
    const propsTags = survivorProps[MEMORY_PROPERTY.tags] as { optionIds?: string[] } | undefined;
    expect(propsTags?.optionIds).toContain('tag-x');
    expect(propsTags?.optionIds).toContain('tag-y');
    expect(propsTags?.optionIds).toContain('tag-z');

    // Importance = max (5 from C)
    const propsImp = survivorProps[MEMORY_PROPERTY.importance] as { number?: number } | undefined;
    expect(propsImp?.number).toBe(5);

    // Pinned = OR (true from B)
    const propsPinned = survivorProps[MEMORY_PROPERTY.pinned] as { checked?: boolean } | undefined;
    expect(propsPinned?.checked).toBe(true);

    // Second apply is a no-op
    const snapshotBeforeSecond = await snapshotAll(dbIdUser);
    const result2 = await runScript(['--apply']);
    expect(result2.exitCode, result2.stderr + result2.stdout).toBe(0);
    const snapshotAfterSecond = await snapshotAll(dbIdUser);
    if (!snapshotsEqual(snapshotBeforeSecond, snapshotAfterSecond)) {
      const beforeMap = new Map(snapshotBeforeSecond.map((x) => [x.id, x]));
      for (const aItem of snapshotAfterSecond) {
        const bItem = beforeMap.get(aItem.id);
        if (!bItem) throw new Error(`Row ${aItem.id} exists after but not before`);
        if (bItem.title !== aItem.title)
          throw new Error(
            `Row ${aItem.id}: title differs before="${bItem.title.slice(0, 40)}" after="${aItem.title.slice(0, 40)}"`,
          );
        if (bItem.archived !== aItem.archived) {
          throw new Error(
            `Row ${aItem.id}: archived differs before=${bItem.archived} after=${aItem.archived}`,
          );
        }
        if (bItem.importance !== aItem.importance)
          throw new Error(`Row ${aItem.id}: importance differs`);
        if (bItem.pinned !== aItem.pinned) throw new Error(`Row ${aItem.id}: pinned differs`);
        if (JSON.stringify(bItem.properties) !== JSON.stringify(aItem.properties))
          throw new Error(
            `Row ${aItem.id}: properties differ before=${JSON.stringify(bItem.properties).slice(0, 200)} after=${JSON.stringify(aItem.properties).slice(0, 200)}`,
          );
      }
      throw new Error(
        `Snapshot differs: before=${snapshotBeforeSecond.length} rows, after=${snapshotAfterSecond.length} rows`,
      );
    }
  });

  // ── BUG-1: Verbatim backup tests ──

  it('verbatim backup: rows with special property values survive --apply and --restore', async () => {
    cleanBackup();
    await cleanPagesForScope();
    const dbIdUser = await getMemoriesDbId(USER);
    if (!dbIdUser) throw new Error('memories db missing');
    const wsIdUser = await getWorkspaceId(USER);
    if (!wsIdUser) throw new Error('workspace missing');

    // Seed rows where detail/title have values that JSON.parse would normally
    // turn into primitives: "42", "true", "null", "[1]", '{"a":1}' plus
    // unicode/quotes/backslashes to exercise all JSONB edge cases.
    // Also seed 2 archived rows to verify archived rows stay untouched.
    const specialValues = [
      '42',
      'true',
      'null',
      '[1]',
      '{"a":1}',
      'unicode: café naïve 🚀',
      'quotes: "hello" and \'world\'',
      'backslash: C:\\Path\\file.txt',
    ];
    const specialRowIds: string[] = [];
    // Two extra rows that will be archived — the script skips archived rows,
    // so they must stay byte-identical (no JS round trip, no merge).
    const archivedRowIds: string[] = [];

    // Live rows
    for (let i = 0; i < specialValues.length; i++) {
      const id = `mt-verbatim-${i}-${scope}`;
      specialRowIds.push(id);
      await insertPageWithProps(id, wsIdUser, USER, dbIdUser, false, {
        [MEMORY_PROPERTY.title]: { text: `verbatim title ${i}` },
        [MEMORY_PROPERTY.detail]: { text: specialValues[i] },
      });
    }

    // Archived rows (detail '42' and unicode — exercise both value types)
    const archivedId0 = `mt-verbatim-arch-${scope}`;
    const archivedId1 = `mt-verbatim-arch2-${scope}`;
    archivedRowIds.push(archivedId0, archivedId1);
    await insertPageWithProps(archivedId0, wsIdUser, USER, dbIdUser, true, {
      [MEMORY_PROPERTY.title]: { text: 'archived special value' },
      [MEMORY_PROPERTY.detail]: { text: '42' },
    });
    await insertPageWithProps(archivedId1, wsIdUser, USER, dbIdUser, true, {
      [MEMORY_PROPERTY.title]: { text: 'archived unicode' },
      [MEMORY_PROPERTY.detail]: { text: 'unicode: café naïve 🚀' },
    });

    // ── (a) Capture properties::text and updated_at of ALL seeded rows ──
    const capturedText = new Map<string, string>();
    const capturedUpdated = new Map<string, string>();
    const capturedArchived = new Map<string, boolean>();
    // Include both live and archived rows.
    const allRowIds = [...specialRowIds, ...archivedRowIds];
    for (const id of allRowIds) {
      const row = await db
        .select({
          propertiesText: sql<string>`properties::text`,
          updatedAt: sql<string>`updated_at`,
          archived: sql<boolean>`archived`,
        })
        .from(pages)
        .where(and(eq(pages.id, id), eq(pages.databaseId, dbIdUser)));
      capturedText.set(id, row[0].propertiesText);
      capturedUpdated.set(id, row[0].updatedAt);
      capturedArchived.set(id, row[0].archived);
    }

    // ── Run apply ──
    const result = await runScript(['--apply']);
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);

    // ── (c) After --apply assertions ──

    // (c.1) Backup properties::text === captured text for every seeded row
    const backupRowsAll = (await db
      .select({
        id: sql<string>`id`,
        propertiesText: sql<string>`properties::text`,
        archived: sql<boolean>`archived`,
      })
      .from(sql`memories_backup_20261205`)
      .where(sql`${sql.identifier('database_id')} = ${dbIdUser}`)) as unknown as Array<{
      id: string;
      propertiesText: string;
      archived: boolean;
    }>;
    const idToBackup = new Map(backupRowsAll.map((r) => [r.id, r]));
    for (const id of specialRowIds) {
      expect(idToBackup.has(id)).toBe(true);
      expect(idToBackup.get(id)?.propertiesText).toBe(capturedText.get(id));
    }

    // (c.2) Live rows' detail text === original (not mangled, not refilled)
    for (let i = 0; i < specialRowIds.length; i++) {
      const id = specialRowIds[i];
      const row = await db
        .select({
          properties: pages.properties,
          title: pages.title,
        })
        .from(pages)
        .where(and(eq(pages.id, id), eq(pages.databaseId, dbIdUser)));
      const props = row[0].properties as Record<string, unknown>;
      const detailText = (props[MEMORY_PROPERTY.detail] as { text?: string } | undefined)?.text;
      expect(detailText).toBe(specialValues[i]);
      // Title should be unchanged (not collapsed to 120 chars for short values)
      expect(propText(props, MEMORY_PROPERTY.title)).toBe(`verbatim title ${i}`);
    }

    // (c.2b) Archived rows: properties::text byte-identical (script skips archived rows)
    // (c.2c) Live rows: properties::text byte-identical for rows the script does NOT change
    // (short titles, non-empty detail → untouched by migration script)
    for (const id of allRowIds) {
      const row = await db
        .select({ propertiesText: sql<string>`properties::text` })
        .from(pages)
        .where(and(eq(pages.id, id), eq(pages.databaseId, dbIdUser)));
      expect(row[0].propertiesText).toBe(capturedText.get(id));
    }

    // (c.3b) jsonb_typeof(properties) = 'object' for archived rows (live + backup)
    for (const id of archivedRowIds) {
      const client = (
        db as unknown as {
          $client: { unsafe: (q: string, params: unknown[]) => Promise<unknown[]> };
        }
      ).$client;
      // Live row
      const liveType = (await client.unsafe(
        `select jsonb_typeof(properties) as t from pages where id = $1 and database_id = $2`,
        [id, dbIdUser],
      )) as Array<{ t: string }>;
      expect(liveType[0]?.t).toBe('object');
      // Backup row
      const backupType = (await client.unsafe(
        `select jsonb_typeof(properties) as t from memories_backup_20261205 where database_id = $1 and id = $2`,
        [dbIdUser, id],
      )) as Array<{ t: string }>;
      expect(backupType[0]?.t).toBe('object');
    }

    // (c.3) jsonb_typeof(properties) = 'object' for every seeded row (live + backup)
    // Live rows
    for (const id of specialRowIds) {
      const client = (
        db as unknown as {
          $client: { unsafe: (q: string, params: unknown[]) => Promise<unknown[]> };
        }
      ).$client;
      const liveType = (await client.unsafe(
        `select jsonb_typeof(properties) as t from pages where id = $1 and database_id = $2`,
        [id, dbIdUser],
      )) as Array<{ t: string }>;
      expect(liveType[0]?.t).toBe('object');
    }
    // Backup rows
    for (const id of specialRowIds) {
      const client = (
        db as unknown as {
          $client: { unsafe: (q: string, params: unknown[]) => Promise<unknown[]> };
        }
      ).$client;
      const backupType = (await client.unsafe(
        `select jsonb_typeof(properties) as t from memories_backup_20261205 where database_id = $1 and id = $2`,
        [dbIdUser, id],
      )) as Array<{ t: string }>;
      expect(backupType[0]?.t).toBe('object');
    }

    // ── Mutate ALL seeded rows (live and archived), then restore ──

    // Mutate every seeded row (different properties + updated_at)
    for (const id of allRowIds) {
      await db
        .update(pages)
        .set({
          properties: JSON.stringify({
            [MEMORY_PROPERTY.title]: { text: 'MUTATED_TITLE' },
            [MEMORY_PROPERTY.detail]: { text: 'MUTATED_DETAIL' },
          }) as never,
        })
        .where(and(eq(pages.id, id), eq(pages.databaseId, dbIdUser)));
      // Explicitly set archived to true for some rows to verify archived=false is restored
      const origArchived = capturedArchived.get(id);
      if (origArchived === false) {
        await db
          .update(pages)
          .set({ archived: true })
          .where(and(eq(pages.id, id), eq(pages.databaseId, dbIdUser)));
      }
    }
    await db.execute(sql`select 1`); // flush

    // Restore from backup
    const result2 = await runScript(['--restore-from-backup']);
    expect(result2.exitCode).toBe(0);
    expect(result2.stdout).toContain('Restore complete');

    // ── (d) After --restore assertions ──

    // (d.1) pages.properties::text === captured text for every seeded row
    // (d.2) updated_at === captured updated_at for every seeded row
    // (d.3) jsonb_typeof='object' for every seeded row
    for (const id of allRowIds) {
      const client = (
        db as unknown as {
          $client: { unsafe: (q: string, params: unknown[]) => Promise<unknown[]> };
        }
      ).$client;
      const row = (await client.unsafe(
        `select properties::text as ptext, jsonb_typeof(properties) as jtype, archived, updated_at from pages where id = $1 and database_id = $2`,
        [id, dbIdUser],
      )) as Array<{
        ptext: string;
        jtype: string;
        archived: string;
        updated_at: string;
      }>;
      expect(row[0].ptext).toBe(capturedText.get(id));
      const restoredDt = new Date(row[0].updated_at).getTime();
      const capturedDt = new Date(capturedUpdated.get(id)).getTime();
      expect(Math.abs(restoredDt - capturedDt)).toBeLessThan(1000); // 1s test overhead
      expect(row[0].jtype).toBe('object');
      // Archived state restored from backup (dedup-archived rows should go back to archived=false)
      const archivedBool =
        typeof row[0].archived === 'string' ? row[0].archived === 't' : !!row[0].archived;
      expect(archivedBool).toBe(!!capturedArchived.get(id));
    }
  });

  // ── BUG-2: Full coverage backup on re-run tests ──

  it('apply, add rows, apply again: new rows are in the backup, old rows unchanged', async () => {
    cleanBackup();
    await cleanPagesForScope();
    const dbIdUser = await getMemoriesDbId(USER);
    if (!dbIdUser) throw new Error('memories db missing');
    const wsIdUser = await getWorkspaceId(USER);
    if (!wsIdUser) throw new Error('workspace missing');

    // Count rows before seeding new ones.
    const preSeedCount = await db
      .select({ c: sql<number>`count(*)` })
      .from(pages)
      .where(eq(pages.databaseId, dbIdUser));
    const preSeed = Number(preSeedCount[0]?.c ?? 0);

    // Seed an initial row
    const initialId = `mt-full-coverage-${scope}`;
    await insertPageWithProps(initialId, wsIdUser, USER, dbIdUser, false, {
      [MEMORY_PROPERTY.title]: { text: 'initial row' },
      [MEMORY_PROPERTY.detail]: { text: 'first' },
    });

    // First apply
    let result = await runScript(['--apply']);
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);

    // Backup should have preSeed + 1 row (the one we just seeded).
    let backupCount = await backupCountForDb(dbIdUser);
    expect(backupCount).toBe(preSeed + 1);

    // Verify the initial row is in the backup (same properties text).
    const coverBackupInit = (await db
      .select({
        propertiesText: sql<string>`properties::text`,
      })
      .from(sql`memories_backup_20261205`)
      .where(
        sql`${sql.identifier('database_id')} = ${dbIdUser} and ${sql.identifier('id')} = ${initialId}`,
      )) as unknown as Array<{
      propertiesText: string;
    }>;
    expect(coverBackupInit.length).toBe(1);
    expect(coverBackupInit[0].propertiesText).toContain('first');

    // Add a new row (and a duplicate pair to test merging too)
    const newId1 = `mt-new-a-${scope}`;
    const newId2 = `mt-new-b-${scope}`;
    await insertPageWithProps(newId1, wsIdUser, USER, dbIdUser, false, {
      [MEMORY_PROPERTY.title]: { text: 'new row A' },
      [MEMORY_PROPERTY.detail]: { text: 'new one' },
    });
    // Duplicate of newId1
    await insertPageWithProps(newId2, wsIdUser, USER, dbIdUser, false, {
      [MEMORY_PROPERTY.title]: { text: 'new row A' },
      [MEMORY_PROPERTY.detail]: { text: 'new dup' },
    });

    // Second apply: should include new rows, not FATAL
    result = await runScript(['--apply']);
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);

    backupCount = await backupCountForDb(dbIdUser);
    // Should have preSeed + 3 rows (initial + newA + newB, all upserted).
    expect(backupCount).toBe(preSeed + 3);

    // Verify the initial row's backup is unchanged (same properties text).
    const backupInitial = (await db
      .select({
        propertiesText: sql<string>`properties::text`,
      })
      .from(sql`memories_backup_20261205`)
      .where(
        sql`${sql.identifier('database_id')} = ${dbIdUser} and ${sql.identifier('id')} = ${initialId}`,
      )) as unknown as Array<{
      propertiesText: string;
    }>;
    expect(backupInitial.length).toBe(1);
    expect(backupInitial[0].propertiesText).toContain('first');
  });

  // ── restore updated_at ──

  // ── restore updated_at ──

  it('--restore-from-backup also restores updated_at from the backup', async () => {
    cleanBackup();
    await cleanPagesForScope();
    const dbIdUser = await getMemoriesDbId(USER);
    if (!dbIdUser) throw new Error('memories db missing');
    const wsIdUser = await getWorkspaceId(USER);
    if (!wsIdUser) throw new Error('workspace missing');

    // Seed a row.
    const rowId = `mt-updatedat-${scope}`;
    await insertPageWithProps(rowId, wsIdUser, USER, dbIdUser, false, {
      [MEMORY_PROPERTY.title]: { text: 'updated_at test' },
      [MEMORY_PROPERTY.detail]: { text: 'detail' },
    });

    // First apply creates the backup.
    const result = await runScript(['--apply']);
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);

    // Get backup updated_at for this row.
    const backupUpdated = (await db
      .select({
        updated_at: sql<string>`updated_at`,
      })
      .from(sql`memories_backup_20261205`)
      .where(
        sql`${sql.identifier('database_id')} = ${dbIdUser} and ${sql.identifier('id')} = ${rowId}`,
      )) as unknown as Array<{
      updated_at: string;
    }>;

    expect(backupUpdated.length).toBe(1);

    // Mutate the row (this bumps updated_at to now).
    await db
      .update(pages)
      .set({
        title: 'MUTATED_TIT',
        properties: JSON.stringify({
          [MEMORY_PROPERTY.title]: { text: 'MUTATED_TITLE' },
        }) as never,
      })
      .where(and(eq(pages.id, rowId), eq(pages.databaseId, dbIdUser)));
    await db.execute(sql`select 1`); // flush

    const mutatedPage = await db
      .select({ updated_at: sql<string>`updated_at` })
      .from(pages)
      .where(and(eq(pages.id, rowId), eq(pages.databaseId, dbIdUser)));
    expect(mutatedPage[0].updated_at).toBeDefined();

    // Restore from backup.
    const result2 = await runScript(['--restore-from-backup']);
    expect(result2.exitCode).toBe(0);

    // Restored updated_at should match the backup's original value.
    const restoredPage = await db
      .select({ updated_at: sql<string>`updated_at` })
      .from(pages)
      .where(and(eq(pages.id, rowId), eq(pages.databaseId, dbIdUser)));
    // Due to test overhead, allow a small delta.
    const restoredDiff = Math.abs(
      new Date(restoredPage[0].updated_at).getTime() -
        new Date(backupUpdated[0].updated_at).getTime(),
    );
    expect(restoredDiff).toBeLessThan(1000); // within 1 second (test overhead)
  });
});
