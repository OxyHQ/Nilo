/**
 * System databases: databases Nilo keeps in a personal workspace for an app
 * built on it (`databases.system_key`). Noted's notes are the rows of `notes`,
 * filed in the rows of `note_folders`, and `routes/notes.ts` reads and writes
 * them by the fixed property ids below. `calendar` is the workspace's own
 * calendar (`routes/calendar.ts`, `docs/calendar.md`), made on first use.
 *
 * They are ordinary databases to everyone else: the owner opens, filters and
 * views them in Nilo like any other, and may add properties and views of
 * their own. What they cannot do is delete one, or remove or reshape a
 * property the app reads (`systemPropertyChangeError`), because the app would
 * lose the field without being told.
 */
import { NOTE_COLORS, type NoteColor } from '@oxy.so/nilo-contracts';
import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import type { PgHandle } from '../../db/client.js';
import {
  type DatabaseProperty,
  type DatabaseSchema,
  databases,
  type SelectColor,
  type SystemDatabaseKey,
} from '../../db/schema/databases.js';
import { pages, transactionTime } from '../../db/schema/pages.js';
import {
  type DatabaseRecord,
  demoteOtherDefaultViews,
  findDatabaseById,
  insertDatabase,
  insertDatabaseView,
} from '../../repositories/databases.js';
import { createDefaultViewForDatabase } from './create.js';
import { NAME_PROPERTY_ID } from './schema-defaults.js';

/** How a note colour shows in Nilo, whose palette is smaller. */
const NOTE_COLOR_IN_NILO: Record<NoteColor, SelectColor> = {
  default: 'default',
  teal: 'green',
  blue: 'blue',
  green: 'green',
  yellow: 'yellow',
  red: 'red',
  purple: 'purple',
  pink: 'pink',
  sky: 'blue',
  orange: 'orange',
  mint: 'green',
  pumpkin: 'orange',
  brown: 'brown',
};

export function noteColorInNilo(color: NoteColor | null): SelectColor {
  return color ? NOTE_COLOR_IN_NILO[color] : 'default';
}

/** The property ids of `notes`. `name` is the shared Name property, mirrored to the title. */
export const NOTE_PROPERTY = {
  name: NAME_PROPERTY_ID,
  color: 'note_color',
  labels: 'note_labels',
  folder: 'note_folder',
  pinned: 'note_pinned',
  archived: 'note_archived',
  kind: 'note_kind',
  attachments: 'note_attachments',
} as const;

/** The property ids of `note_folders`: a folder's subfolders and its parent are one two-way relation. */
export const FOLDER_PROPERTY = {
  name: NAME_PROPERTY_ID,
  parent: 'folder_parent',
  subfolders: 'folder_subfolders',
} as const;

/**
 * The property ids of `calendar`, the personal workspace's own calendar
 * (`docs/calendar.md`): an event is a row, its time the When date property.
 */
export const CALENDAR_PROPERTY = {
  name: NAME_PROPERTY_ID,
  when: 'event_when',
  location: 'event_location',
  url: 'event_url',
  description: 'event_description',
  attendees: 'event_attendees',
  color: 'event_color',
  recurrence: 'event_repeat',
  uid: 'event_uid',
  /**
   * A series' exceptions (`formatExceptions`): a subscribed calendar's only,
   * which reads them from its feed's EXDATEs and changed occurrences.
   */
  exceptions: 'event_exceptions',
  /** The zone a subscribed series repeats in (its feed's TZID): a subscribed calendar's only. */
  timeZone: 'event_time_zone',
} as const;

/**
 * The property ids of `memories`, an account's long-term memory for AI agents
 * (`docs/memories.md`): a memory is a row, its one-sentence fact the title and
 * its detail a text property, so the owner reads, edits and deletes it like
 * any other row. The title property uses its own id (not the shared Name
 * property) so the column and the system-db schema are self-contained.
 */
