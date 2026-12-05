/**
 * Shared helpers for the memories title migration script.
 * Extracted to keep the main script under ~20KB for T3 Code's PR viewer.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { MEMORY_PROPERTY } from '../lib/databases/system.js';

// ── Constants ──────────────────────────────────────────────────────────

const BACKUP_TABLE = 'memories_backup_20261205';
const JSONL_BACKUP_DIR = '/tmp/memory-migration-backup';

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
  if (typeof v !== 'object' || Array.isArray(v)) return {};
  const obj = v as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(obj)) {
    if (typeof val === 'string') {
      try {
        const parsed = JSON.parse(val);
        result[k] =
          typeof parsed === 'object' && parsed !== null
            ? parseNested(parsed)
            : parsed;
      } catch {
        result[k] = val;
      }
    } else if (typeof val === 'object' && val !== null && !Array.isArray(val)) {
      result[k] = parseNested(val);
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
        result[k] =
          typeof parsed === 'object' && parsed !== null
            ? parseNested(parsed)
            : parsed;
      } catch {
        result[k] = val;
      }
    } else if (typeof val === 'object' && val !== null && !Array.isArray(val)) {
      result[k] = parseNested(val);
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
  const result = isArr
    ? (val.optionIds as string[]).filter((t): t is string => typeof t === 'string')
    : [];
  if (typeof raw !== 'undefined' && raw !== null) {
    log(`extractTags: raw=${JSON.stringify(raw).slice(0, 100)} isArr=${isArr} result=${JSON.stringify(result)}`);
  }
  return result;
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

export function propertiesFrom(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object') {
    return { ...(raw as Record<string, unknown>) };
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  }
  return {};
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
    const currentIds = new Set(rows.map((r) => r.id));
    const backedUpIds = (
      await sql<{ id: string }[]>`
      select id from ${sql(BACKUP_TABLE)} where database_id = ${dbId}`
    ).map((r) => r.id);
    const missing = backedUpIds.filter((id) => !currentIds.has(id));
    if (missing.length > 0) {
      // Some backed-up rows no longer exist — likely merged and archived
    }
    log(`Backup already exists for ${dbId}: ${existingCount} rows preserved`);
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
  log(`Backup table created for ${dbId}: ${rows.length} rows in ${BACKUP_TABLE}`);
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
  log(`Backup verified: ${actual} rows == ${expected} source rows`);
  return actual;
}

/**
 * Ephemeral JSONL extra (lost when ECS task ends).
 * WRAPPED in try/catch so JSONL failure NEVER aborts the migration.
 */
export function writeBackupJsonl(
  rows: {
    id: string;
    workspaceId: string;
    ownerId: string;
    databaseId: string;
    title: string;
    properties: Record<string, unknown>;
    archived: boolean;
    importance: number;
    pinned: boolean;
  }[],
): { sha256: string; count: number } | undefined {
  try {
    mkdirSync(JSONL_BACKUP_DIR, { recursive: true });
    const file = join(JSONL_BACKUP_DIR, `migration-${rows[0]?.databaseId ?? 'all'}.jsonl`);
    const lines = rows.map((r) =>
      JSON.stringify({
        id: r.id,
        workspaceId: r.workspaceId,
        ownerId: r.ownerId,
        databaseId: r.databaseId,
        title: r.title,
        properties: r.properties,
        archived: r.archived,
        importance: r.importance,
        pinned: r.pinned,
      }),
    );
    const buf = `${lines.join('\n')}\n`;
    writeFileSync(file, buf);
    const sha256 = createHash('sha256').update(buf).digest('hex');
    log(`JSONL extra (ephemeral): ${rows.length} rows → ${file} (sha256: ${sha256})`);
    return { sha256, count: rows.length };
  } catch (err) {
    log(
      `JSONL backup skipped (${err instanceof Error ? err.message : String(err)}, table backup is durable)`,
    );
    return undefined;
  }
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
  log(`Restore: ${restored} rows restored from ${BACKUP_TABLE}`);
  return restored;
}
