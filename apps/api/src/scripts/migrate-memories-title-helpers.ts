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
 * string leaves.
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
 * Postgres.js may return the JSONB column as a raw string in some paths.
 * This function ONLY unwraps a top-level string (up to 2 JSON.parse levels).
 * It does NOT recurse into nested string leaves — they are stored verbatim.
 *
 * The caller must deep-copy the returned object before mutating.
 */
export function parseProps(v: unknown): Record<string, unknown> {
  const unwrapped = unwrapJsonbString(v);
  if (unwrapped === null) return {};
  // Return a deep copy so callers can mutate without affecting the original.
  return JSON.parse(JSON.stringify(unwrapped));
}

export function log(msg: string, data?: unknown): void {
  const line = typeof data !== 'undefined' ? `${msg} | ${JSON.stringify(data)}` : msg;
  process.stdout.write(`${line}\n`);
}

// ── Title folding ──────────────────────────────────────────────────────

export function fold(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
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

// ── Server-side backup table ───────────────────────────────────────────

/**
 * Create the backup table and copy ALL rows from `pages` for this database
 * using a single INSERT ... SELECT (server-side, no JS round trip).
 *
 * ON CONFLICT (id) DO NOTHING so re-runs keep the original snapshot intact.
 *
 * Returns the number of rows in the backup table for this database after
 * the operation (may be > source count if previous runs exist).
 */
export async function writeBackupRowsForDb(sql: postgres.Sql, dbId: string): Promise<number> {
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

  // Server-side INSERT ... SELECT with ON CONFLICT DO NOTHING.
  await sql`
    insert into ${sql(BACKUP_TABLE)}
      (id, workspace_id, owner_id, database_id, title, properties, archived, created_at, updated_at)
    select id, workspace_id, owner_id, database_id, title, properties, archived, created_at, updated_at
    from pages
    where database_id = ${dbId}
    on conflict (id) do nothing
  `;

  // Return the current row count for this database.
  const result = await sql<{ count: bigint }[]>`
    select count(*) from ${sql(BACKUP_TABLE)} where database_id = ${dbId}`;
  return Number(result[0].count);
}

/**
 * Verify that every source row id exists in the backup table for this database.
 *
 * Counts pages rows whose id does NOT appear in the backup for this database.
 * If any row is missing, log a FATAL message and exit(3) before any updates.
 */
export async function verifyBackupIntegrity(
  sql: postgres.Sql,
  dbId: string,
  _expectedCount: number,
): Promise<void> {
  // Count source rows NOT in backup.
  // eslint-disable-next-line @typescript-eslint/no-unsafe-argument
  const result = await sql<{ count: bigint }[]>`
    select count(*) from pages p
    where p.database_id = ${dbId}
      and p.archived = false
      and not exists (
        select 1 from ${sql(BACKUP_TABLE)} b
        where b.database_id = p.database_id and b.id = p.id
      )`;
  const missing = Number(result[0].count);
  if (missing > 0) {
    log(
      `FATAL: ${missing} source rows missing from backup in ${BACKUP_TABLE} for ${dbId} — aborting`,
    );
    process.exit(3);
  }
}

/**
 * Server-side restore: copy every row from the backup table back into pages
 * using UPDATE ... FROM (no JS round trip, verbatim by construction).
 *
 * Restores properties, title, archived state, and updated_at.
 * Only touches rows in this database that have a matching backup row.
 */
export async function restoreFromBackup(sql: postgres.Sql, dbId: string): Promise<number> {
  // eslint-disable-next-line @typescript-eslint/no-unsafe-argument -- postgres.js tagged template
  await sql`
    update pages p set
      properties = b.properties,
      title = b.title,
      archived = b.archived,
      updated_at = b.updated_at
    from ${sql(BACKUP_TABLE)} b
    where b.id = p.id
      and p.database_id = ${dbId}
      and b.database_id = ${dbId}`;
  const result =
    // eslint-disable-next-line @typescript-eslint/no-unsafe-argument
    await sql`select count(*) as ct from pages where id in (select id from ${sql(BACKUP_TABLE)} where database_id = ${dbId})`;
  return Number(result[0].ct);
}
