/**
 * Unit tests for shortTitle — pure function, no DB required.
 *
 * Tests the improved title shortening that:
 *  1. Returns unchanged when ≤ 120 chars and ≤ 15 words
 *  2. Splits at ':' / ';' / ' — ' / '.' only at bracket depth 0 and
 *     outside quotes (never inside 'oxy.so', '2.5', URLs, domains)
 *  3. Ensures ≥ 4 words by joining segments
 *  4. Caps at 15 words AND 120 chars at word boundaries
 *  5. Fixes unbalanced '(' / '"' by cutting back before the opener
 *  6. Strips trailing punctuation; always ≤ 120 chars
 *  7. Drops dangling stopwords
 */
import { describe, expect, it } from 'vitest';
import { shortTitle } from '../migrate-memories-title-helpers.js';

// ── 12 real production titles (fixtures) with exact expected outputs ────

const fixtures = [
  {
    input:
      'On 2026-12-03 Nate approved the Gemies memory MCP upgrade (CTO): types short_term/long_term/preference/situation/pending task, valid_until and follow_up_at, supersedes, source and confidence, semantic search with decay, user view/delete, sensitive excluded; existing memories migrate to long_term.',
    expected: 'On 2026-12-03 Nate approved the Gemies memory MCP upgrade (CTO)',
    hasOxySo: false,
  },
  {
    input:
      'On 2026-12-04 Nate said the oxy.so newsroom and press kit entry for The Global World Journal article must NOT carry any "published in collaboration with Oxy" line (it\'s a favor from a trusted friend of a friend); never pitch it as independent coverage or "As seen in". GWJ is not owned by Nate.',
    expected:
      'On 2026-12-04 Nate said the oxy.so newsroom and press kit entry for The Global World',
    hasOxySo: true,
  },
  {
    input:
      'On 2026-12-02 Nate decided Oxy has Stripe-like admin powers across Peable from an Orbit admin panel: refund, void or hold any payment, freeze accounts for fraud, non-delivery, disputes or authority orders; every action logged with reason and store notified; money from store balance.',
    expected:
      'On 2026-12-02 Nate decided Oxy has Stripe-like admin powers across Peable from an Orbit admin',
    hasOxySo: false,
  },
  {
    input:
      'On 2026-12-03 Nate decided reputation lives in the CrowdSource backend (catalogue, points ledger, juries, appeals), out of the Oxy API; all apps use the CrowdSource SDK with the same rules; users consent once via Oxy sign-in; CTO implements, Legan legal side, Grokio reviews.',
    expected:
      'On 2026-12-03 Nate decided reputation lives in the CrowdSource backend (catalogue, points ledger, juries, appeals)',
    hasOxySo: false,
  },
  {
    input:
      'On 2026-12-02 Nate decided Boost ships with no ad label (no "Promocionado"); only the Boost button and balance, plus a setting to hide boosts; legal under DSA small-company exemption; political posts can\'t be boosted and companies boosting commercial posts must disclose it.',
    expected: 'On 2026-12-02 Nate decided Boost ships with no ad label (no "Promocionado")',
    hasOxySo: false,
  },
  {
    input:
      'Equipo de asistentes de Oxy: Grokio (general), Chiefy (coordinación), Devlin (ingeniería), Proddy (producto), Marketo (marketing), Gitty (resumen GitHub), Quinn (QA), Mento (Mention), Penn (perfil de Nate en Mention), Soshie (cuentas de Oxy en Mention) y Helpy (soporte).',
    expected: 'Equipo de asistentes de Oxy',
    hasOxySo: false,
  },
  {
    input:
      "Team advice on Horizon (2026-12-03): frame it as a mutual-aid network run by a separate nonprofit foundation, never present Commons as an official ID, require GDPR explicit consent and human review of aid decisions; converting Oxy to a Delaware PBC is Nate's decision.",
    expected: 'Team advice on Horizon (2026-12-03)',
    hasOxySo: false,
  },
  {
    input:
      "On 2026-12-03 Nate described Horizon (oxy.so/horizon) as Oxy's future 'alternative government': Commons App as each person's Oxy identity, aid programs on Homiio, Mercaria, Peable and Mention, and an open world-data API starting with Palestine stats; needs funding.",
    expected:
      "On 2026-12-03 Nate described Horizon (oxy.so/horizon) as Oxy's future 'alternative government'",
    hasOxySo: true,
  },
  {
    input:
      'On 2026-12-02 Nate asked to launch Oxy One: central subscription bought in Oxy Accounts bundling per-app subscriptions (Mention Plus, Alia, Inbox Plus, etc.) per oxy.so/one; access via Peable per-app permissions; CTO builds it after Mention Plus is in production.',
    expected: 'On 2026-12-02 Nate asked to launch Oxy One',
    hasOxySo: true,
  },
  {
    input:
      'Peable structure (2026-12-02): Oxy\'s own sales charge directly to Oxy\'s own Stripe account (no connected account, no 2%, no KYC), shown in Orbit as a first-party "Oxy" merchant panel; only third-party Mercaria stores get hidden connected accounts and the 2% fee.',
    expected:
      "Peable structure (2026-12-02): Oxy's own sales charge directly to Oxy's own Stripe account",
    hasOxySo: false,
  },
  {
    input:
      'On 2026-12-02 Nate created the Gemies effort (Gemies is a clone of the Grok Bot platform); Grokio leads the Gemies group with the CTO (channel 8f44fb9a-52af-4cb8-9f5b-666410da3f96), judging quality by user-visible behavior without disclosing platform internals.',
    expected: 'On 2026-12-02 Nate created the Gemies effort',
    hasOxySo: false,
  },
  {
    input:
      'On 2026-12-02 Nate started the Palestine effort ("Comisión Palestina" group): Mention\'s Israel topic gets profile-style stats with source and date and feeds from OCHA, UNICEF, WFP; a statement of support on oxy.so; nothing published without Nate\'s approval.',
    expected: 'On 2026-12-02 Nate started the Palestine effort ("Comisión Palestina" group)',
    hasOxySo: true,
  },
];

