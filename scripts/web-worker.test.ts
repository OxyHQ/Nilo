import { afterEach, describe, expect, test } from 'bun:test';
import { appRoutePatterns } from '../apps/app/scripts/generate-app-routes.mjs';
import patterns from '../apps/app/worker/app-routes.generated.json';

const entry = '../apps/app/worker/index.js';
test('serves an existing asset unchanged', async () => {
  const worker = (await import(entry)).default;
  const response = new Response('asset', {
    headers: {
      'Content-Type': 'image/png',
      'Cache-Control': 'public,max-age=31536000,immutable',
    },
  });
  const result = await worker.fetch(new Request('https://example.com/image.png'), {
    ASSETS: { fetch: async () => response },
  });
  expect(result.status).toBe(200);
  expect(result.headers.get('Cache-Control')).toContain('immutable');
  expect(await result.text()).toBe('asset');
});

test('asset failures propagate the original error', async () => {
  const worker = (await import(entry)).default;
  const error = new Error('asset failure');
  await expect(
    worker.fetch(new Request('https://example.com/file.png'), {
      ASSETS: {
        fetch: async () => {
          throw error;
        },
      },
    }),
  ).rejects.toBe(error);
});

const document =
  '<!doctype html><html><head><title>Nilo</title></head><body><div id="root"></div></body></html>';
/** The asset server: the one HTML file at `/`, and a 404 for everything else. */
const assets = {
  fetch: async (request: Request) =>
    new URL(request.url).pathname === '/'
      ? new Response(document, { headers: { 'Content-Type': 'text/html', ETag: '"shell"' } })
      : new Response(null, { status: 404 }),
};
const get = async (path: string, init?: RequestInit) => {
  const worker = (await import(entry)).default;
  return worker.fetch(new Request(`https://nilo.so${path}`, init), { ASSETS: assets });
};

