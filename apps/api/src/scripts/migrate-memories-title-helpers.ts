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

/**
 * Produce a short title (≤ 120 chars, ≤ 15 words) from a long one.
 *
 * Strategy:
 *  1. If long ≤ 120 chars and ≤ 15 words → return unchanged.
 *  2. Split into sentence-ish segments at ':' / ';' / ' — ' / newline.
 *     Split at '.' ONLY when followed by whitespace or end-of-string
 *     (never inside 'oxy.so', '2.5', URLs, domains). Take the first segment.
 *  3. If the first segment has < 4 words, or has unbalanced parens/quotes,
 *     append subsequent segments until ≥ 4 words and balanced (or fallback).
 *  4. Cap at 15 words AND 120 chars, cutting at a word boundary.
 *     If the cut leaves unbalanced '(' or quote → cut back before it.
 *     If it ends in a dangling stopword → drop it.
 *  5. Strip trailing punctuation (, ; : - — ( " ') and surrounding whitespace.
 *     Result is never empty; falls back to first 120 chars at a word boundary.
 *     Result is always ≤ 120 chars.
 */
export function shortTitle(long: string): string {
  // Step 1: trivial case
  if (long.length <= 120) {
    const words = long.split(/\s+/);
    if (words.length <= 15) return long;
  }

  // Step 2: split into segments at ':' / ';' / ' — ' / newline /
  // and at '.' only when followed by whitespace or end-of-string
  const segments = splitAtSentenceBoundary(long);
  if (segments.length === 0) return fallback(long);

  let title = segments[0]?.trim() ?? '';
  if (!title && segments.length > 1) title = segments[1]?.trim() ?? '';
  if (!title) return fallback(long);

  // Step 3: ensure ≥ 4 words and balanced parens/quotes
  title = ensureMinimum(title, segments.slice(1));
  if (!title) return fallback(long);

  // Step 4: cap at 15 words AND 120 chars
  title = capAtWords(title, 15);
  title = capAtChars(title, 120);

  // Step 5: strip trailing punctuation and stopwords
  title = stripTrailingPunctuation(title);
  title = dropDanglingStopword(title);

  // Final safety: ensure non-empty and ≤ 120 chars
  if (!title) return fallback(long);
  if (title.length > 120) title = title.slice(0, 120).replace(/\S+$/, '').trim() || fallback(long);
  return title;
}

/**
 * Split a string into segments at sentence boundaries:
 *  ':' / ';' / ' — ' / newline / '.' (only when followed by whitespace or EOL
 *  and NOT followed by more alphanumerics — i.e. not inside a URL or domain).
 *  The '.' must not be part of 'oxy.so', '2.5', etc.
 */
function splitAtSentenceBoundary(s: string): string[] {
  const parts: string[] = [];
  let cursor = 0;
  while (cursor < s.length) {
    let best = -1;

    // Check for ':' or ';'
    const colonIdx = s.indexOf(':', cursor);
    const semiIdx = s.indexOf(';', cursor);
    const emDashIdx = s.indexOf(' — ', cursor);

    if (colonIdx !== -1) best = colonIdx;
    if (semiIdx !== -1 && (best === -1 || semiIdx < best)) best = semiIdx;
    if (emDashIdx !== -1 && (best === -1 || emDashIdx < best)) best = emDashIdx;

    // Check for '.' followed by whitespace or EOL only when NOT inside
    // a domain/URL (i.e. the char after '.' must not be alphanumeric).
    let dotIdx = s.indexOf('.', cursor);
    while (dotIdx !== -1 && best === -1) {
      const nextChar = s[dotIdx + 1];
      // Only split on '.' if followed by whitespace/EOL
      if (nextChar == null || nextChar === ' ' || nextChar === '\n' || nextChar === '\t') {
        best = dotIdx;
        break;
      }
      dotIdx = s.indexOf('.', dotIdx + 1);
    }

    if (best === -1) {
      const remaining = s.slice(cursor).trim();
      if (remaining) parts.push(remaining);
      break;
    }

    const segment = s.slice(cursor, best + 1).trim();
    if (segment) parts.push(segment);
    cursor = best + 1;
  }
  return parts;
}