/**
 * Asserts that result is a non-empty string within bounds and returns it.
 */
const ok = (r: string): string => {
  if (r.length === 0) throw new Error('shortTitle returned empty');
  return r;
};

describe('shortTitle', () => {
  describe('12 production fixtures — exact expected output', () => {
    for (let i = 0; i < fixtures.length; i++) {
      const { input, expected } = fixtures[i];
      it(`fixture ${i + 1} produces exact output`, () => {
        const result = ok(shortTitle(input));
        expect(result).toBe(expected);
      });
    }
  });

  describe('all 12 fixtures — structural invariants', () => {
    for (let i = 0; i < fixtures.length; i++) {
      const { input, hasOxySo } = fixtures[i];
      it(`fixture ${i + 1}: ≤ 120 chars, ≤ 15 words, no trailing punct/stopword, balanced brackets/quotes`, () => {
        const s = ok(shortTitle(input));
        expect(s.length).toBeLessThanOrEqual(120);
        const words = s.split(/\s+/);
        expect(words.length).toBeLessThanOrEqual(15);

        // No trailing punctuation or space
        expect(s).not.toMatch(/[\s,;:\-—]+$/);

        // No trailing stopword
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
        const lastWord = words.at(-1);
        expect(stopwords.has(lastWord?.toLowerCase() ?? '')).toBe(false);

        // Balanced parentheses: count of '(' equals count of ')'
        const openParens = (s.match(/\(/g) ?? []).length;
        const closeParens = (s.match(/\)/g) ?? []).length;
        expect(openParens).toBe(closeParens);

        // Balanced double quotes: even count
        const dqCount = (s.match(/"/g) ?? []).length;
        expect(dqCount % 2).toBe(0);

        // Balanced single quotes: ignore in-word apostrophes (Oxy's, Nate's)
        // Count quote-mark single quotes (at word boundaries or adjacent to spaces/punct)
        let singleQuoteCount = 0;
        for (let j = 0; j < s.length; j++) {
          if (s[j] === "'") {
            // In-word apostrophe: preceded by a letter and followed by a letter
            const prev = j > 0 ? s[j - 1] : '';
            const next = j < s.length - 1 ? s[j + 1] : '';
            const isLetter = (c: string) => /[a-zA-ZáéíóúÁÉÍÓÚñÑüÜ]/.test(c);
            if (isLetter(prev) && isLetter(next)) {
              // intra-word apostrophe — not a quote mark
              continue;
            }
            singleQuoteCount++;
          }
        }
        expect(singleQuoteCount % 2).toBe(0);

        // oxy.so preservation: if input contains 'oxy.so' and output
        // contains 'oxy' (not cut off), it must be 'oxy.so' not 'oxy' alone
        if (hasOxySo) {
          expect(s).not.toMatch(/oxy(?!\.so\b)[a-z]?\s/);
        }
      });
    }
  });

  describe('intra-word apostrophes', () => {
    it("handles Oxy's without treating it as an unbalanced quote", () => {
      const s = ok(
        shortTitle(
          "On 2026-12-03 Nate described Horizon (oxy.so/horizon) as Oxy's future 'alternative government': Commons App as each person's Oxy identity, aid programs on Homiio, Mercaria, Peable and Mention, and an open world-data API starting with Palestine stats; needs funding.",
        ),
      );
      expect(s.length).toBeLessThanOrEqual(120);
      expect(s.split(/\s+/).length).toBeLessThanOrEqual(15);
    });

    it("handles Nate's in a short title", () => {
      const s = ok(
        shortTitle(
          "Team advice on Horizon (2026-12-03): frame it as a mutual-aid network run by a separate nonprofit foundation, never present Commons as an official ID, require GDPR explicit consent and human review of aid decisions; converting Oxy to a Delaware PBC is Nate's decision.",
        ),
      );
      expect(s.length).toBeLessThanOrEqual(120);
      expect(s.split(/\s+/).length).toBeLessThanOrEqual(15);
    });
  });

  describe('unbalanced quote', () => {
    it('never returns a title ending with an unbalanced quote', () => {
      const s = ok(
        shortTitle(
          'On 2026-12-05 Nate said "Hello world and the quick brown fox jumps over the lazy dog while exploring the oxy.so platform and beyond',
        ),
      );
      expect(s.length).toBeLessThanOrEqual(120);
      expect(s.split(/\s+/).length).toBeLessThanOrEqual(15);
      expect(s).not.toMatch(/["']\s*$/);
    });
  });

  describe('single long word', () => {
    it('handles a 200-character word', () => {
      const s = ok(shortTitle('a'.repeat(200)));
      expect(s.length).toBeLessThanOrEqual(120);
      expect(s.split(/\s+/).length).toBeLessThanOrEqual(15);
    });
  });

  describe('Spanish title', () => {
    it('produces a clean Spanish short title', () => {
      const s = ok(
        shortTitle(
          'Equipo de asistentes de Oxy: Grokio (general), Chiefy (coordinación), Devlin (ingeniería), Proddy (producto), Marketo (marketing), Gitty (resumen GitHub), Quinn (QA), Mento (Mention), Penn (perfil de Nate en Mention), Soshie (cuentas de Oxy en Mention) y Helpy (soporte).',
        ),
      );
      expect(s.length).toBeLessThanOrEqual(120);
      expect(s.split(/\s+/).length).toBeLessThanOrEqual(15);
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
      const lastWord = s.split(/\s+/).at(-1);
      expect(stopwords.has(lastWord?.toLowerCase() ?? '')).toBe(false);
    });
  });

  describe('oxy.so early', () => {
    it('preserves oxy.so when it appears at the start', () => {
      const s = ok(
        shortTitle(
          'oxy.so/press release: On 2026-12-01 the company announced a new product line that expands the global reach of the platform with new features and integrations across all services',
        ),
      );
      expect(s).toContain('oxy.so');
      expect(s.length).toBeLessThanOrEqual(120);
      expect(s.split(/\s+/).length).toBeLessThanOrEqual(15);
    });
  });

  describe('empty and whitespace', () => {
    it('returns input unchanged for empty input', () => {
      expect(shortTitle('')).toBe('');
    });

    it('returns input unchanged for whitespace-only input', () => {
      expect(shortTitle('   ')).toBe('   ');
    });

    it('never returns empty for non-empty input', () => {
      const s = ok(shortTitle('...'));
      expect(s.length).toBeGreaterThan(0);
      expect(s.length).toBeLessThanOrEqual(120);
    });

    it('returns a single short word', () => {
      expect(shortTitle('a')).toBe('a');
    });
  });

  describe('short titles (unchanged)', () => {
    it('returns unchanged when ≤ 120 chars and ≤ 15 words', () => {
      const input = 'On 2026-12-02 Nate asked to launch Oxy One: central subscription';
      expect(shortTitle(input)).toBe(input);
    });
  });

  describe('trailing punctuation', () => {
    it('strips trailing punctuation after truncation', () => {
      const inputs = [
        'Title with trailing punctuation ( from a very long title that will be cut',
        'Title with trailing punctuation ) from a very long title that will be cut',
        'Title with trailing punctuation . from a very long title that will be cut',
        'Title with trailing punctuation " from a very long title that will be cut',
        "Title with trailing punctuation ' from a very long title that will be cut",
        'Title with trailing punctuation — from a very long title that will be cut',
      ];
      for (const input of inputs) {
        const s = ok(shortTitle(input));
        expect(s).not.toMatch(/[\s,;:\-—("']+$/);
      }
    });
  });

  describe('stopwords', () => {
    it('removes dangling stopwords after truncation', () => {
      const s = ok(
        shortTitle(
          'On 2026 Nate said the oxy platform from an and is for the global world journal of the press kit and',
        ),
      );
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
      const lastWord = s.split(/\s+/).at(-1);
      expect(stopwords.has(lastWord?.toLowerCase() ?? '')).toBe(false);
    });
  });

  describe('colons, semicolons, em-dash', () => {
    it('handles multiple colons', () => {
      const s = ok(
        shortTitle('Feature: API v2: Stripe-like integration for Oxy platform: refund, ...'),
      );
      expect(s.length).toBeLessThanOrEqual(120);
      expect(s.split(/\s+/).length).toBeLessThanOrEqual(15);
    });

    it('handles semicolons', () => {
      const s = ok(
        shortTitle('Review; Oxy platform; the global world journal; press kit entry; ...'),
      );
      expect(s.length).toBeLessThanOrEqual(120);
      expect(s.split(/\s+/).length).toBeLessThanOrEqual(15);
    });

    it('handles em-dash', () => {
      const s = ok(
        shortTitle(
          "The platform — Oxy's future — is built for the global world journal — press kit entry ...",
        ),
      );
      expect(s.length).toBeLessThanOrEqual(120);
      expect(s.split(/\s+/).length).toBeLessThanOrEqual(15);
    });
  });
});
