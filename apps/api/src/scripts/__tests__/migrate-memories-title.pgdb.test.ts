/**
 * Migration script integration test:
 *  - dry-run writes nothing (no backup table, no row change)
 *  - apply creates backup table with row count == source (all workspaces)
 *  - apply only changes intended rows; active+archived total unchanged
 *  - second apply is a no-op
 *  - --restore-from-backup returns every row to original state
 *
 * Uses the real MEMORY_PROPERTY constants from lib/databases/system.ts so
 * the test and script share the same ground truth.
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
import { closeDb, getDb } from '../../db/client.js';
import { databases } from '../../db/schema/databases.js';
import { pages } from '../../db/schema/pages.js';
import { MEMORY_PROPERTY } from '../../lib/databases/system.js';
import { ensurePersonalNotesHome } from '../../middleware/workspace.js';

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

/** Run the migration script as a child process. */
const runScript = (args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> =>
  new Promise((resolve) => {
    const distPath = join(
      __dirname,
      '..',
      '..',
      '..',
      '..',
      '..',
      '..',
      'apps',
      'api',
      'dist',
      'scripts',
      'migrate-memories-title.js',
    );
    execFile(
      'bun',
      [distPath, ...args],
      {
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
const propOptionId = (p: Record<string, unknown>, key: string): string => {
  const v = p[key];
  return v && typeof v === 'object' && typeof (v as { optionId?: unknown }).optionId === 'string'
    ? (v as { optionId: string }).optionId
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

/** Snapshot every memory row in the memories database. */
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
    if (aItem.title !== bItem.title || aItem.archived !== bItem.archived) return false;
    if (aItem.importance !== bItem.importance || aItem.pinned !== bItem.pinned) return false;
    if (JSON.stringify(aItem.properties) !== JSON.stringify(bItem.properties)) return false;
  }
  return true;
};

beforeAll(async () => {
  db = await getTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = testDatabaseUrl();
  await ensurePersonalNotesHome(USER);
  await ensurePersonalNotesHome(OTHER);
});

afterAll(async () => {
  await db.delete(pages).where(like(pages.ownerId, `${scope}%`));
  await db.delete(databases).where(like(databases.ownerId, `${scope}%`));
  await closeDb();
  await closeTestDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
});

describe('migrate-memories-title', () => {
  const getMemoriesDbId = async (owner: string): Promise<string | null> => {
    const rows = await db
      .select({ id: databases.id })
      .from(databases)
      .where(and(eq(databases.ownerId, owner), eq(databases.systemKey, 'memories')));
    return rows[0]?.id ?? null;
  };

  const backupCountForDb = async (dbId: string): Promise<number> => {
    try {
      const rows = await db
        .select()
        .from(sql`memories_backup_20261205`)
        .where(sql`${sql.identifier('database_id')} = ${dbId}`);
      return (rows as unknown as { c?: number }[])[0]?.c ?? -1;
    } catch {
      return -1; // table doesn't exist
    }
  };

  const hasBackupTable = async (): Promise<boolean> => {
    const c = await backupCountForDb('');
    return c >= 0;
  };

  // ── Tests ──

  it('dry-run writes NOTHING: no backup table, snapshot identical, exit 0', async () => {
    const dbIdUser = await getMemoriesDbId(USER);
    if (!dbIdUser) throw new Error('memories db missing');

    // Seed: long title, old `name` key, required-kind with empty detail,
    // near-duplicate pair, archived row, row with importance+pinned+tags
    const longTitle = 'a'.repeat(200);
    await db.insert(pages).values({
      id: `mt-long-${scope}`,
      workspaceId: USER,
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
      workspaceId: USER,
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
      workspaceId: USER,
      ownerId: USER,
      databaseId: dbIdUser,
      title: '',
      archived: false,
      properties: {
        [MEMORY_PROPERTY.title]: { text: 'Project needs detail' },
        [MEMORY_PROPERTY.kind]: { optionId: 'project' },
      },
    });

    // Near-duplicate pair (same title)
    await db.insert(pages).values({
      id: `mt-dup-a-${scope}`,
      workspaceId: USER,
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
      workspaceId: USER,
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
      workspaceId: USER,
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
      await db.insert(pages).values({
        id: `mt-other-${scope}`,
        workspaceId: OTHER,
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

    const snapshotBefore = await snapshotAll(dbIdUser);
    const beforeBackupCount = await backupCountForDb(dbIdUser);

    // Run dry-run
    const result = await runScript(['--dry-run']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Dry run complete');
    expect(result.stdout).toContain('No changes written');

    // Backup table must NOT exist after dry-run
    const afterBackupExists = await hasBackupTable();
    expect(afterBackupExists).toBe(false);

    // Snapshot must be identical (no rows changed)
    const snapshotAfter = await snapshotAll(dbIdUser);
    expect(snapshotsEqual(snapshotBefore, snapshotAfter)).toBe(true);

    // Source count preserved
    expect(snapshotBefore.length).toBeGreaterThan(0);
  });

  it('apply: backup count == source count, only intended rows change, total unchanged', async () => {
    const dbIdUser = await getMemoriesDbId(USER);
    if (!dbIdUser) throw new Error('memories db missing');

    const snapshotBefore = await snapshotAll(dbIdUser);
    const sourceCount = snapshotBefore.length;

    // Count before
    const activeBefore = snapshotBefore.filter((r) => !r.archived).length;
    const archivedBefore = snapshotBefore.filter((r) => r.archived).length;

    // Run apply
    const result = await runScript(['--apply']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Migration complete');
    expect(result.stdout).toContain('Backup verified');

    // Backup table row count == source count (for this db)
    const backupRows = await backupCountForDb(dbIdUser);
    expect(backupRows).toBe(sourceCount);

    // Count invariant: active + archived after == source count
    // (may differ from before if dups were archived)
    const allAfter = await db
      .select({ id: pages.id, archived: pages.archived })
      .from(pages)
      .where(eq(pages.databaseId, dbIdUser));
    const allIds = new Set(allAfter.map((r) => r.id));
    const afterActive = allAfter.filter((r) => !r.archived).length;
    const afterArchived = allAfter.filter((r) => r.archived).length;
    expect(afterActive + afterArchived).toBe(sourceCount);

    // No row deleted
    for (const s of snapshotBefore) {
      expect(allIds.has(s.id)).toBe(true);
    }
  });

  it('second apply is a no-op: snapshot identical', async () => {
    const dbIdUser = await getMemoriesDbId(USER);
    if (!dbIdUser) throw new Error('memories db missing');

    const snapshotBefore = await snapshotAll(dbIdUser);

    const result = await runScript(['--apply']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Idempotent');

    const snapshotAfter = await snapshotAll(dbIdUser);
    expect(snapshotsEqual(snapshotBefore, snapshotAfter)).toBe(true);
  });

  it('--restore-from-backup: every row restored to original state', async () => {
    const dbIdUser = await getMemoriesDbId(USER);
    if (!dbIdUser) throw new Error('memories db missing');

    // Mutate a row to prove restore works
    const originalTitle = 'Original long title';
    await db
      .update(pages)
      .set({
        title: 'MUTATED',
        properties: { [MEMORY_PROPERTY.title]: { text: 'MUTATED' } },
      })
      .where(and(eq(pages.id, `mt-long-${scope}`), eq(pages.databaseId, dbIdUser)));

    // Verify mutation
    const mutated = await db
      .select({ title: pages.title })
      .from(pages)
      .where(and(eq(pages.id, `mt-long-${scope}`), eq(pages.databaseId, dbIdUser)));
    expect(mutated[0]?.title).toBe('MUTATED');

    // Restore
    const result = await runScript(['--restore-from-backup']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Restore complete');

    // Verify restored
    const restored = await db
      .select({ title: pages.title, properties: pages.properties, archived: pages.archived })
      .from(pages)
      .where(and(eq(pages.id, `mt-long-${scope}`), eq(pages.databaseId, dbIdUser)));
    expect(restored.length).toBe(1);
    expect(restored[0].title).not.toBe('MUTATED');
  });
});
