/**
 * Tests for the SEO prerender pipeline in the Cloudflare Worker.
 *
 * Reads the source file as text and asserts that the generated HTML constants
 * contain the prerender-hide style (so JS users never see the flash) and the
 * noscript override (so non-JS crawlers can still read the content), while
 * preserving the SEO metadata and prerendered body text.
 */
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.resolve(__dirname, '../document.js'), 'utf8');

describe('SEO prerender', () => {
  describe('HOME_HEAD style injection', () => {
    it('contains the seo-prerender-hide style with id and display:none', () => {
      expect(source).toContain('id="seo-prerender-hide"');
      expect(source).toContain('#static-home{display:none!important}');
    });

    it('has the noscript override to restore content without JS', () => {
      expect(source).toContain('<noscript>');
      expect(source).toContain('<style>#static-home{display:block!important}</style>');
      expect(source).toContain('</noscript>');
    });

    it('places the hide style export before the description meta in HOME_HEAD', () => {
      // Find where the hide style is added relative to the description meta
      const hideIdx = source.indexOf('seo-prerender-hide');
      const descMetaIdx = source.indexOf("meta('name', 'description'");
      expect(hideIdx).toBeGreaterThanOrEqual(0);
      expect(hideIdx).toBeLessThan(descMetaIdx);
    });
  });

  describe('HOME_BODY content', () => {
    it('renders the prerendered content with the correct id', () => {
      expect(source).toContain('id="static-home"');
      expect(source).toContain('about.title');
      expect(source).toContain('about.sections');
      expect(source).toContain('<footer>');
    });

    it('preserves the auto-remove script for non-root paths', () => {
      expect(source).toContain("location.pathname!=='/'");
      expect(source).toContain("getElementById('static-home').remove()");
    });

    it('contains its own scoped styles for standalone rendering', () => {
      expect(source).toContain('#static-home');
      expect(source).toContain('flex:1');
      expect(source).toContain('overflow-y:auto');
    });
  });

  describe('HOME_TITLE', () => {
    it('has the correct title', () => {
      const titleMatch = source.match(/export const HOME_TITLE = '(.*)'/);
      expect(titleMatch).not.toBeNull();
      expect(titleMatch[1]).toBe('Nilo by Oxy — Workspace for docs, databases and AI');
    });
  });

  describe('CANONICAL', () => {
    it('points to the correct URL', () => {
      expect(source).toContain('https://nilo.so/');
      expect(source).toContain('rel="canonical"');
    });
  });

  describe('no cloaking', () => {
    it('does not use user-agent sniffing', () => {
      expect(source).not.toContain('user-agent');
      expect(source).not.toContain('User-Agent');
      // The whole word: `inLanguage` has these letters too.
      expect(source).not.toMatch(/\bua\b/i);
      // No conditional rendering based on crawler vs user
      expect(source).not.toMatch(/if.*bot/);
    });
  });
});
