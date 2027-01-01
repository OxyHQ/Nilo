/**
 * What the Worker writes into the app's one `index.html` for the home page: the
 * head a search engine and a link preview read, and the words readable before
 * (and without) the app. The export is a single page (`web.output: "single"`),
 * so it carries none of this itself. The words are the ones the app shows
 * someone signed out (`lib/i18n/locales/en/about.json`), and their facts come
 * from the README and `docs/`: change them there first.
 */
import { escapeHtml } from '@oxy.so/nilo-contracts';
import about from '../lib/i18n/locales/en/about.json';
import {
  HEALTH_PRIVACY_URL,
  MENTION_URL,
  OXY_URL,
  PRIVACY_URL,
  SOURCE_URL,
  TERMS_URL,
} from '../lib/public-links';

export const HOME_URL = 'https://nilo.so/';
export const HOME_TITLE = 'Nilo by Oxy — Workspace for docs, databases and AI';
const DESCRIPTION =
  'Nilo by Oxy is a workspace for documents, databases and AI. Write docs, organize information in databases and use AI in the same workspace.';
const IMAGE = 'https://nilo.so/og-image-editorial.jpg?v=87e5b53eaa';
const IMAGE_ALT = 'Two people pass a sheet of paper in front of the large orange Nilo logo.';

const meta = (attribute, name, content) =>
  `<meta ${attribute}="${name}" content="${escapeHtml(content)}">`;

export const CANONICAL = `<link rel="canonical" href="${HOME_URL}">`;

const OXY = { '@id': 'https://oxy.so/#organization' };
const NILO = { '@id': `${HOME_URL}#organization` };
const JSON_LD = {
  '@context': 'https://schema.org',
  '@graph': [
    {
      '@type': 'Organization',
      ...OXY,
      name: 'Oxy',
      legalName: 'Oxy Platforms, Inc.',
      url: OXY_URL,
    },
    {
      '@type': ['Organization', 'Brand'],
      ...NILO,
      name: 'Nilo',
      alternateName: 'Nilo by Oxy',
      url: HOME_URL,
      logo: { '@type': 'ImageObject', url: `${HOME_URL}icon-512.png`, width: 512, height: 512 },
      description: DESCRIPTION,
      parentOrganization: OXY,
      sameAs: [SOURCE_URL, `${OXY_URL}apps/nilo/`],
    },
    {
      '@type': 'WebSite',
      '@id': `${HOME_URL}#website`,
      name: 'Nilo',
      url: HOME_URL,
      inLanguage: 'en',
      publisher: NILO,
    },
    {
      '@type': 'SoftwareApplication',
      '@id': `${HOME_URL}#app`,
      name: 'Nilo',
      url: HOME_URL,
      applicationCategory: 'BusinessApplication',
      operatingSystem: 'Web',
      publisher: OXY,
      brand: NILO,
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
#static-home footer{margin-top:40px;padding-top:16px;border-top:1px solid}
#static-home a{color:inherit}
</style>${[
  `<h1>${escapeHtml(about.title)}</h1>`,
  `<p>${escapeHtml(about.intro)}</p>`,
  ...Object.values(about.sections).map(
    ({ heading, body }) => `<h2>${escapeHtml(heading)}</h2><p>${escapeHtml(body)}</p>`,
  ),
  `<footer><p>${escapeHtml(about.footer.madeBy)} <a href="${OXY_URL}">Oxy</a>.</p><p>${[
    [about.footer.privacy, PRIVACY_URL],
    [about.footer.healthPrivacy, HEALTH_PRIVACY_URL],
    [about.footer.terms, TERMS_URL],
    [about.footer.source, SOURCE_URL],
    [about.footer.mention, MENTION_URL],
  ]
    .map(([label, href]) => `<a href="${href}">${escapeHtml(label)}</a>`)
    .join(' · ')}</p></footer>`,
].join(
  '',
)}</main><script>if(location.pathname!=='/')document.getElementById('static-home').remove()</script>`;