export const MEMORY_PROPERTY = {
  /** Title stored here; "name" is accepted as a deprecated alias during the rollout window. */
  title: 'memory_title',
  detail: 'memory_detail',
  kind: 'memory_kind',
  tags: 'memory_tags',
  source: 'memory_source',
  importance: 'memory_importance',
  pinned: 'memory_pinned',
  lastUsed: 'memory_last_used',
  /** Hash of the normalised title: the same fact is stored once. */
  fingerprint: 'memory_fingerprint',
  /**
   * Deprecated alias for `title`. Accepted on input, read on output for one release,
   * then removed. Migrated by `migrate-memories-title.ts`.
   */
  titleDeprecated: 'name',
} as const;

/** What a memory is about; the owner may add kinds of their own. */
export const MEMORY_KINDS: { id: string; name: string; color: SelectColor }[] = [
  { id: 'preference', name: 'Preference', color: 'purple' },
  { id: 'fact', name: 'Fact', color: 'blue' },
  { id: 'episode', name: 'Episode', color: 'orange' },
  { id: 'procedure', name: 'Procedure', color: 'green' },
  { id: 'project', name: 'Project', color: 'yellow' },
  { id: 'decision', name: 'Decision', color: 'red' },
];

export function memorySchema(): DatabaseSchema {
  return {
    properties: [
      { id: MEMORY_PROPERTY.title, name: 'Title', type: 'text' },
      { id: MEMORY_PROPERTY.detail, name: 'Detail', type: 'text' },
      {
        id: MEMORY_PROPERTY.kind,
        name: 'Kind',
        type: 'select',
        config: { options: MEMORY_KINDS.map((o) => ({ ...o })) },
      },
      { id: MEMORY_PROPERTY.tags, name: 'Tags', type: 'multi_select', config: { options: [] } },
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
  };
}

/** The colours a new calendar's events can take, in Nilo's palette. */
const CALENDAR_COLOR_OPTIONS: { id: string; name: string; color: SelectColor }[] = [
  { id: 'blue', name: 'Blue', color: 'blue' },
  { id: 'green', name: 'Green', color: 'green' },
  { id: 'yellow', name: 'Yellow', color: 'yellow' },
  { id: 'orange', name: 'Orange', color: 'orange' },
  { id: 'red', name: 'Red', color: 'red' },
  { id: 'pink', name: 'Pink', color: 'pink' },
  { id: 'purple', name: 'Purple', color: 'purple' },
  { id: 'brown', name: 'Brown', color: 'brown' },
  { id: 'gray', name: 'Gray', color: 'gray' },
];

function calendarSchema(): DatabaseSchema {
  return {
    properties: [
      { id: CALENDAR_PROPERTY.name, name: 'Name', type: 'text' },
      { id: CALENDAR_PROPERTY.when, name: 'When', type: 'date', config: { includeTime: true } },
      { id: CALENDAR_PROPERTY.location, name: 'Location', type: 'text' },
      { id: CALENDAR_PROPERTY.url, name: 'Meeting link', type: 'url' },
      { id: CALENDAR_PROPERTY.description, name: 'Description', type: 'text' },
      { id: CALENDAR_PROPERTY.attendees, name: 'Attendees', type: 'person' },
      {
        id: CALENDAR_PROPERTY.color,
        name: 'Color',
        type: 'select',
        config: { options: CALENDAR_COLOR_OPTIONS.map((o) => ({ ...o })) },
      },
      { id: CALENDAR_PROPERTY.recurrence, name: 'Repeat', type: 'text' },
      { id: CALENDAR_PROPERTY.uid, name: 'iCal UID', type: 'text' },
    ],
  };
}

function folderSchema(foldersId: string): DatabaseSchema {
  return {
    properties: [
      { id: FOLDER_PROPERTY.name, name: 'Name', type: 'text' },
      {
        id: FOLDER_PROPERTY.parent,
        name: 'Parent folder',
        type: 'relation',
        config: {
          targetDatabaseId: foldersId,
          twoWay: true,
          syncedPropertyId: FOLDER_PROPERTY.subfolders,
        },
      },
      {
        id: FOLDER_PROPERTY.subfolders,
        name: 'Subfolders',
        type: 'relation',
        config: {
          targetDatabaseId: foldersId,
          twoWay: true,
          syncedPropertyId: FOLDER_PROPERTY.parent,
        },
      },
    ],
  };
}

function noteSchema(foldersId: string): DatabaseSchema {
  const capitalized = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  return {
    properties: [
      { id: NOTE_PROPERTY.name, name: 'Name', type: 'text' },
      {
        id: NOTE_PROPERTY.color,
        name: 'Color',
        type: 'select',
        config: {
          options: NOTE_COLORS.map((color) => ({
            id: color,
            name: capitalized(color),
            color: noteColorInNilo(color),
          })),
        },
      },
      { id: NOTE_PROPERTY.labels, name: 'Labels', type: 'multi_select', config: { options: [] } },
      {
        id: NOTE_PROPERTY.folder,
        name: 'Folder',
        type: 'relation',
        config: { targetDatabaseId: foldersId },
      },
      { id: NOTE_PROPERTY.pinned, name: 'Pinned', type: 'checkbox' },
      { id: NOTE_PROPERTY.archived, name: 'Archived', type: 'checkbox' },
      {
        id: NOTE_PROPERTY.kind,
        name: 'Kind',
        type: 'select',
        config: {
          options: [
            { id: 'note', name: 'Note', color: 'default' },
            { id: 'voice', name: 'Voice', color: 'purple' },
          ],
        },
      },
      { id: NOTE_PROPERTY.attachments, name: 'Attachments', type: 'files' },
    ],
  };
}

/**
 * The properties of a system database that are the app's, by id, and whether
 * the owner may still edit their options (a label is the user's to rename,
 * colour or add; the colours and kinds are fixed).
 */
const SYSTEM_PROPERTIES: Record<SystemDatabaseKey, Record<string, { optionsEditable: boolean }>> = {
  notes: {
    [NOTE_PROPERTY.name]: { optionsEditable: false },
    [NOTE_PROPERTY.color]: { optionsEditable: false },
    [NOTE_PROPERTY.labels]: { optionsEditable: true },
    [NOTE_PROPERTY.folder]: { optionsEditable: false },
    [NOTE_PROPERTY.pinned]: { optionsEditable: false },
    [NOTE_PROPERTY.archived]: { optionsEditable: false },
    [NOTE_PROPERTY.kind]: { optionsEditable: false },
    [NOTE_PROPERTY.attachments]: { optionsEditable: false },
  },
  note_folders: {
    [FOLDER_PROPERTY.name]: { optionsEditable: false },
    [FOLDER_PROPERTY.parent]: { optionsEditable: false },
    [FOLDER_PROPERTY.subfolders]: { optionsEditable: false },
  },
  calendar: {
    [CALENDAR_PROPERTY.name]: { optionsEditable: false },
    [CALENDAR_PROPERTY.when]: { optionsEditable: false },
    [CALENDAR_PROPERTY.location]: { optionsEditable: false },
    [CALENDAR_PROPERTY.url]: { optionsEditable: false },
    [CALENDAR_PROPERTY.description]: { optionsEditable: false },
    [CALENDAR_PROPERTY.attendees]: { optionsEditable: false },
    [CALENDAR_PROPERTY.color]: { optionsEditable: true },
    [CALENDAR_PROPERTY.recurrence]: { optionsEditable: false },
    [CALENDAR_PROPERTY.uid]: { optionsEditable: false },
  },
  memories: {
    [MEMORY_PROPERTY.title]: { optionsEditable: false },
    [MEMORY_PROPERTY.detail]: { optionsEditable: false },
    [MEMORY_PROPERTY.kind]: { optionsEditable: true },
    [MEMORY_PROPERTY.tags]: { optionsEditable: true },
    [MEMORY_PROPERTY.source]: { optionsEditable: false },
    [MEMORY_PROPERTY.importance]: { optionsEditable: false },
    [MEMORY_PROPERTY.pinned]: { optionsEditable: false },
    [MEMORY_PROPERTY.lastUsed]: { optionsEditable: false },
    [MEMORY_PROPERTY.fingerprint]: { optionsEditable: false },
  },
};

/**
 * Why a change to a system database's property is refused, or null when it is
 * allowed. Renaming is always allowed: the app reads ids, not names.
 */
export function systemPropertyChangeError(
  database: { systemKey: SystemDatabaseKey | null },
  current: DatabaseProperty,
  next: DatabaseProperty | null,
): string | null {
  if (!database.systemKey) return null;
  const rule = SYSTEM_PROPERTIES[database.systemKey][current.id];
  if (!rule) return null;
  if (!next) return `${current.name} is used by the app and cannot be removed`;
  if (next.type !== current.type) return `${current.name} is used by the app; its type is fixed`;
  if (rule.optionsEditable) {
    const { options: _options, ...restNext } = next.config ?? {};
    const { options: _current, ...restCurrent } = current.config ?? {};
    if (JSON.stringify(restNext) !== JSON.stringify(restCurrent)) {
      return `${current.name} is used by the app; only its options can change`;
    }
    return null;
  }
  if (JSON.stringify(next.config ?? {}) !== JSON.stringify(current.config ?? {})) {
    return `${current.name} is used by the app; its settings are fixed`;
  }
  return null;
}

/**
 * A label's own note colour survives an edit of the property from Nilo, whose
 * app does not send it, while the option's Nilo colour is unchanged.
 */
export function keepNoteColors(current: DatabaseProperty, next: DatabaseProperty): void {
  const before = new Map((current.config?.options ?? []).map((o) => [o.id, o]));
  for (const option of next.config?.options ?? []) {
    const was = before.get(option.id);
    if (option.noteColor === undefined && was?.noteColor && was.color === option.color) {
      option.noteColor = was.noteColor;
    }
  }
}

/** Why a system database cannot be deleted or archived, or null for any other database. */
export function systemDatabaseDeleteError(database: {
  systemKey: SystemDatabaseKey | null;
}): string | null {
  return database.systemKey
    ? 'This database belongs to an app and cannot be deleted; reset the workspace instead'
    : null;
}

export async function findSystemDatabase(
  db: PgHandle,
  workspaceId: string,
  key: SystemDatabaseKey,
): Promise<DatabaseRecord | null> {
  const [row] = await db
    .select({ id: databases.id })
    .from(databases)
    .where(and(eq(databases.workspaceId, workspaceId), eq(databases.systemKey, key)))
    .limit(1);
  return row ? findDatabaseById(db, row.id) : null;
}

interface SystemDatabaseBuild {
  name: string;
  icon: string;
  schema: DatabaseSchema;
  /** Views beyond the default table. */
  views?: (tx: PgHandle, databaseId: string) => Promise<void>;
}

/**
 * The system database `key` of a workspace, created with its views when
 * missing. A concurrent creator settles on `databases_workspace_system_key`:
 * the losing insert waits for the winner, inserts nothing, and the read that
 * follows (a new statement, so a new snapshot) sees the winner's row.
 */
async function ensureSystemDatabase(
  db: PgHandle,
  workspace: { id: string; ownerId: string },
  key: SystemDatabaseKey,
  build: (id: string) => SystemDatabaseBuild,
  reconcile?: (tx: PgHandle, record: DatabaseRecord) => Promise<void>,
): Promise<DatabaseRecord> {
  const existing = await findSystemDatabase(db, workspace.id, key);
  if (existing) {
    if (reconcile) await reconcile(db, existing);
    return existing;
  }
  return db.transaction(async (tx) => {
    const [created] = await tx
      .insert(databases)
      .values({
        workspaceId: workspace.id,
        ownerId: workspace.ownerId,
        // Private to the owner: a personal workspace has no one else, and a
        // note stays the owner's even if that ever changes.
        teamspaceId: null,
        systemKey: key,
      })
      .onConflictDoNothing({
        target: [databases.workspaceId, databases.systemKey],
        where: isNotNull(databases.systemKey),
      })
      .returning({ id: databases.id });
    if (!created) {
      const winner = await findSystemDatabase(tx, workspace.id, key);
      if (!winner) throw new Error(`system database ${key} of ${workspace.id} missing`);
      return winner;
    }
    // The schema names the database's own id (a self relation), so it is
    // written once the id exists.
    const { name, icon, schema, views } = build(created.id);
    await tx
      .update(databases)
      .set({ name, icon, propertiesSchema: schema })
      .where(eq(databases.id, created.id));
    await createDefaultViewForDatabase(tx, created.id);
    await views?.(tx, created.id);
    const record = await findDatabaseById(tx, created.id);
    if (!record) throw new Error(`system database ${key} vanished while being created`);
    return record;
  });
}

/**
 * The notes and folders databases of a personal workspace, made when missing.
 * Folders first: the notes' Folder property points at them.
 */
export async function ensureNoteDatabases(
  db: PgHandle,
  workspace: { id: string; ownerId: string },
): Promise<{ notes: DatabaseRecord; folders: DatabaseRecord }> {
  const folders = await ensureSystemDatabase(db, workspace, 'note_folders', (id) => ({
    name: 'Folders',
    icon: '📁',
    schema: folderSchema(id),
  }));
  const notes = await ensureSystemDatabase(db, workspace, 'notes', () => ({
    name: 'Notes',
    icon: '🗒️',
    schema: noteSchema(folders.id),
    views: addNotesGalleryView,
  }));
  return { notes, folders };
}

/**
 * The personal workspace's own calendar, made on first use. Private to the
 * owner, like the notes; it opens on its Calendar view, with the table of
 * every event beside it.
 */
export async function ensureCalendarDatabase(
  db: PgHandle,
  workspace: { id: string; ownerId: string },
): Promise<DatabaseRecord> {
  return ensureSystemDatabase(db, workspace, 'calendar', () => ({
    name: 'Calendar',
    icon: '📅',
    schema: calendarSchema(),
    views: addCalendarView,
  }));
}

/**
 * Rename the memory title property to 'Title' on existing databases that
 * still use the original name 'Memory'. Idempotent: if the property is
 * already 'Title' or has been custom-renamed by the owner, no write happens.
 *
 * In production the title property may have id 'memory_title' (new databases)
 * or 'name' (NAME_PROPERTY_ID, mirrored from the shared Name property). Both
 * are handled.
 */
async function reconcileMemoryTitle(tx: PgHandle, record: DatabaseRecord): Promise<void> {
  const prop = record.propertiesSchema.properties.find(
    (p) => p.id === MEMORY_PROPERTY.title || p.id === NAME_PROPERTY_ID,
  );
  if (prop && prop.name === 'Memory') {
    prop.name = 'Title';
    // Use a parameterised jsonb predicate so Postgres can determine the
    // parameter type via the ::jsonb cast.
    await tx
      .update(databases)
      .set({ propertiesSchema: record.propertiesSchema })
      .where(
        and(
          eq(databases.id, record.id),
          sql`${databases.propertiesSchema}->'properties' @> ${JSON.stringify([
            {
              id: prop.id,
              name: 'Memory',
            },
          ])}::jsonb`,
        ),
      );
    // Refresh the local schema copy so the returned record is consistent.
    const fresh = await findDatabaseById(tx, record.id);
    if (fresh) {
      record.propertiesSchema.properties = fresh.propertiesSchema.properties;
    }
  }
}

/**
 * Append any MEMORY_KINDS options that are missing from a stored Kind select
 * property.  Owners may have added their own kinds (or renamed existing ones);
 * those are preserved in place and only the missing canonical kinds are
 * appended at the end.  Idempotent: nothing changes if all kinds are present.
 *
 * Uses true compare-and-swap on the full propertiesSchema: if 0 rows update
 * (a concurrent owner edit or reconcile won), we do nothing and the next
 * ensureMemoryDatabase call retries.
 */
async function reconcileMemoryKinds(tx: PgHandle, record: DatabaseRecord): Promise<void> {
  const kindProp = record.propertiesSchema.properties.find((p) => p.id === MEMORY_PROPERTY.kind);
  if (!kindProp || kindProp.type !== 'select') return;
  const storedOptions = kindProp.config?.options ?? [];
  const existingIds = new Set(storedOptions.map((o) => o.id));
  const missing = MEMORY_KINDS.filter((o) => !existingIds.has(o.id));
  if (missing.length === 0) return;

  // Compute next schema: append missing kinds, keep everything else intact.
  const next = JSON.parse(JSON.stringify(record.propertiesSchema)) as DatabaseSchema;
  const nextKindProp = next.properties.find((p) => p.id === MEMORY_PROPERTY.kind)!;
  nextKindProp.config = { ...nextKindProp.config, options: [...storedOptions, ...missing] };

  // True compare-and-swap on the full propertiesSchema.  jsonb equality
  // matches on key order and array order, so this detects any change.
  // The `.returning()` array is empty when 0 rows match — that is the CAS miss:
  // a concurrent owner edit or reconcile won. We do nothing; the next
  // ensureMemoryDatabase call retries with the fresh schema.
  const [cas] = await tx
    .update(databases)
    .set({ propertiesSchema: next })
    .where(
      and(
        eq(databases.id, record.id),
        sql`${databases.propertiesSchema} = ${JSON.stringify(record.propertiesSchema)}::jsonb`,
      ),
    )
    .returning();

  if (!cas) return;

  // Refresh the local schema copy so the returned record is consistent.
  const fresh = await findDatabaseById(tx, record.id);
  if (fresh) {
    record.propertiesSchema.properties = fresh.propertiesSchema.properties;
  }
}

/**
 * The personal workspace's memory database, made on first use. Private to the
 * owner; it opens on a table, and agents reach it only through the memory
 * tools (`capabilities/memories.ts`).
 */
/**
 * Run both title and kind reconciles so the returned record always has the
 * complete schema.  Uses true compare-and-swap: after reading the current
 * schema, any update is gated on `properties_schema = <that exact jsonb>`,
 * so a concurrent owner edit or another reconcile simply loses and the
 * next ensureMemoryDatabase call retries.
 */
async function reconcileMemoryDatabases(tx: PgHandle, record: DatabaseRecord): Promise<void> {
  // Title rename first (reads the schema from the record we already hold).
  await reconcileMemoryTitle(tx, record);

  // Read a fresh snapshot to use as the CAS baseline for the kinds step.
  const fresh = await findDatabaseById(tx, record.id);
  if (!fresh) throw new Error(`memories database ${record.id} vanished`);
  record.propertiesSchema.properties = fresh.propertiesSchema.properties;

  // Kinds reconciliation.
  await reconcileMemoryKinds(tx, record);

  // Refresh once at the end so the returned record is consistent.
  const updated = await findDatabaseById(tx, record.id);
  if (updated) {
    record.propertiesSchema.properties = updated.propertiesSchema.properties;
  }
}

export async function ensureMemoryDatabase(
  db: PgHandle,
  workspace: { id: string; ownerId: string },
): Promise<DatabaseRecord> {
  return ensureSystemDatabase(
    db,
    workspace,
    'memories',
    () => ({ name: 'Memories', icon: '🧠', schema: memorySchema(), views: addMemoriesView }),
    reconcileMemoryDatabases,
  );
}

/**
 * The database a calendar subscription keeps (`lib/calendar/subscriptions.ts`):
 * what an iCalendar feed holds, at the system calendar's property ids, plus
 * the series' exceptions. Private to the subscriber and read-only to everyone
 * (`databases.read_only`): only the subscription's refreshes write it.
 */
export async function createSubscribedCalendarDatabase(
  db: PgHandle,
  input: { workspaceId: string; ownerId: string; name: string },
): Promise<DatabaseRecord> {
  const database = await insertDatabase(db, {
    workspaceId: input.workspaceId,
    name: input.name,
    icon: '🗓️',
    cover: null,
    ownerId: input.ownerId,
    propertiesSchema: {
      properties: [
        { id: CALENDAR_PROPERTY.name, name: 'Name', type: 'text' },
        { id: CALENDAR_PROPERTY.when, name: 'When', type: 'date', config: { includeTime: true } },
        { id: CALENDAR_PROPERTY.location, name: 'Location', type: 'text' },
        { id: CALENDAR_PROPERTY.url, name: 'Link', type: 'url' },
        { id: CALENDAR_PROPERTY.description, name: 'Description', type: 'text' },
        { id: CALENDAR_PROPERTY.recurrence, name: 'Repeat', type: 'text' },
        { id: CALENDAR_PROPERTY.exceptions, name: 'Exceptions', type: 'text' },
        { id: CALENDAR_PROPERTY.timeZone, name: 'Time zone', type: 'text' },
        { id: CALENDAR_PROPERTY.uid, name: 'iCal UID', type: 'text' },
      ],
    },
    isInline: false,
    parentPageId: null,
    teamspaceId: null,
    archived: false,
    readOnly: true,
  });
  await createDefaultViewForDatabase(db, database.id);
  await addCalendarView(db, database.id, [
    CALENDAR_PROPERTY.exceptions,
    CALENDAR_PROPERTY.timeZone,
  ]);
  return database;
}

async function addCalendarView(
  db: PgHandle,
  calendarId: string,
  alsoHidden: readonly string[] = [],
): Promise<void> {
  const view = await insertDatabaseView(db, {
    databaseId: calendarId,
    name: 'Calendar',
    type: 'calendar',
    isDefault: true,
    filters: { kind: 'group', combinator: 'and', filters: [] },
    sorts: [],
    groupBy: null,
    hiddenProperties: [CALENDAR_PROPERTY.uid, CALENDAR_PROPERTY.recurrence, ...alsoHidden],
    frozenProperties: [],
    pageSize: 50,
    config: { datePropertyId: CALENDAR_PROPERTY.when },
    order: -1,
  });
  await demoteOtherDefaultViews(db, calendarId, view.id);
}

/**
 * What the person opens the memories on: pinned first, then the most important, with the
 * dedupe fingerprint out of sight. The plain table stays beside it as "All".
 */
async function addMemoriesView(db: PgHandle, memoriesId: string): Promise<void> {
  const view = await insertDatabaseView(db, {
    databaseId: memoriesId,
    name: 'Memories',
    type: 'table',
    isDefault: true,
    filters: { kind: 'group', combinator: 'and', filters: [] },
    sorts: [
      { propertyId: MEMORY_PROPERTY.pinned, direction: 'desc' },
      { propertyId: MEMORY_PROPERTY.importance, direction: 'desc' },
    ],
    groupBy: null,
    hiddenProperties: [MEMORY_PROPERTY.fingerprint],
    frozenProperties: [],
    pageSize: 50,
    config: {},
    order: -1,
  });
  await demoteOtherDefaultViews(db, memoriesId, view.id);
}

/** A gallery of the notes not archived, pinned first: how Noted shows them. */
async function addNotesGalleryView(db: PgHandle, notesId: string): Promise<void> {
  await insertDatabaseView(db, {
    databaseId: notesId,
    name: 'Gallery',
    type: 'gallery',
    isDefault: false,
    filters: {
      kind: 'group',
      combinator: 'and',
      filters: [
        { kind: 'condition', propertyId: NOTE_PROPERTY.archived, operator: 'is', value: false },
      ],
    },
    sorts: [{ propertyId: NOTE_PROPERTY.pinned, direction: 'desc' }],
    groupBy: null,
    hiddenProperties: [],
    frozenProperties: [],
    pageSize: 50,
    config: { coverSource: 'pageCover' },
    order: 1,
  });
}

/**
 * Whether `databaseId` is a system database: an app syncs its rows, so a
 * change it cannot see in the row's own fields (a body edited in the editor)
 * still has to reach it as a change of the database.
 */
export async function isSystemDatabase(db: PgHandle, databaseId: string | null): Promise<boolean> {
  if (!databaseId) return false;
  const [row] = await db
    .select({ id: databases.id })
    .from(databases)
    .where(and(eq(databases.id, databaseId), isNotNull(databases.systemKey)))
    .limit(1);
  return row !== undefined;
}

/**
 * Move a system database row's `updatedAt` for a change kept outside the row
 * (its owner's reminder), so the app's next sync picks the row up. Rows of
 * other databases are left alone: for them `updatedAt` is when the content
 * was last edited, and a reminder is not an edit.
 */
export async function touchSystemRow(db: PgHandle, pageId: string): Promise<void> {
  await db
    .update(pages)
    .set({ updatedAt: transactionTime })
    .where(
      and(
        eq(pages.id, pageId),
        inArray(
          pages.databaseId,
          db.select({ id: databases.id }).from(databases).where(isNotNull(databases.systemKey)),
        ),
      ),
    );
}
