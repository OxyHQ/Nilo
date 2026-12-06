/**
 * Shared helpers for the memories title migration script.
 * Extracted to keep the main script under ~20KB for T3 Code's PR viewer.
 */
import { createHash } from 'node:crypto';
import type postgres from 'postgres';
import { MEMORY_PROPERTY } from '../lib/databases/system.js';

// ── Constants ──────────────────────────────────────────────────────────

const BACKUP_TABLE = 'memories_backup_20261205';

// ── CLI helpers ────────────────────────────────────────────────────────

export function hasFlag(name: string): boolean {
  return process.argv.includes(name);
}

/**
 * Unwrap a top-level JSONB-string scalar from Postgres.js.
 *
 * Postgres.js returns JSONB columns as raw JSON strings in some paths.
 * This parses up to 2 times while the result is a string, then requires a
 * plain object (not array, not primitive).  If the final value is not a
 * plain object, returns null.  This function MUST NOT recurse into nested
 * string leaves — that is handled by the caller.
 */
export function unwrapJsonbString(v: unknown): Record<string, unknown> | null {
  if (v == null) return null;
  let s: unknown = v;
  // Unwrap up to 2 string layers (Postgres.js sometimes double-encodes).
  for (let i = 0; i < 2; i++) {
    if (typeof s === 'string') {
      try {
        const parsed = JSON.parse(s);
        if (typeof parsed === 'string') {
          s = parsed; // still a string, continue unwrapping
          continue;
        }
        s = parsed;
        break;
      } catch {
        break;
      }
    } else {
      break;
    }
  }
  if (typeof s === 'object' && s !== null && !Array.isArray(s)) {
    return s as Record<string, unknown>;
  }
  return null;
}

/**
 * Parse a pages.properties value (JSONB) as a plain object.
 *
 * Postgres.js may return the JSONB column as a raw string in some paths,
 * or as a nested object where individual values are themselves JSON strings.
 * This function:
 *  1. Unwraps a top-level string (up to 2 JSON.parse levels)
 *  2. Recursively parses nested string values (the app's wrapper format)
 *
 * The caller must deep-copy the returned object before mutating.
 */
export function parseProps(v: unknown): Record<string, unknown> {
  const unwrapped = unwrapJsonbString(v);
  if (unwrapped === null) return {};
  const result: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(unwrapped)) {
    if (typeof val === 'string') {
      try {
        const parsed = JSON.parse(val);
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          // Recursively parse nested JSON-string objects (the app's wrapper).
          result[k] = parseNested(parsed as Record<string, unknown>);
        } else {
          result[k] = parsed;
        }
      } catch {
        result[k] = val;
      }
    } else if (typeof val === 'object' && val !== null && !Array.isArray(val)) {
      result[k] = parseNested(val as Record<string, unknown>);
    } else {
      result[k] = val;
    }
  }
  return result;
}

function parseNested(obj: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(obj)) {
    if (typeof val === 'string') {
      try {
        const parsed = JSON.parse(val);
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          result[k] = parseNested(parsed);
        } else {
          result[k] = parsed;
        }
      } catch {
        result[k] = val;
      }
    } else if (typeof val === 'object' && val !== null && !Array.isArray(val)) {
      result[k] = parseNested(val as Record<string, unknown>);
    } else if (Array.isArray(val)) {
      result[k] = val;
    } else {
      result[k] = val;
    }
  }
  return result;
}

export function log(msg: string, data?: unknown): void {
  const line = typeof data !== 'undefined' ? `${msg} | ${JSON.stringify(data)}` : msg;
  process.stdout.write(`${line}\n`);
}

// ── Title folding & similarity ─────────────────────────────────────────

