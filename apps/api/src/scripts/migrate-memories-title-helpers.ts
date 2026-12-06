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
 * Safely parse a pages.properties value.  Postgres.js returns JSONB columns
 * as raw JSON strings; on a write we may pass a JSON-string scalar.
 * This normalises everything to a plain object, and also recursively
 * parses nested values that are JSON-string-encoded (Postgres.js
 * double-encodes some nested jsonb fields).
 */
export function parseProps(v: unknown): Record<string, unknown> {
  if (v == null) return {};
  if (typeof v === 'string') {
    try {
      const parsed = JSON.parse(v);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parseProps(parsed);
      }
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  if (typeof v !== 'object' || Array.isArray(v)) return {};
  const obj = v as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(obj)) {
    if (typeof val === 'string') {
      try {
        const parsed = JSON.parse(val);
        result[k] = typeof parsed === 'object' && parsed !== null ? parseProps(parsed) : parsed;
      } catch {
        result[k] = val;
      }
    } else if (typeof val === 'object' && val !== null && !Array.isArray(val)) {
      result[k] = parseProps(val);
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

// ── Backup table: durable, never truncated on re-run ───────────────────

export async function writeBackupRowsForDb(
  sql: postgres.Sql,
  rows: {
    id: string;
    workspaceId: string;
    ownerId: string;
    databaseId: string;
    title: string;
    properties: Record<string, unknown>;
    archived: boolean;
    createdAt: Date;
    updatedAt: Date;
  }[],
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

  const existing = await sql<{ count: bigint }[]>`
    select count(*) from ${sql(BACKUP_TABLE)} where database_id = ${dbId}`;
  const existingCount = Number(existing[0].count);

  if (existingCount > 0) {
    return existingCount;
  }

  if (rows.length === 0) return 0;
  for (const row of rows) {
    await sql`
      insert into ${sql(BACKUP_TABLE)}
        (id, workspace_id, owner_id, database_id, title, properties, archived, created_at, updated_at)
      values (
        ${row.id}, ${row.workspaceId}, ${row.ownerId}, ${dbId}, ${row.title},
        ${JSON.stringify(row.properties)}::jsonb, ${row.archived},
        ${row.createdAt.toISOString()}, ${row.updatedAt.toISOString()}
      )
      on conflict (id) do nothing
    `;
  }
  return rows.length;
}

export async function verifyBackupCount(
  sql: postgres.Sql,
  expected: number,
  dbId: string,
): Promise<number> {
  const result = await sql<{ count: bigint }[]>`
    select count(*) from ${sql(BACKUP_TABLE)} where database_id = ${dbId}`;
  const actual = Number(result[0].count);
  if (actual !== expected) {
    log(`FATAL: backup count ${actual} !== source count ${expected} — aborting`);
    process.exit(3);
  }
  return actual;
}

export async function restoreFromBackup(sql: postgres.Sql, dbId: string): Promise<number> {
  const backup = await sql<
    { id: string; properties: unknown; archived: boolean; title: string }[]
  >`select id, properties, archived, title from ${sql(BACKUP_TABLE)} where database_id = ${dbId}`;
  let restored = 0;
  for (const row of backup) {
    const props = (row.properties ?? {}) as Record<string, unknown>;
    await sql`
      update pages set
        properties = ${JSON.stringify(props)}::jsonb,
        title = ${row.title},
        archived = ${row.archived}
      where id = ${row.id} and database_id = ${dbId}`;
    restored++;
  }
  return restored;
}