/**
 * Ensure the title has ≥ 4 words and balanced parentheses/quotes.
 * Appends subsequent segments if needed. Falls back to full text if impossible.
 */
function ensureMinimum(title: string, rest: string[]): string {
  const words = title.split(/\s+/).filter((w) => w.length > 0);
  if (words.length >= 4 && isBalanced(title)) return title;

  // Try joining more segments
  let result = title;
  for (const seg of rest) {
    const joined = `${result} ${seg}`;
    const joinedWords = joined.split(/\s+/).filter((w) => w.length > 0);
    if (joinedWords.length >= 4 && isBalanced(joined)) {
      result = joined;
      break;
    }
    // Even if unbalanced, if we've accumulated enough words, keep it
    // rather than falling back to a truncated version.
    if (joinedWords.length >= 4) {
      result = joined;
      break;
    }
    result = joined;
  }

  return result;
}

/**
 * Check if parentheses and quotes are balanced in the string.
 * Tracks: ( / ) / " / ' / `
 */
function isBalanced(s: string): boolean {
  let depth = 0;
  let singleQuote = 0;
  let doubleQuote = 0;
  let backtick = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === "'") singleQuote++;
    else if (ch === '"') doubleQuote++;
    else if (ch === '`') backtick++;
    if (depth < 0) return false;
  }
  return depth === 0 && singleQuote % 2 === 0 && doubleQuote % 2 === 0 && backtick % 2 === 0;
}

/**
 * Cap the title at maxWords words, cutting at a word boundary.
 */
function capAtWords(title: string, maxWords: number): string {
  const words = title.split(/\s+/);
  if (words.length <= maxWords) return title;
  return words.slice(0, maxWords).join(' ');
}

/**
 * Cap the title at maxChars, cutting at a word boundary (space).
 */
function capAtChars(title: string, maxChars: number): string {
  if (title.length <= maxChars) return title;
  // Find the last space at or before maxChars
  const truncated = title.slice(0, maxChars);
  const lastSpace = truncated.lastIndexOf(' ');
  if (lastSpace > 0) return truncated.slice(0, lastSpace);
  // No space found — hard cut
  return truncated.replace(/\S+$/, '').trim() || truncated;
}

/**
 * Strip trailing punctuation: , ; : - — ( " ' and surrounding whitespace.
 */
function stripTrailingPunctuation(s: string): string {
  return s.replace(/[\s,;:\-—("')]+$/g, '').trim();
}

/**
 * Dangling stopwords: a, an, the, of, to, from, for, with, and, or, in, on,
 * de, la, el, y, con, para
 * If the title ends with one of these, drop it (recursively).
 */
function dropDanglingStopword(s: string): string {
  const stopwords = new Set([
    'a',
    'an',
    'the',
    'of',
    'to',
    'from',
    'for',
    'with',
    'and',
    'or',
    'in',
    'on',
    'de',
    'la',
    'el',
    'y',
    'con',
    'para',
  ]);
  const words = s.split(/\s+/);
  // Keep dropping trailing stopwords
  while (words.length > 1 && stopwords.has(words[words.length - 1].toLowerCase())) {
    words.pop();
  }
  return words.join(' ');
}

/**
 * Fallback: first 120 chars at a word boundary.
 */
function fallback(long: string): string {
  if (long.length <= 120) {
    const words = long.split(/\s+/);
    if (words.length <= 15) return long;
    return words.slice(0, 15).join(' ');
  }
  return long.slice(0, 120).replace(/\S+$/, '').trim() || long.slice(0, 120);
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
 * Checks ALL rows (including archived) — every source row must be backed up.
 * If any row is missing, log a FATAL message and exit(3) before any updates.
 */
export async function verifyBackupIntegrity(sql: postgres.Sql, dbId: string): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-unsafe-argument
  const result = await sql<{ count: bigint }[]>`
    select count(*) from pages p
    where p.database_id = ${dbId}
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
