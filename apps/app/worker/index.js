/**
 * Nilo web Worker -- serves the Expo web export: real pages, real files, real
 * 404s.
 *
 * The export is one `index.html`, and the asset server answers a miss with a
 * 404 (`not_found_handling = "none"`). What a miss means is decided here: an
 * address the app has a screen for (`app-routes.generated.json`) is the app's
 * page with a 200, any other address is the same page with a 404, and a missing
 * file (a stale hashed bundle) is never answered with HTML.
 *
 * `run_worker_first = true` in wrangler.toml means this runs for every request.
 * `public/_headers` sets the asset files' caching headers.
 *
 * It must keep running as a Worker script rather than becoming Pages Advanced
 * Mode again: `public/_worker.js` was only ever loaded by Pages.
 */

import {
  blocksToHtmlBody,
  blocksToText,
  blocksToTree,
  escapeHtml,
  inReadingOrder,
  isEntityId,
} from '@oxy.so/nilo-contracts';
import patterns from './app-routes.generated.json';
import { CANONICAL, HOME_BODY, HOME_HEAD, HOME_TITLE } from './document.js';

/** Expo Router's own matchers for `app/` (`scripts/generate-app-routes.mjs`). */
const APP_ROUTES = patterns.map((pattern) => new RegExp(pattern));

/** `/pub/<slug>` and `/pub/<slug>/<pageId>`: a published page and its subpages. */
const PUBLISHED = /^\/pub\/([a-z0-9-]{1,120})(?:\/([^/]+))?\/?$/;

const meta = (attribute, name, content) =>
  `<meta ${attribute}="${name}" content="${escapeHtml(content)}">`;
/**
 * A published page as the API serves it to anyone, or null: no API origin
 * configured, an unpublished page, or no answer in time. Kept at the edge for
 * a minute, so readers do not each reach the API.
 */
async function readPublishedPage(env, slug, pageId) {
  let origin;
  try {
    origin = new URL(env.API_URL ?? '');
  } catch {
    return null;
  }
  if (origin.protocol !== 'https:' && origin.hostname !== '127.0.0.1') return null;
  const path = `/public/pages/${slug}${pageId ? `/${pageId}` : ''}`;
  try {
    const res = await fetch(new URL(path, origin), {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(3000),
      cf: { cacheTtl: 60, cacheEverything: true },
    });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

/**
 * The app's page, with what a reader who runs no script needs: the published
 * page's title and summary for search engines and link previews, and its text
 * inside the root the app replaces once it starts.
 */
function withPublishedPage(response, data, url) {
  const title = data.page?.title?.trim() || 'Untitled';
  const tree = inReadingOrder(blocksToTree(data.blocks ?? []));
  const description = blocksToText(tree, 160);
  const canonical = `${url.origin}${url.pathname.replace(/\/$/, '')}`;
  const cover =
    typeof data.page?.cover === 'string' && /^https:\/\//.test(data.page.cover)
      ? data.page.cover
      : null;
  const indexable = data.site?.allowIndexing === true;
  const head = [
    meta('name', 'description', description),
    meta('property', 'og:type', 'article'),
    meta('property', 'og:title', title),
    meta('property', 'og:description', description),
    meta('property', 'og:url', canonical),
    ...(cover ? [meta('property', 'og:image', cover)] : []),
    meta('name', 'twitter:card', cover ? 'summary_large_image' : 'summary'),
    meta('name', 'twitter:title', title),
    meta('name', 'twitter:description', description),
    `<link rel="canonical" href="${escapeHtml(canonical)}">`,
    ...(indexable ? [] : [meta('name', 'robots', 'noindex, nofollow')]),
  ].join('');
  const article = `<article><h1>${escapeHtml(title)}</h1>${blocksToHtmlBody(tree)}</article>`;
  const rewritten = new HTMLRewriter()
    .on('title', { element: (el) => el.setInnerContent(title) })
    .on('head', { element: (el) => el.append(head, { html: true }) })
    .on('div#root', { element: (el) => el.prepend(article, { html: true }) })
    .transform(response);
  const headers = new Headers(rewritten.headers);
  if (!indexable) headers.set('X-Robots-Tag', 'noindex, nofollow');
  return new Response(rewritten.body, { status: rewritten.status, headers });
}

const STATIC_EXTENSIONS = new Set([
  '.css',
  '.js',
  '.mjs',
  '.json',
  '.map',
  '.wasm',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.svg',
  '.ico',
  '.webp',
  '.avif',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.mp3',
  '.mp4',
  '.webm',
  '.ogg',
  '.wav',
  '.pdf',
  '.xml',
  '.txt',
]);

function getExtension(pathname) {
  const lastDot = pathname.lastIndexOf('.');
  return lastDot === -1 ? '' : pathname.slice(lastDot).toLowerCase();
}

/** The home page: the app's page with its head and, on the bare `/`, its words. */
function withHomePage(response, url) {
  const rewriter = new HTMLRewriter();
  if (url.search) {
    rewriter.on('head', { element: (head) => head.append(CANONICAL, { html: true }) });
  } else {
    rewriter
      .on('title', { element: (el) => el.setInnerContent(HOME_TITLE) })
      .on('head', { element: (head) => head.append(HOME_HEAD, { html: true }) })
      .on('div#root', { element: (root) => root.prepend(HOME_BODY, { html: true }) });
  }
  return rewriter.transform(response);
}

/** A published page filled in for readers without script, or the app's page as it is. */
async function withPublished(response, env, url, [, slug, pageId]) {
  if (pageId !== undefined && !isEntityId(pageId)) return response;
  const data = await readPublishedPage(env, slug, pageId);
  return data ? withPublishedPage(response, data, url) : response;
}

/**
 * The app's page at this address. Only the home page and published pages are
 * for search engines. An address with no screen is a 404 that still carries the
 * app, so it draws its own not-found screen.
 */
async function page(request, env, url) {
  const shell = await env.ASSETS.fetch(new Request(new URL('/', url)));
  if (!shell.ok) return shell;

  const found = APP_ROUTES.some((route) => route.test(url.pathname));
  const published = PUBLISHED.exec(url.pathname);
  const headers = new Headers(shell.headers);
  // The asset's validators describe the file, not what is written into it here.
  headers.delete('etag');
  headers.delete('content-length');
  if (!found) headers.set('Cache-Control', 'no-store');
  if (url.pathname !== '/' && !published) headers.set('X-Robots-Tag', 'noindex, nofollow');

  let response = new Response(shell.body, { status: found ? 200 : 404, headers });
  if (url.pathname === '/') response = withHomePage(response, url);
  else if (published) response = await withPublished(response, env, url, published);
  return request.method === 'HEAD' ? new Response(null, response) : response;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const isRead = request.method === 'GET' || request.method === 'HEAD';
    if (isRead && url.pathname === '/') return page(request, env, url);

    const response = await env.ASSETS.fetch(request);
    if (!isRead || response.status !== 404) return response;

    // A file this deploy does not have (an old tab asking for the last
    // release's bundle) says so, never with HTML.
    if (
      STATIC_EXTENSIONS.has(getExtension(url.pathname)) ||
      url.pathname.startsWith('/.well-known/')
    ) {
      return new Response('Not Found', {
        status: 404,
        headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }
    return page(request, env, url);
  },
};
