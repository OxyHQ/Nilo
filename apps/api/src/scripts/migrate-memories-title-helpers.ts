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
 *  2. Split into segments at ':' / ';' / ' — ' / '.' (only when followed by
 *     whitespace or EOL) — ONLY at bracket depth 0 and outside quotes.
 *     Apostrophes within words (Oxy's, Nate's) do not count as quotes.
 *  3. Ensure ≥ 4 words by joining subsequent segments if the first is too short.
 *  4. Cap at 15 words AND 120 chars, cutting at a word boundary.
 *  5. Fix unbalanced '(' / '"' (and '' when used as quote) by cutting back
 *     before the unclosed opener (at a word boundary). If that leaves < 4
 *     words, try the balanced prefix up to the matching closer instead.
 *  6. Strip trailing punctuation (, ; : - — and surrounding whitespace).
 *     Never strips a ')' that closes a balanced pair.
 *  7. Drop dangling stopwords (a, an, the, of, to, from, for, with, and,
 *     or, in, on, de, la, el, y, con, para).
 *  8. Result: non-empty, ≤ 120 chars, ≤ 15 words, balanced (), "" and ''
 *     (quotes only, not intra-word apostrophes).
 */
export function shortTitle(long: string): string {
  // Step 1: trivial case
  if (long.length === 0) return 'Untitled';
  if (long.length <= 120) {
    const words = long.split(/\s+/);
    if (words.length <= 15) return long;
  }

  // Step 2: split at sentence boundaries at bracket depth 0
  const segments = splitAtSentenceBoundary(long);
  if (segments.length === 0) return fallback(long);

  let title = segments[0]?.trim() ?? '';
  if (!title && segments.length > 1) title = segments[1]?.trim() ?? '';
  if (!title) return fallback(long);

  // Step 3: ensure ≥ 4 words
  title = ensureMinimumWords(title, segments.slice(1));
  if (!title) return fallback(long);

  // Step 4: cap at 15 words AND 120 chars
  title = capAtWords(title, 15);
  title = capAtChars(title, 120);

  // Step 5: fix unbalanced parens and quotes by cutting back
  title = fixUnbalanced(title);

  // Step 6: strip trailing punctuation
  title = stripTrailingPunctuation(title);

  // Step 7: drop dangling stopwords
  title = dropDanglingStopword(title);

  // Step 8: remove trailing parenthetical (owner requirement — no title
  // ends with a parenthetical tag like "(CTO)").  If the title ends with
  // ')' that closes a balanced paren group, remove the whole group and
  // re-strip, provided ≥ 4 words remain.
  title = stripTrailingParenthetical(title);

  // Final safety
  if (!title) return fallback(long);
  if (title.length > 120) title = title.slice(0, 120).replace(/\S+$/, '').trim() || fallback(long);
  return title;
}

/**
 * Returns true when the `'` character at position `i` is a quote mark,
 * not an intra-word apostrophe.  A quote is preceded by a non-alphanumeric
 * character (or string start) OR followed by one (or string end); an
 * apostrophe sandwiched between alphanumerics (like "Oxy's" or "can't") is
 * not a quote.
 */
function isQuoteMark(s: string, i: number): boolean {
  const prev = i > 0 ? s[i - 1] : ' ';
  const next = i < s.length - 1 ? s[i + 1] : ' ';
  const prevIsPunct = !/[a-zA-Z0-9]/.test(prev);
  const nextIsPunct = !/[a-zA-Z0-9]/.test(next);
  return prevIsPunct || nextIsPunct;
}

/**
 * Split a string into segments at sentence boundaries:
 *  ':' / ';' / ' — ' / '.' (only when followed by whitespace or EOL)
 *  — ONLY at bracket depth 0 and outside quotes.
 *  'oxy.so' / URLs are never split because the dot is followed by an
 *  alphanumeric, not whitespace.
 */
