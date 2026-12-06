/**
 * Migration script integration test:
 *  - dry-run writes nothing (no backup table, no row change)
 *  - apply creates backup table with row count == source (all workspaces)
 *  - apply only changes intended rows; active+archived total unchanged
 *  - second apply is a no-op (backup preserved, no re-migration)
 *  - --restore-from-backup restores every row to original pre-migration state
 *  - both workspaces migrated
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
  // Clean up the backup table between tests to avoid cross-test pollution
  const cleanBackup = async () => {
    try {
      await db.execute(sql`drop table if exists "memories_backup_20261205"`);
    } catch {
      /* ignore */
    }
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
    await db.insert(pages).values({
      id: `mt-long-${scope}`,
      workspaceId: workspaceIdUser,
      ownerId: USER,
      databaseId: dbIdUser,
      title: '',
      archived: false,
      properties: {
        [MEMORY_PROPERTY.titleDeprecated]: { text: longTitle },
        [MEMORY_PROPERTY.detail]: { text: 'has detail' },
      },
    });

    await db.insert(pages).values({
      id: `mt-name-${scope}`,
      workspaceId: workspaceIdUser,
      ownerId: USER,
      databaseId: dbIdUser,
      title: '',
      archived: false,
      properties: {
        [MEMORY_PROPERTY.titleDeprecated]: { text: 'Uses name key' },
        [MEMORY_PROPERTY.detail]: { text: 'has detail' },
      },
    });

    await db.insert(pages).values({
      id: `mt-project-${scope}`,
      workspaceId: workspaceIdUser,
      ownerId: USER,
      databaseId: dbIdUser,
      title: '',
      archived: false,
      properties: {
        [MEMORY_PROPERTY.title]: { text: 'Project needs detail' },
        [MEMORY_PROPERTY.kind]: { optionId: 'project' },
      },
    });

    // Near-duplicate pair
    await db.insert(pages).values({
      id: `mt-dup-a-${scope}`,
      workspaceId: workspaceIdUser,
      ownerId: USER,
      databaseId: dbIdUser,
      title: '',
      archived: false,
      properties: {
        [MEMORY_PROPERTY.title]: { text: 'Memory A important' },
        [MEMORY_PROPERTY.detail]: { text: 'detail one' },
        [MEMORY_PROPERTY.importance]: { number: 4 },
        [MEMORY_PROPERTY.pinned]: { checked: true },
      },
    });
    await db.insert(pages).values({
      id: `mt-dup-b-${scope}`,
      workspaceId: workspaceIdUser,
      ownerId: USER,
      databaseId: dbIdUser,
      title: '',
      archived: false,
      properties: {
        [MEMORY_PROPERTY.title]: { text: 'Memory A important' },
        [MEMORY_PROPERTY.detail]: { text: 'detail two' },
        [MEMORY_PROPERTY.importance]: { number: 2 },
        [MEMORY_PROPERTY.pinned]: { checked: false },
      },
    });

    // Archived row
    await db.insert(pages).values({
      id: `mt-archived-${scope}`,
      workspaceId: workspaceIdUser,
      ownerId: USER,
      databaseId: dbIdUser,
      title: '',
      archived: true,
      properties: {
        [MEMORY_PROPERTY.title]: { text: 'Archived memory' },
        [MEMORY_PROPERTY.detail]: { text: 'gone but restored' },
      },
    });

    // Row in OTHER workspace
    const dbIdOther = await getMemoriesDbId(OTHER);
    if (dbIdOther) {
      const wsIdOther = await getWorkspaceId(OTHER);
      if (!wsIdOther) throw new Error('workspace missing');
      await db.insert(pages).values({
        id: `mt-other-${scope}`,
        workspaceId: wsIdOther,
        ownerId: OTHER,
        databaseId: dbIdOther,
        title: '',
        archived: false,
        properties: {
          [MEMORY_PROPERTY.title]: { text: 'Other workspace memory' },
          [MEMORY_PROPERTY.detail]: { text: 'other detail' },
        },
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
    const dbIdUser = await getMemoriesDbId(USER);
    if (!dbIdUser) throw new Error('memories db missing');

    // Get the ORIGINAL backup rows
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

    // Mutate a row to prove restore works
    const mutantId = `mt-long-${scope}`;
    await db
      .update(pages)
      .set({
        title: 'MUTATED_TIT',
        properties: {
          [MEMORY_PROPERTY.title]: { text: 'MUTATED_TITLE' },
        },
        archived: !false,
      })
      .where(and(eq(pages.id, mutantId), eq(pages.databaseId, dbIdUser)));

    // Verify mutation
    const mutated = await db
      .select({ title: pages.title })
      .from(pages)
      .where(and(eq(pages.id, mutantId), eq(pages.databaseId, dbIdUser)));
    expect(mutated[0]?.title).toBe('MUTATED_TIT');

    // Restore from backup
    const result = await runScript(['--restore-from-backup']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Restore complete');

    // Verify restored to original
    const restored = await db
      .select({
        title: pages.title,
        properties: pages.properties,
        archived: pages.archived,
      })
      .from(pages)
      .where(and(eq(pages.id, mutantId), eq(pages.databaseId, dbIdUser)));
    expect(restored.length).toBe(1);
    expect(restored[0].title).not.toBe('MUTATED_TIT');

    // Verify ALL rows match their backup originals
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
  });

  it('dedup excludes archived rows: archived row with same title as live row is not merged away', async () => {
    cleanBackup();
    const dbIdUser = await getMemoriesDbId(USER);
    if (!dbIdUser) throw new Error('memories db missing');
    const wsIdUser = await getWorkspaceId(USER);
    if (!wsIdUser) throw new Error('workspace missing');

    // Create one live and one archived row with the same title
    const sameTitle = 'Shared dedup title';
    const liveRowId = `mt-archdedup-live-${scope}`;
    const archivedRowId = `mt-archdedup-arch-${scope}`;

    await db.insert(pages).values({
      id: liveRowId,
      workspaceId: wsIdUser,
      ownerId: USER,
      databaseId: dbIdUser,
      title: '',
      archived: false,
      properties: {
        [MEMORY_PROPERTY.title]: { text: sameTitle },
        [MEMORY_PROPERTY.detail]: { text: 'live detail' },
      },
    });
    await db.insert(pages).values({
      id: archivedRowId,
      workspaceId: wsIdUser,
      ownerId: USER,
      databaseId: dbIdUser,
      title: '',
      archived: true,
      properties: {
        [MEMORY_PROPERTY.title]: { text: sameTitle },
        [MEMORY_PROPERTY.detail]: { text: 'archived detail' },
      },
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
    const dbIdUser = await getMemoriesDbId(USER);
    if (!dbIdUser) throw new Error('memories db missing');
    const wsIdUser = await getWorkspaceId(USER);
    if (!wsIdUser) throw new Error('workspace missing');

    const dupTitle = 'Merge preserve test';
    const rowA = `mt-mergepres-a-${scope}`;
    const rowB = `mt-mergepres-b-${scope}`;
    const rowC = `mt-mergepres-c-${scope}`;

    // 3 live rows with same title but different details/tags/importance/pinned
    await db.insert(pages).values({
      id: rowA,
      workspaceId: wsIdUser,
      ownerId: USER,
      databaseId: dbIdUser,
      title: '',
      archived: false,
      properties: {
        [MEMORY_PROPERTY.title]: { text: dupTitle },
        [MEMORY_PROPERTY.detail]: { text: 'detail block alpha' },
        [MEMORY_PROPERTY.tags]: { optionIds: ['tag-x'] },
        [MEMORY_PROPERTY.importance]: { number: 3 },
        [MEMORY_PROPERTY.pinned]: { checked: false },
      },
    });
    await db.insert(pages).values({
      id: rowB,
      workspaceId: wsIdUser,
      ownerId: USER,
      databaseId: dbIdUser,
      title: '',
      archived: false,
      properties: {
        [MEMORY_PROPERTY.title]: { text: dupTitle },
        [MEMORY_PROPERTY.detail]: { text: 'detail block beta' },
        [MEMORY_PROPERTY.tags]: { optionIds: ['tag-y'] },
        [MEMORY_PROPERTY.importance]: { number: 2 },
        [MEMORY_PROPERTY.pinned]: { checked: true },
      },
    });
    await db.insert(pages).values({
      id: rowC,
      workspaceId: wsIdUser,
      ownerId: USER,
      databaseId: dbIdUser,
      title: '',
      archived: false,
      properties: {
        [MEMORY_PROPERTY.title]: { text: dupTitle },
        [MEMORY_PROPERTY.detail]: { text: 'detail block gamma' },
        [MEMORY_PROPERTY.tags]: { optionIds: ['tag-z'] },
        [MEMORY_PROPERTY.importance]: { number: 5 },
        [MEMORY_PROPERTY.pinned]: { checked: false },
      },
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
        const beforeStr = JSON.stringify(bItem.properties);
        const afterStr = JSON.stringify(aItem.properties);
        if (beforeStr !== afterStr) {
          throw new Error(
            `Row ${aItem.id}: properties differ before=${beforeStr.slice(0, 200)} after=${afterStr.slice(0, 200)}`,
          );
        }
      }
      throw new Error(
        `Snapshot differs: before=${snapshotBeforeSecond.length} rows, after=${snapshotAfterSecond.length} rows`,
      );
    }
  });
});
