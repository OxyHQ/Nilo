/**
 * Unit tests for shortTitle — pure function, no DB required.
 *
 * Tests the improved title shortening that:
 *  1. Returns unchanged when ≤ 120 chars and ≤ 15 words
 *  2. Splits at ':' / ';' / ' — ' / newline and at '.' only when followed by
 *     whitespace/EOL (never inside 'oxy.so', '2.5', URLs, domains)
 *  3. Ensures ≥ 4 words and balanced parens/quotes by joining segments
 *  4. Caps at 15 words AND 120 chars at word boundaries
 *  5. Strips trailing punctuation; never returns empty; always ≤ 120 chars
 */
import { describe, expect, it } from 'vitest';
import { shortTitle } from '../migrate-memories-title-helpers.js';

/** Type-safe assert that result is non-empty and within bounds. */
const expectResult = (r: string | undefined, label?: string) => {
  expect(r, label).toBeTruthy();
  const s = r as string;
  expect(s.length).toBeLessThanOrEqual(120);
  expect(s.split(/\s+/).length).toBeLessThanOrEqual(15);
  return s;
};

/** Check that a string does not end with a stopword. */
const expectNotEndsWithStopword = (s: string) => {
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
  const lastWord = words.at(-1);
  expect(lastWord, `${s} should not end with stopword`).toBeDefined();
  if (lastWord) expect(stopwords.has(lastWord.toLowerCase())).toBe(false);
};