function splitAtSentenceBoundary(s: string): string[] {
  const parts: string[] = [];
  let cursor = 0;

  while (cursor < s.length) {
    let bestIdx = -1;
    let delimLen = 1;

    // ':' candidates at bracket/quote depth 0
    {
      let idx = s.indexOf(':', cursor);
      while (idx !== -1) {
        if (depthAt(s, cursor, idx)) {
          if (bestIdx === -1 || idx < bestIdx) {
            bestIdx = idx;
            delimLen = 1;
          }
          break;
        }
        idx = s.indexOf(':', idx + 1);
      }
    }

    // ';' candidates at depth 0
    {
      let idx = s.indexOf(';', cursor);
      while (idx !== -1) {
        if (depthAt(s, cursor, idx)) {
          if (bestIdx === -1 || idx < bestIdx) {
            bestIdx = idx;
            delimLen = 1;
          }
          break;
        }
        idx = s.indexOf(';', idx + 1);
      }
    }

    // ' — ' candidates at depth 0
    {
      let idx = s.indexOf(' — ', cursor);
      while (idx !== -1) {
        if (depthAt(s, cursor, idx)) {
          if (bestIdx === -1 || idx < bestIdx) {
            bestIdx = idx;
            delimLen = 3;
          }
          break;
        }
        idx = s.indexOf(' — ', idx + 1);
      }
    }

    // '.' candidates followed by whitespace/EOL at depth 0
    {
      let idx = s.indexOf('.', cursor);
      while (idx !== -1) {
        const next = s[idx + 1];
        if (next == null || next === ' ' || next === '\n' || next === '\t') {
          if (depthAt(s, cursor, idx)) {
            if (bestIdx === -1 || idx < bestIdx) {
              bestIdx = idx;
              delimLen = 1;
            }
            break;
          }
        }
        idx = s.indexOf('.', idx + 1);
      }
    }

    if (bestIdx === -1) {
      const remaining = s.slice(cursor).trim();
      if (remaining) parts.push(remaining);
      break;
    }

    const actualEnd = bestIdx + delimLen;
    const segment = s.slice(cursor, actualEnd).trimEnd();
    if (segment) parts.push(segment);
    cursor = actualEnd;
  }

  return parts;
}

/**
 * Check if position `atIdx` is at bracket depth 0 and outside all quotes,
 * scanning from `cursor` to `atIdx` (exclusive).
 *
 * Tracks: `(` / `)` / `"` / `'` (quote only when `isQuoteMark` is true).
 */
function depthAt(s: string, cursor: number, atIdx: number): boolean {
  let paren = 0;
  let dq = 0;
  let sq = 0;

  for (let i = cursor; i < atIdx && i < s.length; i++) {
    const ch = s[i];
    if (ch === '(') paren++;
    else if (ch === ')') {
      if (paren > 0) paren--;
    } else if (ch === '"') dq++;
    else if (ch === "'") {
      if (isQuoteMark(s, i)) sq++;
    }
  }

  return paren === 0 && dq % 2 === 0 && sq % 2 === 0;
}

/**
 * Ensure the title has ≥ 4 words by joining subsequent segments.
 * Balance is handled after capping, not here.
 */
function ensureMinimumWords(title: string, rest: string[]): string {
  const words = title.split(/\s+/).filter((w) => w.length > 0);
  if (words.length >= 4) return title;

  let result = title;
  for (const seg of rest) {
    const joined = `${result} ${seg}`;
    if (joined.split(/\s+/).filter((w) => w.length > 0).length >= 4) {
      result = joined;
      break;
    }
    result = joined;
  }

  return result;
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
  const truncated = title.slice(0, maxChars);
  const lastSpace = truncated.lastIndexOf(' ');
  if (lastSpace > 0) return truncated.slice(0, lastSpace);
  return truncated.replace(/\S+$/, '').trim() || truncated;
}

/**
 * Fix unbalanced parentheses and double-quotes by cutting back before the
 * unclosed opener (at a word boundary).  Single-quotes at word boundaries
 * (not intra-word apostrophes) are also balanced.
 *
 * If cutting back would leave < 4 words, try the balanced prefix up to the
 * matching closer instead (if it fits within 120 chars / 15 words).
 */
function fixUnbalanced(title: string): string {
  const unclosed = findUnclosedOpeners(title);
  if (unclosed.length === 0) return title;

  // Find the earliest unclosed opener
  const earliest = Math.min(...unclosed.map((o) => o.index));

  // Try cutting back to before the opener at a word boundary
  const spaceBefore = title.lastIndexOf(' ', earliest);
  if (spaceBefore > 0) {
    const cutBack = title.slice(0, spaceBefore);
    const words = cutBack.split(/\s+/).filter((w) => w.length > 0);

    if (words.length >= 4) return cutBack;

    // < 4 words: try the balanced prefix up to the matching closer
    for (const op of unclosed) {
      if (op.index !== earliest) continue;
      const closerIdx = findCloser(title, op.type, op.index);
      if (closerIdx !== -1) {
        const prefix = title.slice(0, closerIdx + 1);
        const pw = prefix.split(/\s+/).filter((w) => w.length > 0);
        if (pw.length >= 4 && prefix.length <= 120 && pw.length <= 15) {
          if (isBalanced(prefix)) return prefix;
        }
      }
    }
  }

  // Hard fallback
  return title.slice(0, earliest).replace(/\S+$/, '').trim() || title;
}

