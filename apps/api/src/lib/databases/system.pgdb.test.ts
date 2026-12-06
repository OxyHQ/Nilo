/**
 * pgdb tests for reconcileMemoryTitle in ensureMemoryDatabase.
 *
 * Runs only under `test:pgdb` (real Postgres). The unit tests are in
 * system.test.ts.
 *
 * Each test uses its own workspace because the
 * `databases_workspace_system_key` unique constraint permits only one
 * `memories` database per workspace.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { databaseViews } from '../../db/schema/databases.js';
import { databases } from '../../db/schema/databases.js';
import {
  getTestDb,
  closeTestDb,
  seedWorkspace,
  type TestDatabase,
} from '../../db/__tests__/testDatabase.js';
import { NAME_PROPERTY_ID } from '@oxy.so/nilo-contracts';
import { findDatabaseById } from '../../repositories/databases.js';
import { ensureMemoryDatabase, MEMORY_KINDS, MEMORY_PROPERTY } from './system.js';

describe('reconcileMemoryTitle on existing memories database', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await getTestDb();
  });

  afterAll(async () => {
    await closeTestDb();
  });

  it('renames "Memory" → "Title", keeps id/type/config, leaves other props intact', async () => {
    const workspaceId = await seedWorkspace(db, 'reconcile-a');
    const [mem] = await db
      .insert(databases)
      .values({
        workspaceId,
        name: 'Memories (legacy)',
        ownerId: `owner-${workspaceId}-a`,
        systemKey: 'memories',
        propertiesSchema: {
          properties: [
            { id: MEMORY_PROPERTY.title, name: 'Memory', type: 'text' },
            { id: MEMORY_PROPERTY.detail, name: 'Detail', type: 'text' },
            { id: MEMORY_PROPERTY.fingerprint, name: 'Fingerprint', type: 'text' },
            { id: MEMORY_PROPERTY.kind, name: 'Kind', type: 'select', config: { options: [] } },
            {
              id: MEMORY_PROPERTY.tags,
              name: 'Tags',
              type: 'multi_select',
              config: { options: [] },
            },
          ],
        },
      })
      .returning({ id: databases.id });
    const memoriesId = mem.id;

    const before = await findDatabaseById(db, memoriesId);
    expect(
      before?.propertiesSchema.properties.find((p) => p.id === MEMORY_PROPERTY.title)?.name,
    ).toBe('Memory');

    await ensureMemoryDatabase(db, { id: workspaceId, ownerId: `owner-${workspaceId}-a` });

    const after = await findDatabaseById(db, memoriesId);
    const titleProp = after?.propertiesSchema.properties.find(
      (p) => p.id === MEMORY_PROPERTY.title,
    );
    expect(titleProp?.name).toBe('Title');
    expect(titleProp?.id).toBe('memory_title');
    expect(titleProp?.type).toBe('text');
    // Other properties untouched.
    expect(
      after?.propertiesSchema.properties.find((p) => p.id === MEMORY_PROPERTY.detail)?.name,
    ).toBe('Detail');
    // Kind: options are filled with the canonical MEMORY_KINDS.
    const kindProp = after?.propertiesSchema.properties.find((p) => p.id === MEMORY_PROPERTY.kind);
    expect(kindProp?.type).toBe('select');
    expect(kindProp?.config?.options).toEqual(MEMORY_KINDS.map((k) => ({ ...k })));
    // Tags: empty config is unchanged.
    const tagsProp = after?.propertiesSchema.properties.find((p) => p.id === MEMORY_PROPERTY.tags);
    expect(tagsProp?.config).toEqual({ options: [] });
  });

  it('leaves a custom name untouched', async () => {
    const workspaceId = await seedWorkspace(db, 'reconcile-b');
    const [mem] = await db
      .insert(databases)
      .values({
        workspaceId,
        name: 'Custom',
        ownerId: `owner-${workspaceId}-b`,
        systemKey: 'memories',
        propertiesSchema: {
          properties: [
            { id: MEMORY_PROPERTY.title, name: 'My notes', type: 'text' },
            { id: MEMORY_PROPERTY.detail, name: 'Detail', type: 'text' },
          ],
        },
      })
      .returning({ id: databases.id });
    const memoriesId = mem.id;

    await ensureMemoryDatabase(db, { id: workspaceId, ownerId: `owner-${workspaceId}-b` });

    const after = await findDatabaseById(db, memoriesId);
    const titleProp = after?.propertiesSchema.properties.find(
      (p) => p.id === MEMORY_PROPERTY.title,
    );
    // Custom name must not be changed.
    expect(titleProp?.name).toBe('My notes');
  });

  it('is a no-op when already "Title"', async () => {
    const workspaceId = await seedWorkspace(db, 'reconcile-c');
    const [mem] = await db
      .insert(databases)
      .values({
        workspaceId,
        name: 'Already Title',
        ownerId: `owner-${workspaceId}-c`,
        systemKey: 'memories',
        propertiesSchema: {
          properties: [
            { id: MEMORY_PROPERTY.title, name: 'Title', type: 'text' },
            { id: MEMORY_PROPERTY.detail, name: 'Detail', type: 'text' },
          ],
        },
      })
      .returning({ id: databases.id });
    const memoriesId = mem.id;

    // Check the database's updatedAt before and after ensure.
    const beforeUpdateAt = (
      await db
        .select({ updatedAt: databases.updatedAt })
        .from(databases)
        .where(eq(databases.id, memoriesId))
    )[0]?.updatedAt;
    // Sleep a tick to ensure any write would change updatedAt.
    await new Promise((r) => setTimeout(r, 10));
    await ensureMemoryDatabase(db, { id: workspaceId, ownerId: `owner-${workspaceId}-c` });
    const afterUpdateAt = (
      await db
        .select({ updatedAt: databases.updatedAt })
        .from(databases)
        .where(eq(databases.id, memoriesId))
    )[0]?.updatedAt;
    // If no UPDATE happened, updatedAt is unchanged.
    expect(afterUpdateAt).toEqual(beforeUpdateAt);
  });

  it('does not throw when memory_title property is absent', async () => {
    const workspaceId = await seedWorkspace(db, 'reconcile-d');
    const [mem] = await db
      .insert(databases)
      .values({
        workspaceId,
        name: 'No title prop',
        ownerId: `owner-${workspaceId}-d`,
        systemKey: 'memories',
        propertiesSchema: {
          properties: [{ id: MEMORY_PROPERTY.detail, name: 'Detail', type: 'text' }],
        },
      })
      .returning({ id: databases.id });
    const memoriesId = mem.id;

    // Should not throw.
    await expect(
      ensureMemoryDatabase(db, { id: workspaceId, ownerId: `owner-${workspaceId}-d` }),
    ).resolves.toBeDefined();
    // Properties unchanged.
    const after = await findDatabaseById(db, memoriesId);
    const titleProp = after?.propertiesSchema.properties.find(
      (p) => p.id === MEMORY_PROPERTY.title,
    );
    expect(titleProp).toBeUndefined();
  });

  it('second call is a no-op after rename', async () => {
    const workspaceId = await seedWorkspace(db, 'reconcile-e');
    const [mem] = await db
      .insert(databases)
      .values({
        workspaceId,
        name: 'Twice',
        ownerId: `owner-${workspaceId}-e`,
        systemKey: 'memories',
        propertiesSchema: {
          properties: [
            { id: MEMORY_PROPERTY.title, name: 'Memory', type: 'text' },
            { id: MEMORY_PROPERTY.detail, name: 'Detail', type: 'text' },
          ],
        },
      })
      .returning({ id: databases.id });
    const memoriesId = mem.id;

    // First call: rename from "Memory" to "Title".
    await ensureMemoryDatabase(db, { id: workspaceId, ownerId: `owner-${workspaceId}-e` });

    const afterFirst = await findDatabaseById(db, memoriesId);
    expect(afterFirst?.propertiesSchema).toBeDefined();
    const beforeSecond = JSON.stringify(afterFirst.propertiesSchema);
    // Exactly one property named "Title".
    expect(afterFirst.propertiesSchema.properties.filter((p) => p.name === 'Title').length).toBe(1);

    // Second call: should not change anything.
    await ensureMemoryDatabase(db, { id: workspaceId, ownerId: `owner-${workspaceId}-e` });
    const afterSecond = await findDatabaseById(db, memoriesId);
    const afterSecondJson = JSON.stringify(afterSecond.propertiesSchema);

    // Full schema JSON must be identical — no write happened.
    expect(afterSecondJson).toBe(beforeSecond);
  });
});

describe('reconcileMemoryTitle with production shape (id=name)', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await getTestDb();
  });

  afterAll(async () => {
    await closeTestDb();
  });

  it('renames id="name" / name="Memory" to "Title", keeps id, leaves 8 others intact', async () => {
    const workspaceId = await seedWorkspace(db, 'prod-shape-a');
    const [mem] = await db
      .insert(databases)
      .values({
        workspaceId,
        name: 'Memories (prod shape)',
        ownerId: `owner-${workspaceId}-prod-a`,
        systemKey: 'memories',
        propertiesSchema: {
          properties: [
            { id: NAME_PROPERTY_ID, name: 'Memory', type: 'text' },
            { id: MEMORY_PROPERTY.detail, name: 'Detail', type: 'text' },
            { id: MEMORY_PROPERTY.kind, name: 'Kind', type: 'select', config: { options: [] } },
            {
              id: MEMORY_PROPERTY.tags,
              name: 'Tags',
              type: 'multi_select',
              config: { options: [] },
            },
            { id: MEMORY_PROPERTY.source, name: 'Source', type: 'text' },
            { id: MEMORY_PROPERTY.importance, name: 'Importance', type: 'number' },
            { id: MEMORY_PROPERTY.pinned, name: 'Pinned', type: 'checkbox' },
            {
              id: MEMORY_PROPERTY.lastUsed,
              name: 'Last used',
              type: 'date',
              config: { includeTime: true },
            },
            { id: MEMORY_PROPERTY.fingerprint, name: 'Fingerprint', type: 'text' },
          ],
        },
      })
      .returning({ id: databases.id });
    const memoriesId = mem.id;

    await ensureMemoryDatabase(db, { id: workspaceId, ownerId: `owner-${workspaceId}-prod-a` });

    const after = await findDatabaseById(db, memoriesId);
    // The first property keeps id "name" but is now named "Title".
    const titleProp = after?.propertiesSchema.properties[0];
    expect(titleProp?.id).toBe(NAME_PROPERTY_ID);
    expect(titleProp?.name).toBe('Title');
    expect(titleProp?.type).toBe('text');
    // Other 8 properties unchanged.
    expect(after?.propertiesSchema.properties.length).toBe(9);
    expect(
      after?.propertiesSchema.properties.find((p) => p.id === MEMORY_PROPERTY.detail)?.name,
    ).toBe('Detail');
    expect(
      after?.propertiesSchema.properties.find((p) => p.id === MEMORY_PROPERTY.fingerprint)?.name,
    ).toBe('Fingerprint');
  });

  it('leaves a custom name on id="name" untouched', async () => {
    const workspaceId = await seedWorkspace(db, 'prod-custom-name');
    const [mem] = await db
      .insert(databases)
      .values({
        workspaceId,
        name: 'Custom name',
        ownerId: `owner-${workspaceId}-prod-custom`,
        systemKey: 'memories',
        propertiesSchema: {
          properties: [
            { id: NAME_PROPERTY_ID, name: 'My notes', type: 'text' },
            { id: MEMORY_PROPERTY.detail, name: 'Detail', type: 'text' },
          ],
        },
      })
      .returning({ id: databases.id });
    const memoriesId = mem.id;

    await ensureMemoryDatabase(db, {
      id: workspaceId,
      ownerId: `owner-${workspaceId}-prod-custom`,
    });

    const after = await findDatabaseById(db, memoriesId);
    const firstProp = after?.propertiesSchema.properties[0];
    expect(firstProp?.id).toBe(NAME_PROPERTY_ID);
    expect(firstProp?.name).toBe('My notes');
    expect(firstProp?.type).toBe('text');
  });

  it('second call is a no-op after production rename', async () => {
    const workspaceId = await seedWorkspace(db, 'prod-shape-b');
    const [mem] = await db
      .insert(databases)
      .values({
        workspaceId,
        name: 'Prod twice',
        ownerId: `owner-${workspaceId}-prod-b`,
        systemKey: 'memories',
        propertiesSchema: {
          properties: [
            { id: NAME_PROPERTY_ID, name: 'Memory', type: 'text' },
            { id: MEMORY_PROPERTY.detail, name: 'Detail', type: 'text' },
          ],
        },
      })
      .returning({ id: databases.id });
    const memoriesId = mem.id;

    // First call: rename from "Memory" to "Title".
    await ensureMemoryDatabase(db, { id: workspaceId, ownerId: `owner-${workspaceId}-prod-b` });

    const afterFirst = await findDatabaseById(db, memoriesId);
    expect(afterFirst?.propertiesSchema).toBeDefined();
    const beforeSecond = JSON.stringify(afterFirst.propertiesSchema);
    // Exactly one property named "Title".
    expect(afterFirst.propertiesSchema.properties.filter((p) => p.name === 'Title').length).toBe(1);

    // Second call: should not change anything.
    await ensureMemoryDatabase(db, { id: workspaceId, ownerId: `owner-${workspaceId}-prod-b` });
    const afterSecond = await findDatabaseById(db, memoriesId);
    const afterSecondJson = JSON.stringify(afterSecond.propertiesSchema);

    // Full schema JSON must be identical — no write happened.
    expect(afterSecondJson).toBe(beforeSecond);
  });
});

describe('reconcileMemoryTitle non-memories system db', () => {
  let db: TestDatabase;
  let workspaceId: string;

  beforeAll(async () => {
    db = await getTestDb();
  });

  afterAll(async () => {
    await closeTestDb();
  });

  it('does not touch a non-memories system database', async () => {
    workspaceId = await seedWorkspace(db, 'non-mem-db');
    // Create a notes database with a property named "Memory" (unlikely but safe to test).
    const [notes] = await db
      .insert(databases)
      .values({
        workspaceId,
        name: 'Notes (fake)',
        ownerId: `owner-${workspaceId}-notes`,
        systemKey: 'notes',
        propertiesSchema: {
          properties: [
            { id: NAME_PROPERTY_ID, name: 'Memory', type: 'text' },
            { id: 'note_color', name: 'Color', type: 'select', config: { options: [] } },
          ],
        },
      })
      .returning({ id: databases.id });

    // Calling ensureMemoryDatabase on the workspace must not modify this notes row.
    await ensureMemoryDatabase(db, { id: workspaceId, ownerId: `owner-${workspaceId}-notes` });

    const after = await findDatabaseById(db, notes.id);
    const nameProp = after?.propertiesSchema.properties[0];
    // Must remain untouched because it's NOT the memories system database.
    expect(nameProp?.name).toBe('Memory');
  });
});

/**
 * pgdb test that the default Memories view hides only Fingerprint,
 * confirming Detail is visible (hiddenProperties === ['memory_fingerprint']).
 */