describe('shortTitle', () => {
  describe('real production examples', () => {
    // These are actual titles from prod (oxy-nilo:179) that the old
    // implementation produced poor output for. Each assertion verifies the
    // new shortTitle produces a readable, bounded result.

    it('handles oxy.so domain in title', () => {
      const input =
        'On 2026-12-04 Nate said the oxy.so newsroom and press kit entry for The Global World Journal article must NOT carry any ...';
      const result = expectResult(shortTitle(input));
      expect(result).toContain('oxy');
    });

    it('handles URL in parentheses', () => {
      const input = "On 2026-12-03 Nate described Horizon (oxy.so/horizon) as Oxy's future ...";
      expectResult(shortTitle(input));
    });

    it('does not end with trailing comma from parenthetical', () => {
      const input =
        'On 2026-12-03 Nate decided reputation lives in the CrowdSource backend (catalogue, points ledger, juries, appeals), out of ...';
      const result = expectResult(shortTitle(input));
      expect(result).not.toMatch(/[\s,)]+$/);
    });

    it('cuts at word boundary not mid-phrase', () => {
      const input =
        'On 2026-12-02 Nate decided Oxy has Stripe-like admin powers across Peable from an Orbit admin panel: refund, ...';
      const result = expectResult(shortTitle(input));
      expectNotEndsWithStopword(result);
    });

    it('returns unchanged for short titles with colon', () => {
      const input = 'On 2026-12-02 Nate asked to launch Oxy One: central subscription ...';
      const result = shortTitle(input);
      if (input.length <= 120 && input.split(/\s+/).length <= 15) {
        expect(result).toBe(input);
      }
    });

    it('returns unchanged for short titles without colon', () => {
      const input = "Peable structure (2026-12-02): Oxy's own sales ...";
      const result = shortTitle(input);
      if (input.length <= 120 && input.split(/\s+/).length <= 15) {
        expect(result).toBe(input);
      }
    });
  });

  describe('edge cases', () => {
    it('handles oxy.so/x early in title', () => {
      const input =
        'oxy.so/press release: On 2026-12-01 the company announced a new product line that expands the global reach of the platform ...';
      const result = expectResult(shortTitle(input));
      expect(result).toContain('oxy.so');
    });

    it('handles a single 200-char word', () => {
      const input = 'a'.repeat(200);
      const result = expectResult(shortTitle(input));
      expect(result.length).toBeLessThanOrEqual(120);
    });

    it('handles Spanish title', () => {
      const input =
        'El equipo de desarrollo de Oxy anunció la integración de la nueva API de pagos con Stripe para todos los productos de la plataforma, lo que permitirá a los usuarios realizar transacciones de forma más segura y eficiente, ...';
      const result = expectResult(shortTitle(input));
      expectNotEndsWithStopword(result);
    });

    it('handles unbalanced quote', () => {
      const input =
        'On 2026-12-05 Nate said "Hello world and the quick brown fox jumps over the lazy dog while exploring the oxy.so platform ...';
      const result = expectResult(shortTitle(input));
      expect(result).not.toMatch(/["']\s*$/);
    });

    it('never returns empty string', () => {
      const inputs = [
        'a',
        'short',
        '  spaces  ',
        '!!!',
        '... dots',
        '...   ...   ',
        'x'.repeat(500),
        'On 2026 Nate asked about the oxy platform with a very long title that must be shortened properly for sure',
      ];
      for (const input of inputs) {
        const result = shortTitle(input);
        expect(result, `shortTitle("${input}")`).toBeTruthy();
        const s = result as string;
        expect(s.length).toBeGreaterThan(0);
        expect(s.length).toBeLessThanOrEqual(120);
        expect(s.split(/\s+/).length).toBeLessThanOrEqual(15);
      }
    });

    it('strips trailing punctuation after truncation', () => {
      // Long inputs that will be truncated
      const inputs = [
        'Title with trailing punctuation ( from a very long title that will be cut',
        'Title with trailing punctuation ) from a very long title that will be cut',
        'Title with trailing punctuation . from a very long title that will be cut',
        'Title with trailing punctuation " from a very long title that will be cut',
        "Title with trailing punctuation ' from a very long title that will be cut",
        'Title with trailing punctuation — from a very long title that will be cut',
      ];
      for (const input of inputs) {
        const result = expectResult(shortTitle(input));
        expect(result).not.toMatch(/[\s,;:\-—("')]+$/);
      }
    });

    it('never exceeds 120 chars', () => {
      const longTitle = `On 2026-12-05 Nate said ${'word '.repeat(100)}`;
      const result = expectResult(shortTitle(longTitle));
      expect(result.length).toBeLessThanOrEqual(120);
    });

    it('never exceeds 15 words', () => {
      const longTitle = `On 2026-12-05 Nate said ${'word '.repeat(100)}`;
      const result = expectResult(shortTitle(longTitle));
      expect(result.split(/\s+/).length).toBeLessThanOrEqual(15);
    });

    it('handles title with multiple colons', () => {
      const input = 'Feature: API v2: Stripe-like integration for Oxy platform: refund, ...';
      expectResult(shortTitle(input));
    });

    it('handles title with semicolons', () => {
      const input = 'Review; Oxy platform; the global world journal; press kit entry; ...';
      expectResult(shortTitle(input));
    });

    it('handles title with em dash', () => {
      const input =
        "The platform — Oxy's future — is built for the global world journal — press kit entry ...";
      expectResult(shortTitle(input));
    });

    it('handles URL in title', () => {
      const input =
        "Oxy so horizon: Nate described the platform at oxy.so/horizon as Oxy's future for the global world journal, ...";
      const result = expectResult(shortTitle(input));
      expect(result).toContain('oxy.so');
    });
  });

  describe('word boundary cuts', () => {
    it('cuts at word boundary, not mid-word', () => {
      // Many unique words to ensure we hit both the 120-char and 15-word limits
      const words = Array(40)
        .fill(null)
        .map((_, i) => `word${i}`)
        .join(' ');
      const result = expectResult(shortTitle(words));
      // Should not end with space
      expect(result.endsWith(' ')).toBe(false);
      // Should not cut mid-word (last segment should be a complete word)
      const lastPart = result.split(/\s+/).at(-1) ?? '';
      expect(lastPart.length).toBeGreaterThan(1);
    });

    it('removes dangling stopwords after truncation', () => {
      // Long input that will be truncated, ending with stopwords
      const input =
        'On 2026 Nate said the oxy platform from an and is for the global world journal of the press kit and';
      const result = expectResult(shortTitle(input));
      expectNotEndsWithStopword(result);
    });
  });
});