export function fold(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function similarity(a: string, b: string): number {
  const sa = new Set(fold(a).split(/\s+/));
  const sb = new Set(fold(b).split(/\s+/));
  if (sa.size === 0 && sb.size === 0) return 1;
  if (sa.size === 0 || sb.size === 0) return 0;
  let intersection = 0;
  for (const t of sa) if (sb.has(t)) intersection++;
  return intersection / (sa.size + sb.size - intersection);
}

export function shortTitle(long: string): string {
  if (long.length <= 120) {
    const words = long.split(/\s+/);
    if (words.length <= 15) return long;
    return words.slice(0, 15).join(' ');
  }
  const parts = long.split(/[.:\n;—]/);
  let title = parts[0]?.trim() ?? '';
  if (!title && parts.length > 1) title = parts[1]?.trim() ?? '';
  if (title.length > 120) title = title.slice(0, 120).replace(/\S+$/, '').trim();
  const words = title.split(/\s+/);
  if (words.length > 15) title = words.slice(0, 15).join(' ');
  return title || long.slice(0, 120);
}

export function fingerprintOf(title: string): string {
  return createHash('sha256').update(fold(title)).digest('hex').slice(0, 32);
}

// ── Property extraction (mirrors lib/memories.ts toMemory) ─────────────

export function extractTitle(properties: Record<string, unknown>): string {
  const val = properties[MEMORY_PROPERTY.title] as { text?: unknown } | undefined;
  if (val && typeof val === 'object' && typeof val.text === 'string') return val.text;
  const oldVal = properties[MEMORY_PROPERTY.titleDeprecated] as { text?: unknown } | undefined;
  if (oldVal && typeof oldVal === 'object' && typeof oldVal.text === 'string') return oldVal.text;
  return '';
}

export function extractDetail(properties: Record<string, unknown>): string {
  const val = properties[MEMORY_PROPERTY.detail] as { text?: unknown } | undefined;
  return typeof val?.text === 'string' ? val.text : '';
}

export function extractKind(properties: Record<string, unknown>): string {
  const val = properties[MEMORY_PROPERTY.kind] as { optionId?: unknown } | undefined;
  return typeof val?.optionId === 'string' ? val.optionId : '';
}

export function extractTags(properties: Record<string, unknown>): string[] {
  const raw = properties[MEMORY_PROPERTY.tags] as { optionIds?: unknown } | undefined | null;
  const val = raw && typeof raw === 'object' ? (raw as { optionIds?: unknown }) : undefined;
  const isArr = Array.isArray(val?.optionIds);
  return isArr ? (val.optionIds as string[]).filter((t): t is string => typeof t === 'string') : [];
}

export function extractImportance(properties: Record<string, unknown>): number {
  const val = properties[MEMORY_PROPERTY.importance] as { number?: unknown } | undefined;
  return typeof val?.number === 'number' ? val.number : 3;
}

export function extractPinned(properties: Record<string, unknown>): boolean {
  const val = properties[MEMORY_PROPERTY.pinned] as { checked?: unknown } | undefined;
  return val && typeof val === 'object' && val.checked === true;
}

// ── Deterministic deep-equality via canonicalized JSON ─────────────────

export function canonicalize(obj: unknown): unknown {
  if (Array.isArray(obj)) return obj.map(canonicalize);
  if (obj && typeof obj === 'object' && obj !== null) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      sorted[key] = canonicalize((obj as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return obj;
}

export function propertiesEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return JSON.stringify(canonicalize(a)) === JSON.stringify(canonicalize(b));
}

// ── Backup table: durable, verbatim snapshot, never truncated ──────────

/**
 * Raw row from the database (for backup): includes the raw properties text.
 */
export interface RawBackupRow {
  id: string;
  workspaceId: string;
  ownerId: string;
  databaseId: string;
  title: string;
  /** Raw properties text (verbatim from pages.properties::text). */
  propertiesText: string;
  archived: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Build the backup table and INSERT all source rows with
 * `ON CONFLICT (id) DO NOTHING` (never truncate/delete/update existing).
 *
 * BUG-2 fix: always upsert every source row (never skip on existing).
 * This ensures rows created between runs are also backed up.
 *
 * Returns the actual count of rows now in the backup for this database.
 * Callers must then verify that every source row id is present
 * (call verifyBackupCount after).
 */
export async function writeBackupRowsForDb(
  sql: postgres.Sql,
  rows: RawBackupRow[],
  dbId: string,
): Promise<number> {
  await sql`create table if not exists ${sql(BACKUP_TABLE)} (
    id text primary key,
    workspace_id text not null,
    owner_id text not null,
    database_id text not null,
    title text not null,
    properties jsonb not null,
    archived boolean not null,
    created_at timestamptz not null,
    updated_at timestamptz not null
  )`;

  // Always upsert every source row (never skip, never truncate).
  if (rows.length === 0) return 0;
  for (const row of rows) {
    await sql`
      insert into ${sql(BACKUP_TABLE)}
        (id, workspace_id, owner_id, database_id, title, properties, archived, created_at, updated_at)
      values (
        ${row.id}, ${row.workspaceId}, ${row.ownerId}, ${dbId}, ${row.title},
        ${row.propertiesText}::jsonb, ${row.archived},
        ${row.createdAt.toISOString()}, ${row.updatedAt.toISOString()}
      )
      on conflict (id) do nothing
    `;
  }
  return rows.length;
}

/**
 * Verify that every source row id exists in the backup table for this database.
 *
 * This is the correctness gate: if any source row is missing from the backup,
 * --apply must ABORT before making any changes.
 */
export async function verifyBackupCount(
  sql: postgres.Sql,
  sourceIds: string[],
  dbId: string,
): Promise<number> {
  if (sourceIds.length === 0) return 0;

  // Check that every source id is present in the backup by counting matches.
  // Use unsafe query to handle dynamic array parameter.
  const query = `
    select count(*) from memories_backup_20261205
    where database_id = $1 and id = any($2::text[])
  `;
  const result = (await sql.unsafe(query, [dbId, sourceIds])) as { count: bigint }[];
  const actual = Number(result[0].count);
  if (actual !== sourceIds.length) {
    log(
      `FATAL: backup incomplete — ${actual} of ${sourceIds.length} source rows found in memories_backup_20261205 for ${dbId} — aborting`,
    );
    process.exit(3);
  }
  return actual;
}

export async function restoreFromBackup(sql: postgres.Sql, dbId: string): Promise<number> {
  // (d) Also restore updated_at from the backup.
  const backup = await sql<
    {
      id: string;
      properties: unknown;
      archived: boolean;
      title: string;
      updated_at: Date;
    }[]
  >`select id, properties, archived, title, updated_at from ${sql(BACKUP_TABLE)} where database_id = ${dbId}`;
  let restored = 0;
  for (const row of backup) {
    const propsJson = JSON.stringify(row.properties);
    await sql`
      update pages set
        properties = ${propsJson}::jsonb,
        title = ${row.title},
        archived = ${row.archived},
        updated_at = ${row.updated_at}
      where id = ${row.id} and database_id = ${dbId}`;
    restored++;
  }
  return restored;
}