describe('default Memories view hiddenProperties', () => {
  let db: TestDatabase;
  let workspaceId: string;
  let memoriesId: string;

  beforeAll(async () => {
    db = await getTestDb();
    workspaceId = await seedWorkspace(db, 'view-hiddenprops');
  });

  afterAll(async () => {
    await closeTestDb();
  });

  it('hides only Fingerprint, not Detail', async () => {
    // Call ensureMemoryDatabase on a fresh workspace — it creates the
    // database and its default view via addMemoriesView (system.ts:587).
    const dbRecord = await ensureMemoryDatabase(db, {
      id: workspaceId,
      ownerId: `owner-${workspaceId}`,
    });
    memoriesId = dbRecord.id;

    // Load views from the database_views table.
    const views = await db
      .select({
        id: databaseViews.id,
        name: databaseViews.name,
        type: databaseViews.type,
        isDefault: databaseViews.isDefault,
        hiddenProperties: databaseViews.hiddenProperties,
      })
      .from(databaseViews)
      .where(eq(databaseViews.databaseId, memoriesId));

    // Find the default view.
    const defaultView = views.find((v) => v.isDefault);
    expect(defaultView).toBeDefined();
    expect(defaultView?.name).toBe('Memories');
    expect(defaultView?.type).toBe('table');

    // hiddenProperties should be exactly ['memory_fingerprint'].
    // Detail is NOT in the list, so it is visible.
    expect(defaultView?.hiddenProperties).toEqual(['memory_fingerprint']);
  });
});
