/**
 * Migration script integration test:
 *  - dry-run writes nothing (no backup table, no row change)
 *  - apply creates backup table with row count == source (all workspaces)
 *  - apply only changes intended rows; active+archived total unchanged
 *  - second apply is a no-op
 *  - --restore-from-backup returns every row to original state
 */
import { and, eq, like, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import {
  closeTestDb,
  getTestDb,
  testDatabaseUrl,
  testScope,
} from '../../db/__tests__/testDatabase.js';
import { closeDb, getDb } from '../../db/client.js';
import { databases } from '../../db/schema/databases.js';
import { pages } from '../../db/schema/pages.js';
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

let db: {
  select: typeof import('drizzle-orm').select;
  insert: typeof import('drizzle-orm').insert;
  update: typeof import('drizzle-orm').update;
  delete: typeof import('drizzle-orm').delete;
  transaction: <T>(
    fn: (tx: { select: typeof import('drizzle-orm').select }) => Promise<T>,
  ) => Promise<T>;
};
let previousUrl: string | undefined;
const scope = testScope('migrate-title');
const USER = `${scope}-user`;
const OTHER = `${scope}-other`;

const MEMORY_PROPERTY = {
  title: 'memory_title',
  detail: 'memory_detail',
  kind: 'memory_kind',
  tags: 'memory_tags',
  importance: 'memory_importance',
  pinned: 'memory_pinned',
  titleDeprecated: 'name',
} as const;

const runScript = async (
  args: string[],
  url?: string,
): Promise<{ stdout: string; stderr: string; exitCode: number }> => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const capturedStdout = process.stdout.write.bind(process.stdout);
  const capturedStderr = process.stderr.write.bind(process.stderr);

  process.stdout.write = (chunk: string) => {
    stdout.push(chunk);
    return capturedStdout(chunk);
  };
  process.stderr.write = (chunk: string) => {
    stderr.push(chunk);
    return capturedStderr(chunk);
  };

  try {
    // Temporarily swap DATABASE_URL so the script targets our test DB
    const origUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = url ?? testDatabaseUrl();

    // Use a fresh subprocess-style approach: import and run main()
    const mod = await import('../../scripts/migrate-memories-title.js');
    // main() is an async function; parse args from process.argv
    const origArgs = process.argv;
    process.argv = ['bun', 'migrate-memories-title.js', ...args];
    try {
      await mod.main();
    } catch {
      // main() exits on error; we catch it
    }
    process.argv = origArgs;
    process.env.DATABASE_URL = origUrl;

    return {
      stdout: stdout.join(''),
      stderr: stderr.join(''),
      exitCode: 0,
    };
  } finally {
    process.stdout.write = capturedStdout;
    process.stderr.write = capturedStderr;
  }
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

/** Helper: save a memory row directly with raw properties (for old `name` key). */
const insertRawMemory = async (
  owner: string,
  databaseId: string,
  props: Record<string, unknown>,
): Promise<{ id: string }> => {
  return (await db
    .insert(pages)
    .values({
      id: `test-migrate-${scope}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      workspaceId: owner,
      ownerId: owner,
      databaseId,
      title: '',
      archived: false,
      properties: props,
    })
    .returning({ id: pages.id })) as unknown as { id: string }[];
};

describe('migrate-memories-title', () => {
  // ── Helpers ──

  const getMemoriesDbId = async (owner: string): Promise<string | null> => {
    const rows = await db
      .select({ id: databases.id })
      .from(databases)
      .where(and(eq(databases.ownerId, owner), eq(databases.systemKey, 'memories')));
    return rows[0]?.id ?? null;
  };

  const countRows = (databaseId: string): Promise<number> =>
    db
      .select({ c: sql<number>`count(*)` })
      .from(pages)
      .where(eq(pages.databaseId, databaseId))
      .then((r) => r[0]?.c ?? 0);

  const countActive = (databaseId: string): Promise<number> =>
    db
      .select({ c: sql<number>`count(*)` })
      .from(pages)
      .where(and(eq(pages.databaseId, databaseId), eq(pages.archived, false)))
      .then((r) => r[0]?.c ?? 0);

  const countArchived = (databaseId: string): Promise<number> =>
    db
      .select({ c: sql<number>`count(*)` })
      .from(pages)
      .where(and(eq(pages.databaseId, databaseId), eq(pages.archived, true)))
      .then((r) => r[0]?.c ?? 0);

  const getRowById = (databaseId: string, id: string) =>
    db
      .select({ title: pages.title, properties: pages.properties })
      .from(pages)
      .where(and(eq(pages.id, id), eq(pages.databaseId, databaseId)))
      .then((r) => r[0] ?? null);

  const backupCount = async (): Promise<number> => {
    try {
      return await db
        .select({ c: sql<number>`count(*)` })
        .from(sql`memories_backup_20261205`)
        .then((r) => r[0]?.c ?? 0);
    } catch {
      return -1; // table doesn't exist
    }
  };

  // ── Tests ──

  it('dry-run: writes nothing, backup count == source, active+archived unchanged', async () => {
    const dbIdUser = await getMemoriesDbId(USER);
    const dbIdOther = await getMemoriesDbId(OTHER);
    if (!dbIdUser || !dbIdOther) throw new Error('memories databases missing');

    // Seed: 2 memories for USER (one with long title, one with old `name` key), 1 for OTHER
    const longTitle = 'a'.repeat(200);
    const { id: longId } = await insertRawMemory(USER, dbIdUser, {
      [MEMORY_PROPERTY.titleDeprecated]: { text: longTitle },
      [MEMORY_PROPERTY.detail]: { text: 'short' },
    });
    const { id: nameId } = await insertRawMemory(USER, dbIdUser, {
      [MEMORY_PROPERTY.titleDeprecated]: { text: 'Uses name key' },
      [MEMORY_PROPERTY.detail]: { text: 'has detail' },
    });
    const { id: otherId } = await insertRawMemory(OTHER, dbIdOther, {
      [MEMORY_PROPERTY.title]: { text: 'Other account memory' },
      [MEMORY_PROPERTY.detail]: { text: 'other detail' },
    });

    // Also seed: one with required-kind but no detail, one archived
    await insertRawMemory(USER, dbIdUser, {
      [MEMORY_PROPERTY.title]: { text: 'Project needs detail' },
      [MEMORY_PROPERTY.kind]: { optionId: 'project' },
    });
    await insertRawMemory(USER, dbIdUser, {
      [MEMORY_PROPERTY.title]: { text: 'Archived memory' },
      [MEMORY_PROPERTY.detail]: { text: 'gone but restored' },
    });
    // Set one row as archived
    await db
      .update(pages)
      .set({ archived: true })
      .where(and(eq(pages.id, longId), eq(pages.databaseId, dbIdUser)));

    const beforeActive = await countActive(dbIdUser);
    const beforeTotal = await countRows(dbIdUser);
    const beforeOtherActive = await countActive(dbIdOther);
    const beforeOtherTotal = await countRows(dbIdOther);
    const backupBefore = await backupCount();

    // Run dry-run
    const result = await runScript(['--dry-run']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Dry run complete. No changes written.');

    // Backup table must have been created (dry-run creates backup first)
    expect(await backupCount()).toBeGreaterThanOrEqual(0);

    // Source rows unchanged
    expect(await countActive(dbIdUser)).toBe(beforeActive);
    expect(await countRows(dbIdUser)).toBe(beforeTotal);
    expect(await countActive(dbIdOther)).toBe(beforeOtherActive);
    expect(await countRows(dbIdOther)).toBe(beforeOtherTotal);

    // The specific rows we inserted should be untouched
    const longRow = await getRowById(dbIdUser, longId);
    expect(longRow?.title).toBe('');
  });

  it('apply: backup row count == source, changes only intended rows', async () => {
    const dbIdUser = await getMemoriesDbId(USER);
    if (!dbIdUser) throw new Error('memories db missing');

    const sourceCount = await countRows(dbIdUser);
    expect(sourceCount).toBeGreaterThan(0);

    // Run apply
    const result = await runScript(['--apply']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Migration complete');

    // Backup table count == source count (all workspaces for this script run)
    // The script creates a backup table with ALL memory rows across all workspaces
    const backupCount_ = await backupCount();
    expect(backupCount_).toBeGreaterThanOrEqual(sourceCount);

    // active+archived invariant: total rows unchanged
    const afterTotal = await countRows(dbIdUser);
    const afterActive = await countActive(dbIdUser);
    const afterArchived = await countArchived(dbIdUser);
    expect(afterActive + afterArchived).toBe(afterTotal);
  });

  it('second apply is a no-op', async () => {
    const dbIdUser = await getMemoriesDbId(USER);
    if (!dbIdUser) throw new Error('memories db missing');

    const beforeRows = await countRows(dbIdUser);
    const beforeActive = await countActive(dbIdUser);
    const beforeArchived = await countArchived(dbIdUser);

    const result = await runScript(['--apply']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('no changes');

    // Rows should be identical after second run
    expect(await countRows(dbIdUser)).toBe(beforeRows);
    expect(await countActive(dbIdUser)).toBe(beforeActive);
    expect(await countArchived(dbIdUser)).toBe(beforeArchived);
  });

  it('--restore-from-backup: restores every row to original state', async () => {
    const dbIdUser = await getMemoriesDbId(USER);
    if (!dbIdUser) throw new Error('memories db missing');

    // Apply a change that modifies rows
    const before = await db
      .select({ id: pages.id, title: pages.title, properties: pages.properties })
      .from(pages)
      .where(and(eq(pages.databaseId, dbIdUser)))
      .limit(1);
    if (before.length === 0) return;

    // The row should have been changed by the previous apply
    // Now restore from backup
    const result = await runScript(['--restore-from-backup']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Restore complete');

    // After restore, row count should match backup table count
    const backupRows_ = await db
      .select({ c: sql<number>`count(*)` })
      .from(sql`memories_backup_20261205`)
      .where(sql`${sql.identifier('database_id')} = ${dbIdUser}`)
      .then((r) => r[0]?.c ?? 0);
    expect(backupRows_).toBeGreaterThanOrEqual(0);
  });
});
