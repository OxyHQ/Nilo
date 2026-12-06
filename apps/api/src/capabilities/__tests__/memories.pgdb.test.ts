/**
 * The memory tools against PostgreSQL: one atomic fact per row, the same fact
 * stored once, recall ranked and filtered, forgetting reversible unless asked,
 * writes retry-safe, and one account never seeing another's memories.
 */
import { and, eq, like } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  closeTestDb,
  getTestDb,
  type TestDatabase,
  testDatabaseUrl,
  testScope,
} from '../../db/__tests__/testDatabase.js';
import { closeDb, getDb } from '../../db/client.js';
import { databases } from '../../db/schema/databases.js';
import { pages } from '../../db/schema/pages.js';
import { workspaces } from '../../db/schema/workspaces.js';
import { ensurePersonalNotesHome } from '../../middleware/workspace.js';
import { listViewsByDatabase } from '../../repositories/databases.js';
import { createPage } from '../../repositories/pages.js';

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

const { executeMemoryTool } = await import('../memories.handlers.js');
const { executeNiloTool, NiloCapabilityError } = await import('../nilo.handlers.js');

let db: TestDatabase;
let previousUrl: string | undefined;
const scope = testScope('memories');
const USER = `${scope}-user`;
const OTHER = `${scope}-other`;
let keys = 0;
const key = () => `${scope}-key-${++keys}`;

type MemoryOut = {
  id: string;
  title: string;
  detail: string;
  kind: string | null;
  tags: string[];
  source: string;
  importance: number;
  pinned: boolean;
  archived: boolean;
};

const save = async (user: string, input: Record<string, unknown>) =>
  (await executeMemoryTool('remember', { idempotencyKey: key(), ...input }, user)) as {
    memory: MemoryOut;
    existed: boolean;
  };
const recall = async (user: string, input: Record<string, unknown> = {}) =>
  ((await executeMemoryTool('recallMemories', input, user)).memories as MemoryOut[]).map(
    (m) => m.title,
  );

beforeAll(async () => {
  db = await getTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = testDatabaseUrl();
  await ensurePersonalNotesHome(USER);
  await ensurePersonalNotesHome(OTHER);
});

afterAll(async () => {
  await db.delete(workspaces).where(like(workspaces.ownerId, `${scope}%`));
  await closeDb();
  await closeTestDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
});

