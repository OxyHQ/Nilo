/**
 * What the Worker writes into the app's one `index.html` for the home page: the
 * head a search engine and a link preview read, and the words readable before
 * (and without) the app. The export is a single page (`web.output: "single"`),
 * so it carries none of this itself. The words come from the README, `docs/`
 * and the app's own strings: change them there first.
 */
import { escapeHtml } from '@oxy.so/nilo-contracts';

export const HOME_URL = 'https://nilo.so/';
export const HOME_TITLE = 'Nilo — Workspace for docs, databases, and AI';
const DESCRIPTION = 'Nilo is your workspace for docs, databases, and AI.';
const IMAGE = 'https://nilo.so/og-image-editorial.jpg?v=87e5b53eaa';
const IMAGE_ALT = 'Two people pass a sheet of paper in front of the large orange Nilo logo.';

const meta = (attribute, name, content) =>
  `<meta ${attribute}="${name}" content="${escapeHtml(content)}">`;

export const CANONICAL = `<link rel="canonical" href="${HOME_URL}">`;

const ORGANIZATION = { '@id': 'https://oxy.so/#organization' };
const JSON_LD = {
  '@context': 'https://schema.org',
  '@graph': [
    { '@type': 'Organization', ...ORGANIZATION, name: 'Oxy', url: 'https://oxy.so/' },
    {
      '@type': 'WebSite',
      '@id': `${HOME_URL}#website`,
      name: 'Nilo',
      url: HOME_URL,
      description: DESCRIPTION,
      publisher: ORGANIZATION,
    },
    {
      '@type': 'SoftwareApplication',
      '@id': `${HOME_URL}#app`,
      name: 'Nilo',
      url: HOME_URL,
      description: DESCRIPTION,
      applicationCategory: 'BusinessApplication',
      operatingSystem: 'Web',
      publisher: ORGANIZATION,
    },
  ],
};

export const HOME_HEAD = [
  // Hide the prerender for JS users before the app mounts; noscript restores it
  // so crawlers that do not run JavaScript can still read the content.
  '<style id="seo-prerender-hide">#static-home{display:none!important}</style>',
  '<noscript><style>#static-home{display:block!important}</style></noscript>',
  meta('name', 'description', DESCRIPTION),
  CANONICAL,
  meta('property', 'og:site_name', 'Nilo'),
  meta('property', 'og:type', 'website'),
  meta('property', 'og:title', HOME_TITLE),
  meta('property', 'og:url', HOME_URL),
  meta('property', 'og:description', DESCRIPTION),
  meta('property', 'og:image', IMAGE),
  meta('property', 'og:image:type', 'image/jpeg'),
  meta('property', 'og:image:width', '1200'),
  meta('property', 'og:image:height', '630'),
  meta('property', 'og:image:alt', IMAGE_ALT),
  meta('name', 'twitter:card', 'summary_large_image'),
  meta('name', 'twitter:title', HOME_TITLE),
  meta('name', 'twitter:description', DESCRIPTION),
  meta('name', 'twitter:image', IMAGE),
  meta('name', 'twitter:image:alt', IMAGE_ALT),
  `<script type="application/ld+json">${JSON.stringify(JSON_LD)}</script>`,
].join('');

const SECTIONS = [
  [
    'Pages and real-time collaboration',
    'Pages are made of blocks and stay the same for everyone who has them open. When two people type in one block, both keep their words, and undo takes back only your own change. Pages kept on a device can be opened offline.',
  ],
  [
    'Typed databases',
    'A database has typed properties, and each of its rows is a page. Views filter, sort, group and lay out the rows as a table, board, gallery, list, calendar, timeline, form or chart. Formulas and rollups compute values from what the rows hold.',
  ],
  [
    'Comments and sharing',
    'Comment on pages, share them with members or guests as viewers, commenters or editors, and publish a page to the web. You choose whether search engines may list a published page.',
  ],
  [
    'AI actions on your text',
    'Improve the writing, fix spelling and grammar, make text shorter or longer, simplify, summarize or translate. The answer is shown first, and nothing changes until you choose to use it.',
  ],
  [
    'Search, history and export',
    'Search page titles and text, including quoted phrases. Editors can restore previous versions of a page. Export the pages you can open as Markdown or HTML files, with databases as tables.',
  ],
];

/**
 * Inside `#root`, so the app replaces it when it renders. The app's reset stops
 * the body scrolling, so this scrolls itself. The script removes it when the
 * service worker answers another address, offline, with this document.
 */
export const HOME_BODY = `<main id="static-home"><style>
#static-home{flex:1;overflow-y:auto;padding:48px 24px;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;line-height:1.6;background:#f9f3ea;color:#100e09}
#static-home>*{max-width:640px;margin-left:auto;margin-right:auto}
#static-home h1{font-size:34px;line-height:1.15}
#static-home h2{font-size:20px;margin-top:28px;margin-bottom:4px}
@media (prefers-color-scheme:dark){#static-home{background:#100e09;color:#f9f3ea}}
</style>${[
  `<h1>${escapeHtml(DESCRIPTION)}</h1>`,
  '<p>Nilo is Oxy’s cross-platform workspace for pages, blocks, typed databases, comments, sharing, and real-time collaboration. Sign in to start building your workspace.</p>',
  ...SECTIONS.map(([title, text]) => `<h2>${escapeHtml(title)}</h2><p>${escapeHtml(text)}</p>`),
].join(
  '',
)}</main><script>if(location.pathname!=='/')document.getElementById('static-home').remove()</script>`;