describe('status codes', () => {
  test('the committed route patterns match app/ (bun run --filter @nilo/app generate:routes)', () => {
    expect(patterns).toEqual(appRoutePatterns());
  });

  test('a screen of the app is a 200 kept out of search engines', async () => {
    for (const path of [
      '/p/abc',
      '/db/abc',
      '/settings',
      '/settings/members',
      '/trash',
      '/notifications',
      '/share/tok',
      '/join/tok',
      '/invite/tok',
      '/form/tok',
    ]) {
      const result = await get(path);
      expect([path, result.status]).toEqual([path, 200]);
      expect(result.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
      expect(await result.text()).toBe(document);
    }
  });

  test('an address with no screen is a 404 that still carries the app', async () => {
    for (const path of ['/nope', '/workspace/page', '/p', '/settings/nope', '/pub']) {
      const result = await get(path);
      expect([path, result.status]).toEqual([path, 404]);
      expect(result.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
      expect(result.headers.get('Cache-Control')).toBe('no-store');
      expect(await result.text()).toBe(document);
    }
    const head = await get('/nope', { method: 'HEAD' });
    expect(head.status).toBe(404);
    expect(await head.text()).toBe('');
  });

  test('a missing file is a plain 404', async () => {
    for (const path of ['/_expo/static/stale.js', '/llms-full.txt', '/.well-known/nothing']) {
      const result = await get(path);
      expect([path, result.status]).toEqual([path, 404]);
      expect(result.headers.get('Content-Type')).toStartWith('text/plain');
    }
  });
});

describe('home page', () => {
  test('carries its head, one h1 and enough words without script', async () => {
    const result = await get('/');
    const html = await result.text();
    expect(result.status).toBe(200);
    expect(result.headers.get('X-Robots-Tag')).toBeNull();
    expect(result.headers.get('ETag')).toBeNull();
    expect(html).toContain('<title>Nilo by Oxy — Workspace for docs, databases and AI</title>');
    const title = 'Nilo by Oxy — Workspace for docs, databases and AI';
    const description =
      'Nilo by Oxy is a workspace for documents, databases and AI. Write docs, organize information in databases and use AI in the same workspace.';
    expect(html).toContain(`<meta name="description" content="${description}">`);
    expect(html).toContain(`<meta property="og:title" content="${title}">`);
    expect(html).toContain(`<meta property="og:description" content="${description}">`);
    expect(html).toContain('<link rel="canonical" href="https://nilo.so/">');
    expect(html.match(/<h1>/g)).toHaveLength(1);
    const main = html.slice(html.indexOf('<main'), html.indexOf('</main>'));
    const words = main
      .replace(/<style>[\s\S]*?<\/style>/, '')
      .replace(/<[^>]+>/g, ' ')
      .split(/\s+/)
      .filter(Boolean);
    expect(words.join(' ').length).toBeGreaterThanOrEqual(3000);
    expect(main).toContain('<h2>What is Nilo?</h2>');
  });

  test('says who makes it, with the legal pages and the source', async () => {
    const html = await (await get('/')).text();
    const footer = html.slice(html.indexOf('<footer>'), html.indexOf('</footer>'));
    expect(footer).toContain('Nilo is made by <a href="https://oxy.so/">Oxy</a>.');
    expect(footer).toContain('<a href="https://oxy.so/transparency/legal/privacy/">Privacy</a>');
    expect(footer).toContain('<a href="https://oxy.so/transparency/legal/terms/">Terms</a>');
    expect(footer).toContain('<a href="https://github.com/OxyHQ/Nilo">Source code</a>');
    expect(footer).toContain('<a href="https://mention.org/">Mention</a>');
    expect(footer.match(/href="https:\/\/oxy\.so\/"/g)).toHaveLength(1);
    expect(footer).not.toMatch(/rel=/);
  });

  test('names Nilo as a brand of Oxy in its structured data', async () => {
    const html = await (await get('/')).text();
    const jsonLd = /<script type="application\/ld\+json">(.*?)<\/script>/.exec(html)?.[1];
    const [oxy, nilo, website, app] = JSON.parse(jsonLd ?? '')['@graph'];
    const oxyRef = { '@id': 'https://oxy.so/#organization' };
    const niloRef = { '@id': 'https://nilo.so/#organization' };
    expect(oxy).toEqual({
      '@type': 'Organization',
      ...oxyRef,
      name: 'Oxy',
      legalName: 'Oxy Platforms, Inc.',
      url: 'https://oxy.so/',
    });
    expect(nilo).toMatchObject({
      '@type': ['Organization', 'Brand'],
      ...niloRef,
      alternateName: 'Nilo by Oxy',
      parentOrganization: oxyRef,
      sameAs: ['https://github.com/OxyHQ/Nilo', 'https://oxy.so/apps/nilo/'],
    });
    expect(website.publisher).toEqual(niloRef);
    expect(app.publisher).toEqual(oxyRef);
    expect(app.brand).toEqual(niloRef);
    const logo = Bun.file(`${import.meta.dir}/../apps/app/public/icon-512.png`);
    const header = new DataView(await logo.slice(16, 24).arrayBuffer());
    expect(nilo.logo.url).toBe('https://nilo.so/icon-512.png');
    expect([header.getUint32(0), header.getUint32(4)]).toEqual([512, 512]);
  });

  test('a query string gets the canonical address and nothing else', async () => {
    expect(await (await get('/?open=page')).text()).toBe(
      document.replace('</head>', '<link rel="canonical" href="https://nilo.so/"></head>'),
    );
  });

  test('is what the sitemap lists and robots.txt points to', async () => {
    const file = (name: string) => Bun.file(`${import.meta.dir}/../apps/app/public/${name}`).text();
    expect(await file('sitemap.xml')).toMatch(
      /<loc>https:\/\/nilo\.so\/<\/loc>\s*<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/,
    );
    expect(await file('robots.txt')).toContain('Sitemap: https://nilo.so/sitemap.xml');
  });

  test('robots.txt states one policy per crawler, with Google-Extended allowed', async () => {
    const robots = await Bun.file(`${import.meta.dir}/../apps/app/public/robots.txt`).text();
    const agents = [...robots.matchAll(/^User-agent: (.*)$/gm)].map((match) => match[1]);
    expect(agents).toEqual([...new Set(agents)]);
    expect(robots).toContain(
      'User-agent: *\nContent-Signal: search=yes,ai-train=no,use=reference\nAllow: /\n',
    );
    expect(robots).toContain('User-agent: Google-Extended\nAllow: /\n');
    expect(robots).toContain('User-agent: GPTBot\nDisallow: /\n');
    expect(agents).not.toContain('Baiduspider');
    expect(agents).not.toContain('PetalBot');
  });
});

describe('published pages', () => {
  const page = (over: Record<string, unknown> = {}) => ({
    page: { id: 'p', title: 'Plan <b>2027</b>', cover: 'https://img.example/c.png' },
    blocks: [
      {
        id: 'a',
        parentBlockId: null,
        type: 'paragraph',
        content: { text: 'Hola <script>alert(1)</script> mundo' },
        order: 1,
      },
    ],
    site: { slug: 'plan', allowIndexing: true },
    ...over,
  });
  const realFetch = globalThis.fetch;
  let asked: string[] = [];
  const answer = (status: number, body: unknown) => {
    asked = [];
    globalThis.fetch = (async (input: string | URL) => {
      asked.push(String(input));
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch;
  };
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  const visit = async (path: string, env: Record<string, unknown> = {}) => {
    const worker = (await import(entry)).default;
    return worker.fetch(new Request(`https://nilo.so${path}`), {
      API_URL: 'https://api.example.test',
      ASSETS: assets,
      ...env,
    });
  };

  test('fills in the title, summary, card and text for readers without script', async () => {
    answer(200, page());
    const result = await visit('/pub/plan');
    const html = await result.text();
    expect(asked).toEqual(['https://api.example.test/public/pages/plan']);
    expect(html).toContain('<title>Plan &lt;b&gt;2027&lt;/b&gt;</title>');
    expect(html).toContain('<meta property="og:title" content="Plan &lt;b&gt;2027&lt;/b&gt;">');
    expect(html).toContain(
      '<meta name="description" content="Hola &lt;script&gt;alert(1)&lt;/script&gt; mundo">',
    );
    expect(html).toContain('<meta property="og:image" content="https://img.example/c.png">');
    expect(html).not.toContain('og-image-editorial.jpg');
    expect(html).toContain('<link rel="canonical" href="https://nilo.so/pub/plan">');
    expect(html).toContain('<div id="root"><article><h1>Plan &lt;b&gt;2027&lt;/b&gt;</h1><p>Hola');
    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('noindex');
    expect(result.headers.get('X-Robots-Tag')).toBeNull();
  });

  test('keeps a page its owner did not open to search engines out of them', async () => {
    answer(200, page({ site: { slug: 'plan', allowIndexing: false } }));
    const result = await visit('/pub/plan/0190a3c4-5d6e-7f80-9a1b-2c3d4e5f6a7b');
    expect(asked).toEqual([
      'https://api.example.test/public/pages/plan/0190a3c4-5d6e-7f80-9a1b-2c3d4e5f6a7b',
    ]);
    expect(await result.text()).toContain('<meta name="robots" content="noindex, nofollow">');
    expect(result.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
  });

  test('reads a canvas page top to bottom, then left to right', async () => {
    const note = (id: string, x: number, y: number, text: string) => [
      { id, parentBlockId: null, type: 'canvas_note', content: { x, y }, order: 1 },
      { id: `${id}-p`, parentBlockId: id, type: 'paragraph', content: { text }, order: 1 },
    ];
    answer(200, page({ blocks: [...note('b', 0, 500, 'Second'), ...note('a', 0, 0, 'First')] }));
    const html = await (await visit('/pub/plan')).text();
    expect(html.indexOf('First')).toBeLessThan(html.indexOf('Second'));
    expect(html).toContain('<meta name="description" content="First Second">');
  });

  test('serves the app unchanged when the page is not published', async () => {
    answer(404, { error: 'This page is not published' });
    const result = await visit('/pub/gone');
    expect(await result.text()).toContain('<title>Nilo</title>');
  });

  test('asks nothing without an API origin, or for a malformed page id', async () => {
    answer(200, page());
    expect(await (await visit('/pub/plan', { API_URL: undefined })).text()).toContain(
      '<title>Nilo</title>',
    );
    expect(await (await visit('/pub/plan/not-an-id')).text()).toContain('<title>Nilo</title>');
    expect(asked).toEqual([]);
  });
});