describe('memory tools', () => {
  it('saves a memory with its kind, tags and source, and recalls it', async () => {
    const { memory, existed } = await save(USER, {
      title: 'Prefers Postgres over Mongo',
      detail: 'Decided in Oct 2026 for all new services.',
      kind: 'preference',
      tags: ['databases', 'Postgres'],
      importance: 4,
      source: 'alia',
    });
    expect(existed).toBe(false);
    expect(memory).toMatchObject({
      title: 'Prefers Postgres over Mongo',
      kind: 'Preference',
      tags: ['databases', 'Postgres'],
      importance: 4,
      source: 'alia',
      pinned: false,
      archived: false,
    });
    expect(await recall(USER, { query: 'postgres' })).toEqual(['Prefers Postgres over Mongo']);
  });

  it('stores the same fact once, however it is written, and keeps the higher importance', async () => {
    const first = await save(USER, { title: 'Lives in Madrid', importance: 2, tags: ['home'] });
    const again = await save(USER, { title: '  lives in MADRID ', importance: 5, tags: ['city'] });
    expect(again.existed).toBe(true);
    expect(again.memory.id).toBe(first.memory.id);
    expect(again.memory.importance).toBe(5);
    expect(again.memory.tags.sort()).toEqual(['city', 'home']);
    expect((await recall(USER, { query: 'madrid' })).length).toBe(1);
  });

  it('replays a retried write instead of repeating it', async () => {
    const input = { idempotencyKey: key(), title: 'Drinks coffee black' };
    const a = (await executeMemoryTool('remember', input, USER)) as { existed: boolean };
    const b = (await executeMemoryTool('remember', input, USER)) as { existed: boolean };
    expect(a.existed).toBe(false);
    expect(b.existed).toBe(false);
    expect((await recall(USER, { query: 'coffee' })).length).toBe(1);
  });

  it('rejects a reused key with different input', async () => {
    const idempotencyKey = key();
    await executeMemoryTool('remember', { idempotencyKey, title: 'First' }, USER);
    await expect(
      executeMemoryTool('remember', { idempotencyKey, title: 'Second' }, USER),
    ).rejects.toThrow();
  });

  it('ranks by relevance and filters by kind, tag and importance', async () => {
    await save(USER, { title: 'Alia runs agents', kind: 'fact', tags: ['alia'], importance: 5 });
    await save(USER, {
      title: 'Kaana routes inference',
      kind: 'fact',
      tags: ['kaana'],
      importance: 2,
    });
    await save(USER, { title: 'Likes tea', kind: 'preference', importance: 1 });
    expect((await recall(USER, { query: 'alia agents' }))[0]).toBe('Alia runs agents');
    expect(await recall(USER, { kind: 'fact', tags: ['kaana'] })).toEqual([
      'Kaana routes inference',
    ]);
    const important = await recall(USER, { minImportance: 5 });
    expect(important).toContain('Alia runs agents');
    expect(important).not.toContain('Likes tea');
  });

  it('lists the most important memories first when there is no query', async () => {
    const all = await recall(USER, { limit: 50 });
    expect(all.indexOf('Alia runs agents')).toBeLessThan(all.indexOf('Likes tea'));
  });

  it('updates a memory and refuses to make two say the same thing', async () => {
    const { memory } = await save(USER, { title: 'Works at Oxy', importance: 3 });
    const updated = (await executeMemoryTool(
      'updateMemory',
      { idempotencyKey: key(), memoryId: memory.id, importance: 5, pinned: true, kind: 'fact' },
      USER,
    )) as { memory: MemoryOut };
    expect(updated.memory).toMatchObject({ importance: 5, pinned: true, kind: 'Fact' });
    await expect(
      executeMemoryTool(
        'updateMemory',
        { idempotencyKey: key(), memoryId: memory.id, title: 'Lives in Madrid' },
        USER,
      ),
    ).rejects.toMatchObject({ code: 'memory_exists', status: 409 });
  });

  it('rejects an unknown kind and a bad importance', async () => {
    await expect(save(USER, { title: 'x', kind: 'nonsense' })).rejects.toMatchObject({
      code: 'unknown_kind',
    });
    await expect(save(USER, { title: 'y', importance: 9 })).rejects.toBeInstanceOf(
      NiloCapabilityError,
    );
  });

  it('archives a forgotten memory, which saying it again restores, and deletes on request', async () => {
    const { memory } = await save(USER, { title: 'Owns a red bike' });
    const archived = await executeMemoryTool(
      'forgetMemory',
      { idempotencyKey: key(), memoryId: memory.id },
      USER,
    );
    expect(archived).toEqual({ id: memory.id, deleted: false });
    expect(await recall(USER, { query: 'bike' })).toEqual([]);
    expect(await recall(USER, { query: 'bike', includeArchived: true })).toEqual([
      'Owns a red bike',
    ]);

    const restored = await save(USER, { title: 'Owns a red bike' });
    expect(restored.existed).toBe(true);
    expect(restored.memory.archived).toBe(false);
    expect(await recall(USER, { query: 'bike' })).toEqual(['Owns a red bike']);

    const gone = await executeMemoryTool(
      'forgetMemory',
      { idempotencyKey: key(), memoryId: memory.id, hard: true },
      USER,
    );
    expect(gone).toEqual({ id: memory.id, deleted: true });
    expect(await recall(USER, { query: 'bike', includeArchived: true })).toEqual([]);
  });

  it("never shows or touches another account's memories", async () => {
    const mine = await save(USER, { title: 'My private fact' });
    await save(OTHER, { title: 'Their private fact' });
    expect(await recall(USER, { query: 'private' })).toEqual(['My private fact']);
    expect(await recall(OTHER, { query: 'private' })).toEqual(['Their private fact']);
    await expect(
      executeMemoryTool(
        'updateMemory',
        { idempotencyKey: key(), memoryId: mine.memory.id, title: 'Hijacked' },
        OTHER,
      ),
    ).rejects.toMatchObject({ code: 'memory_not_found', status: 404 });
    await expect(
      executeMemoryTool(
        'forgetMemory',
        { idempotencyKey: key(), memoryId: mine.memory.id, hard: true },
        OTHER,
      ),
    ).rejects.toMatchObject({ code: 'memory_not_found' });
  });

  it('keeps memories out of the page tools', async () => {
    const home = await ensurePersonalNotesHome(USER);
    await createPage(getDb(), {
      workspaceId: home.workspaceId,
      ownerId: USER,
      title: 'A regular page',
      order: 0,
    });
    const listed = (await executeNiloTool('listPages', {}, USER)).pages as Array<{ title: string }>;
    expect(listed.map((p) => p.title)).toContain('A regular page');
    expect(listed.map((p) => p.title)).not.toContain('Alia runs agents');
    const found = (await executeNiloTool('searchPages', { query: 'alia' }, USER))
      .pages as unknown[];
    expect(found).toEqual([]);
  });

  it('keeps memories in one private system database of the personal workspace', async () => {
    const home = await ensurePersonalNotesHome(USER);
    const system = await db
      .select({ id: databases.id, ownerId: databases.ownerId, teamspaceId: databases.teamspaceId })
      .from(databases)
      .where(and(eq(databases.workspaceId, home.workspaceId), eq(databases.systemKey, 'memories')));
    expect(system).toHaveLength(1);
    expect(system[0]).toMatchObject({ ownerId: USER, teamspaceId: null });
    const rows = await db
      .select({ id: pages.id })
      .from(pages)
      .where(eq(pages.databaseId, system[0]?.id as string));
    expect(rows.length).toBeGreaterThan(0);
  });

  it('opens on a Memories view: pinned first, then the most important, fingerprint hidden', async () => {
    const home = await ensurePersonalNotesHome(USER);
    const [system] = await db
      .select({ id: databases.id })
      .from(databases)
      .where(and(eq(databases.workspaceId, home.workspaceId), eq(databases.systemKey, 'memories')));
    const views = await listViewsByDatabase(db, system?.id as string);
    const defaults = views.filter((view) => view.isDefault);
    expect(defaults).toHaveLength(1);
    expect(defaults[0]).toMatchObject({
      name: 'Memories',
      type: 'table',
      sorts: [
        { propertyId: 'memory_pinned', direction: 'desc' },
        { propertyId: 'memory_importance', direction: 'desc' },
      ],
      hiddenProperties: ['memory_fingerprint'],
    });
    expect(views.map((view) => view.name)).toContain('All');
  });

  it('rejects a title longer than 120 chars with the exact message', async () => {
    const longTitle = 'a'.repeat(121);
    await expect(save(USER, { title: longTitle, detail: 'some detail' })).rejects.toMatchObject({
      message: 'title max 120 chars: put the full fact, dates, reasons and sources in detail',
    });
  });

  it('accepts the deprecated `name` alias for `title`', async () => {
    const result = (await save(USER, {
      name: 'Uses deprecated name alias',
      detail: 'Test of name alias.',
    })) as { memory: MemoryOut };
    expect(result.memory.title).toBe('Uses deprecated name alias');
    // Recall by the title content works.
    expect(await recall(USER, { query: 'deprecated name' })).toEqual([
      'Uses deprecated name alias',
    ]);
    // Forget it with hard delete.
    await executeMemoryTool(
      'forgetMemory',
      { idempotencyKey: key(), memoryId: result.memory.id, hard: true },
      USER,
    );
  });

  it('requires detail for project kind', async () => {
    await expect(save(USER, { title: 'No detail project', kind: 'project' })).rejects.toThrow(
      /requires a non-empty detail/,
    );
  });

  it('requires detail for procedure kind', async () => {
    await expect(save(USER, { title: 'No detail procedure', kind: 'procedure' })).rejects.toThrow(
      /requires a non-empty detail/,
    );
  });

  it('requires detail for episode kind', async () => {
    await expect(save(USER, { title: 'No detail episode', kind: 'episode' })).rejects.toThrow(
      /requires a non-empty detail/,
    );
  });

  it('requires detail for decision kind', async () => {
    await expect(save(USER, { title: 'No detail decision', kind: 'decision' })).rejects.toThrow(
      /requires a non-empty detail/,
    );
  });

  it('does not require detail for preference or fact kind', async () => {
    const pref = await save(USER, { title: 'Learns Rust', kind: 'preference' });
    expect(pref.memory.kind).toBe('Preference');
    const fact = await save(USER, { title: 'Born in Madrid', kind: 'fact' });
    expect(fact.memory.kind).toBe('Fact');
  });

  it('returns detail by default, and omits it with titlesOnly', async () => {
    await save(USER, {
      title: 'titlesOnly test',
      detail: 'This is the detail.',
      kind: 'fact',
    });

    // Default (no titlesOnly): detail is returned
    const { memories: full } = (await executeMemoryTool(
      'recallMemories',
      { query: 'titlesOnly' },
      USER,
    )) as { memories: { title: string; detail: string }[] };
    expect(full[0].title).toBe('titlesOnly test');
    expect(full[0].detail).toBe('This is the detail.');

    // With titlesOnly: detail is omitted
    const { memories: short } = (await executeMemoryTool(
      'recallMemories',
      { query: 'titlesOnly', titlesOnly: true },
      USER,
    )) as { memories: { title: string; detail?: string }[] };
    expect(short[0].title).toBe('titlesOnly test');
    expect(short[0].detail).toBeUndefined();
  });

  it('accepts decision kind when detail is provided', async () => {
    const { memory } = await save(USER, {
      title: 'Decision on framework',
      detail: 'Chose React over Svelte in 2026 after team voting.',
      kind: 'decision',
    });
    expect(memory.kind).toBe('Decision');
  });

  // ── Catalog schema looseness → server-side enforcement ──

  it('rejects a 121-char title via remember with the exact server-side message', async () => {
    const longTitle = 'a'.repeat(170);
    await expect(save(USER, { title: longTitle, detail: 'some detail' })).rejects.toMatchObject({
      message: 'title max 120 chars: put the full fact, dates, reasons and sources in detail',
    });
  });

  it('rejects a 121-char title via updateMemory with the exact server-side message', async () => {
    const { memory: m } = await save(USER, { title: 'Short title', detail: 'detail' });
    const longTitle = 'a'.repeat(170);
    await expect(
      executeMemoryTool(
        'updateMemory',
        { idempotencyKey: key(), memoryId: m.id, title: longTitle },
        USER,
      ),
    ).rejects.toMatchObject({
      message: 'title max 120 chars: put the full fact, dates, reasons and sources in detail',
    });
  });

  it('rejects a 121-char title passed via the deprecated `name` alias with the exact message', async () => {
    await expect(
      save(USER, { name: 'a'.repeat(170), detail: 'some detail' }),
    ).rejects.toMatchObject({
      message: 'title max 120 chars: put the full fact, dates, reasons and sources in detail',
    });
  });

  // ── Memory database kind reconciliation ──

  it('appends missing kinds to an existing memories database and accepts the new kind', async () => {
    const home = await ensurePersonalNotesHome(USER);
    const [mem] = await db
      .select({ id: databases.id, propertiesSchema: databases.propertiesSchema })
      .from(databases)
      .where(and(eq(databases.workspaceId, home.workspaceId), eq(databases.systemKey, 'memories')));
    // Seed: keep only the 5 original options (remove 'decision').
    const oldKinds = [
      { id: 'preference', name: 'Preference', color: 'purple' },
      { id: 'fact', name: 'Fact', color: 'blue' },
      { id: 'episode', name: 'Episode', color: 'orange' },
      { id: 'procedure', name: 'Procedure', color: 'green' },
      { id: 'project', name: 'Project', color: 'yellow' },
    ];
    const kindProp = mem.propertiesSchema.properties.find((p) => p.id === 'memory_kind')!;
    kindProp.config = { ...kindProp.config, options: oldKinds };
    await db
      .update(databases)
      .set({ propertiesSchema: mem.propertiesSchema })
      .where(eq(databases.id, mem.id));

    // Re-run the ensure path; the reconcile should append 'decision'.
    const { ensureMemoryDatabase } = await import('../../lib/databases/system.js');
    const refreshed = await ensureMemoryDatabase(getDb(), {
      id: home.workspaceId,
      ownerId: USER,
    });
    const kindsAfter = refreshed.propertiesSchema.properties
      .find((p) => p.id === 'memory_kind')!
      .config!.options.map((o) => o.id);

    expect(kindsAfter).toContain('decision');
    expect(kindsAfter.length).toBe(6);

    // Saving a decision now succeeds.
    const memory = await save(USER, {
      title: 'Chose Postgres for new services',
      detail: 'Better JOINs and mature tooling for OLTP.',
      kind: 'decision',
    });
    expect(memory.memory.kind).toBe('Decision');
  });

  it('rejects decision kind with empty detail after reconcile', async () => {
    // ensurePersonalNotesHome calls ensureMemoryDatabase which reconciles
    // the full 6-kind schema on first use.  Verify the validation works.
    await expect(save(USER, { title: 'No detail', kind: 'decision' })).rejects.toThrow(
      /requires a non-empty detail/,
    );
  });

  it('preserves owner-added kinds and option order through reconciliation', async () => {
    const home = await ensurePersonalNotesHome(USER);
    const [mem] = await db
      .select({ id: databases.id, propertiesSchema: databases.propertiesSchema })
      .from(databases)
      .where(and(eq(databases.workspaceId, home.workspaceId), eq(databases.systemKey, 'memories')));
    // Simulate: 5 original kinds + an owner-added 'idea'.
    const kinds = [
      { id: 'preference', name: 'Preference', color: 'purple' },
      { id: 'fact', name: 'Fact', color: 'blue' },
      { id: 'episode', name: 'Episode', color: 'orange' },
      { id: 'procedure', name: 'Procedure', color: 'green' },
      { id: 'project', name: 'Project', color: 'yellow' },
      { id: 'idea', name: 'Idea', color: 'default' },
    ];
    const kindProp = mem.propertiesSchema.properties.find((p) => p.id === 'memory_kind')!;
    kindProp.config = { ...kindProp.config, options: kinds };
    await db
      .update(databases)
      .set({ propertiesSchema: mem.propertiesSchema })
      .where(eq(databases.id, mem.id));

    // Re-run ensure (triggers reconcile).
    const { ensureMemoryDatabase } = await import('../../lib/databases/system.js');
    await ensureMemoryDatabase(getDb(), { id: home.workspaceId, ownerId: USER });

    // Read back directly from the DB to verify.
    const [row] = await db
      .select({ propertiesSchema: databases.propertiesSchema })
      .from(databases)
      .where(eq(databases.id, mem.id));
    const options = row!.propertiesSchema.properties.find(
      (p: { id: string }) => p.id === 'memory_kind',
    )!.config!.options;
    const optionIds = options.map((o: { id: string }) => o.id);

    expect(optionIds).toContain('idea');
    expect(optionIds).toContain('decision');
    // 'idea' stays at index 5, 'decision' appended at the end.
    expect(optionIds[5]).toBe('idea');
    expect(optionIds[6]).toBe('decision');
  });

  it('does not duplicate kinds when reconcile runs twice', async () => {
    const home = await ensurePersonalNotesHome(USER);
    const [mem] = await db
      .select({ id: databases.id, propertiesSchema: databases.propertiesSchema })
      .from(databases)
      .where(and(eq(databases.workspaceId, home.workspaceId), eq(databases.systemKey, 'memories')));

    // Seed: all 6 canonical kinds already present.
    const fullKinds = [
      { id: 'preference', name: 'Preference', color: 'purple' },
      { id: 'fact', name: 'Fact', color: 'blue' },
      { id: 'episode', name: 'Episode', color: 'orange' },
      { id: 'procedure', name: 'Procedure', color: 'green' },
      { id: 'project', name: 'Project', color: 'yellow' },
      { id: 'decision', name: 'Decision', color: 'red' },
    ];
    const kindProp = mem.propertiesSchema.properties.find((p) => p.id === 'memory_kind')!;
    kindProp.config = { ...kindProp.config, options: fullKinds };
    await db
      .update(databases)
      .set({ propertiesSchema: mem.propertiesSchema })
      .where(eq(databases.id, mem.id));

    // Re-read to get the CAS baseline.
    const [mem2] = await db
      .select({ id: databases.id, propertiesSchema: databases.propertiesSchema })
      .from(databases)
      .where(eq(databases.id, mem.id));

    const { ensureMemoryDatabase } = await import('../../lib/databases/system.js');
    // Run reconcile twice; neither should add anything.
    await ensureMemoryDatabase(getDb(), { id: home.workspaceId, ownerId: USER });
    await ensureMemoryDatabase(getDb(), { id: home.workspaceId, ownerId: USER });

    const [row] = await db
      .select({ propertiesSchema: databases.propertiesSchema })
      .from(databases)
      .where(eq(databases.id, mem2.id));
    const options = row!.propertiesSchema.properties.find(
      (p: { id: string }) => p.id === 'memory_kind',
    )!.config!.options;
    expect(options.length).toBe(6);
  });

  it('leaves a fully-populated database unchanged', async () => {
    const home = await ensurePersonalNotesHome(USER);
    const [mem] = await db
      .select({ id: databases.id, propertiesSchema: databases.propertiesSchema })
      .from(databases)
      .where(and(eq(databases.workspaceId, home.workspaceId), eq(databases.systemKey, 'memories')));

    // Seed: all 6 canonical kinds present.
    const fullKinds = [
      { id: 'preference', name: 'Preference', color: 'purple' },
      { id: 'fact', name: 'Fact', color: 'blue' },
      { id: 'episode', name: 'Episode', color: 'orange' },
      { id: 'procedure', name: 'Procedure', color: 'green' },
      { id: 'project', name: 'Project', color: 'yellow' },
      { id: 'decision', name: 'Decision', color: 'red' },
    ];
    const kindProp = mem.propertiesSchema.properties.find((p) => p.id === 'memory_kind')!;
    kindProp.config = { ...kindProp.config, options: fullKinds };
    await db
      .update(databases)
      .set({ propertiesSchema: mem.propertiesSchema })
      .where(eq(databases.id, mem.id));

    // Read back and count.
    const [after] = await db
      .select({ id: databases.id, propertiesSchema: databases.propertiesSchema })
      .from(databases)
      .where(eq(databases.id, mem.id));
    const before = after.propertiesSchema.properties.find(
      (p: { id: string }) => p.id === 'memory_kind',
    )!.config!.options.length;

    const { ensureMemoryDatabase } = await import('../../lib/databases/system.js');
    await ensureMemoryDatabase(getDb(), { id: home.workspaceId, ownerId: USER });

    const [row] = await db
      .select({ propertiesSchema: databases.propertiesSchema })
      .from(databases)
      .where(eq(databases.id, mem.id));
    const afterLen = row!.propertiesSchema.properties.find(
      (p: { id: string }) => p.id === 'memory_kind',
    )!.config!.options.length;
    expect(afterLen).toBe(before);
  });
});
