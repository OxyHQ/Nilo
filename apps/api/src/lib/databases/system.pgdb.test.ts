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
import { findDatabaseById } from '../../repositories/databases.js';
import { ensureMemoryDatabase, MEMORY_PROPERTY } from './system.js';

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
    expect(
      after?.propertiesSchema.properties.find((p) => p.id === MEMORY_PROPERTY.kind)?.config,
    ).toEqual({ options: [] });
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

    await ensureMemoryDatabase(db, { id: workspaceId, ownerId: `owner-${workspaceId}-e` });
    const beforeUpdateAt = (
      await db
        .select({ updatedAt: databases.updatedAt })
        .from(databases)
        .where(eq(databases.id, memoriesId))
    )[0]?.updatedAt;
    await new Promise((r) => setTimeout(r, 10));
    await ensureMemoryDatabase(db, { id: workspaceId, ownerId: `owner-${workspaceId}-e` });
    const afterUpdateAt = (
      await db
        .select({ updatedAt: databases.updatedAt })
        .from(databases)
        .where(eq(databases.id, memoriesId))
    )[0]?.updatedAt;
    expect(afterUpdateAt).toEqual(beforeUpdateAt);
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