/**
 * Find all unclosed openers in the string.
 * Tracks `(` / `"` / `'` (quote only at word boundary).
 */
function findUnclosedOpeners(s: string): Array<{ type: '(' | '"' | "'"; index: number }> {
  const stack: Array<{ type: '(' | '"' | "'"; index: number }> = [];

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '(') {
      stack.push({ type: '(', index: i });
    } else if (ch === ')') {
      const pos = lastOfType(stack, '(');
      if (pos !== -1) stack.splice(pos, 1);
    } else if (ch === '"') {
      const pos = lastOfType(stack, '"');
      if (pos !== -1) stack.splice(pos, 1);
      else stack.push({ type: '"', index: i });
    } else if (ch === "'") {
      if (isQuoteMark(s, i)) {
        const pos = lastOfType(stack, "'");
        if (pos !== -1) stack.splice(pos, 1);
        else stack.push({ type: "'", index: i });
      }
    }
  }

  return stack;
}

function lastOfType(stack: Array<{ type: string; index: number }>, type: string): number {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i].type === type) return i;
  }
  return -1;
}

/**
 * Find the index of the matching closer for an opener.
 */
function findCloser(s: string, type: '(' | '"' | "'", openerIdx: number): number {
  if (type === '(') {
    let depth = 0;
    for (let i = openerIdx; i < s.length; i++) {
      if (s[i] === '(') depth++;
      else if (s[i] === ')') {
        depth--;
        if (depth === 0) return i;
      }
    }
    return -1;
  }
  for (let i = openerIdx + 1; i < s.length; i++) {
    if (s[i] === type) return i;
  }
  return -1;
}

/**
 * Check if parentheses and quotes are balanced.
 * Intra-word apostrophes (Oxy's, Nate's) are ignored — only quote-mark
 * apostrophes (at word boundaries) count.
 */
function isBalanced(s: string): boolean {
  let paren = 0;
  let dq = 0;
  let sq = 0;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '(') paren++;
    else if (ch === ')') {
      if (paren > 0) paren--;
    } else if (ch === '"') dq++;
    else if (ch === "'") {
      if (isQuoteMark(s, i)) sq++;
    }
  }

  return paren === 0 && dq % 2 === 0 && sq % 2 === 0;
}

/**
 * Strip trailing punctuation: , ; : - — and surrounding whitespace.
 * Does NOT strip a ')' that closes a balanced pair.
 */
function stripTrailingPunctuation(s: string): string {
  return s.replace(/[\s,;:\-—]+$/g, '').trim();
}

/**
 * Owner requirement: no title ends in a trailing parenthetical tag like
 * "(CTO)".  If the title ends with ')' that closes a balanced paren group,
 * remove the whole group (including its '(') and re-strip punctuation and
 * stopwords, provided ≥ 4 words remain.  Otherwise keep the title intact.
 */
function stripTrailingParenthetical(s: string): string {
  if (!s.endsWith(')')) return s;
  // Find the matching opener from the end
  let depth = 0;
  let openerIdx = -1;
  for (let i = s.length - 1; i >= 0; i--) {
    if (s[i] === ')') depth++;
    else if (s[i] === '(') {
      depth--;
      if (depth === 0) {
        openerIdx = i;
        break;
      }
    }
  }
  if (openerIdx === -1) return s;
  // Must be preceded by a space (the parenthetical is a separate chunk)
  if (openerIdx > 0 && s[openerIdx - 1] !== ' ') return s;
  const before = s.slice(0, openerIdx).trimEnd();
  const words = before.split(/\s+/).filter((w) => w.length > 0);
  if (words.length < 4) return s;
  // Re-strip trailing punctuation and stopwords
  let result = stripTrailingPunctuation(before);
  result = dropDanglingStopword(result);
  return result;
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
 * Fallback: first 120 chars at a word boundary, ≤ 15 words.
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
