import { createHash } from 'node:crypto';
import { CONTENT } from '../content';
import { DICTS } from '../i18n';
import { BASE, type Lang, langMeta, LANGS, langPath, SITE_ORIGIN, SITE_URL } from '../i18n/langs';
import { API_BASE, REPO_URL } from '../lib/config';
import { THEME_COLORS } from '../lib/theme';

export interface BuildAssets {
  /** module script URLs (absolute paths) */
  scripts: string[];
  /** CSS to inline */
  css: string;
  buildDate: string;
  version: string;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const sha256 = (s: string) => `'sha256-${createHash('sha256').update(s, 'utf8').digest('base64')}'`;

export const pageUrl = (lang: Lang) => SITE_ORIGIN + langPath(lang);
export const ogImageUrl = (lang: Lang) => `${SITE_URL}og/og-${lang}.png`;
export const manifestPath = (lang: Lang) => `${BASE}manifest-${lang}.webmanifest`;

/**
 * Runs before first paint: honours a saved language (root page / PWA launch),
 * applies the saved theme and hides prerendered defaults for returning visitors.
 * A language page opened from a link on another page of this site (footer, 404 page) was chosen
 * explicitly: it replaces the saved language, as the language menu does, instead of being sent back
 * to it. Reloads and back/forward never change the saved language.
 * Both rules apply only to a page shown at its own address: offline, the service worker can show the
 * start page in place of a language page whose copy is missing, and that must neither replace the
 * saved language nor "redirect" to the address it is already at (which reloaded it endlessly).
 */
export function bootScript(): string {
  const paths = Object.fromEntries(LANGS.map((l) => [l.code, langPath(l.code)]));
  return (
    `(function(){var d=document.documentElement,s=null;try{s=window.localStorage}catch(e){}` +
    `function g(k){try{return s&&s.getItem(k)}catch(e){return null}}` +
    `var P=${JSON.stringify(paths)},p=g("nirvana:lang"),c=d.getAttribute("data-lang"),q=location.search;` +
    `var n=performance.getEntriesByType&&performance.getEntriesByType("navigation")[0];` +
    `if(p&&p!==c&&P[c]===location.pathname&&(!n||n.type==="navigate")&&document.referrer.indexOf(location.origin+${JSON.stringify(BASE)})===0)` +
    `{try{s.setItem("nirvana:lang",c)}catch(e){}p=c}` +
    `if(p&&p!==c&&P[p]&&P[p]!==location.pathname&&(c==="ja"||/[?&]source=pwa/.test(q))){location.replace(P[p]+q+location.hash);return}` +
    `var t=g("nirvana:theme"),C=${JSON.stringify(THEME_COLORS)};` +
    `if(t==="light"||t==="dark"){d.setAttribute("data-theme",t);` +
    `document.querySelectorAll('meta[name="theme-color"]').forEach(function(m){m.content=C[t]})}` +
    `if(g("nirvana:v1:kv"))d.classList.add("returning")})();`
  );
}

// Scripts are locked to 'self', the inline boot script's hash and Google Identity Services.
// Styles allow 'unsafe-inline': GIS injects <style> elements and style attributes when it renders
// One Tap and the sign-in button, which no hash can cover (a hash would also disable 'unsafe-inline').
function csp(scriptHashes: string[]): string {
  const api = new URL(API_BASE).origin;
  return [
    "default-src 'self'",
    `script-src 'self' ${scriptHashes.join(' ')} https://accounts.google.com/gsi/client`,
    "style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style",
    "img-src 'self' data: blob: https://lh3.googleusercontent.com",
    `connect-src 'self' ${api} https://accounts.google.com/gsi/`,
    'frame-src https://accounts.google.com/gsi/',
    "font-src 'self'",
    "manifest-src 'self'",
    "worker-src 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; ');
}

function jsonLd(lang: Lang, assets: BuildAssets): string {
  const c = CONTENT[lang];
  const dict = DICTS[lang];
  const meta = langMeta(lang);
  const url = pageUrl(lang);
  const og = ogImageUrl(lang);
  const graph = [
    {
      '@type': 'WebSite',
      '@id': `${SITE_URL}#website`,
      url: SITE_URL,
      name: '涅槃 Nirvana',
      alternateName: ['涅槃', 'Nirvana', '열반', 'Niết Bàn'],
      inLanguage: LANGS.map((l) => l.tag),
    },
    {
      '@type': 'WebPage',
      '@id': `${url}#webpage`,
      url,
      name: c.title,
      description: c.description,
      inLanguage: meta.tag,
      isPartOf: { '@id': `${SITE_URL}#website` },
      about: { '@id': `${url}#eightfold-path` },
      mainEntity: { '@id': `${url}#app` },
      primaryImageOfPage: { '@id': `${url}#ogimage` },
      dateModified: assets.buildDate,
    },
    {
      '@type': 'ImageObject',
      '@id': `${url}#ogimage`,
      url: og,
      contentUrl: og,
      width: 1200,
      height: 630,
      caption: c.ogImageAlt,
    },
    {
      '@type': 'WebApplication',
      '@id': `${url}#app`,
      name: dict.appName,
      alternateName: c.title,
      url,
      description: c.description,
      applicationCategory: 'LifestyleApplication',
      applicationSubCategory: 'Habit tracker',
      operatingSystem: 'Any (web browser)',
      browserRequirements: 'Requires JavaScript. Installable PWA that works offline.',
      inLanguage: LANGS.map((l) => l.tag),
      isAccessibleForFree: true,
      offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
      featureList: c.features,
      image: og,
      screenshot: `${SITE_URL}screenshots/${lang}-narrow.png`,
      softwareVersion: assets.version,
      dateModified: assets.buildDate,
      author: { '@type': 'Person', name: 'GitHub30', url: 'https://github.com/GitHub30' },
      // No aggregateRating/review: there are no real user ratings, so (as Google requires one of them)
      // this is deliberately not eligible for the software-app rich result.
    },
    {
      // the source code (codeRepository belongs to SoftwareSourceCode, not to WebApplication)
      '@type': 'SoftwareSourceCode',
      '@id': REPO_URL,
      codeRepository: REPO_URL,
      programmingLanguage: 'TypeScript',
      runtimePlatform: 'Web browser',
      targetProduct: { '@id': `${url}#app` },
    },
    {
      '@type': 'DefinedTermSet',
      '@id': `${url}#eightfold-path`,
      name: c.path.name,
      description: c.path.intro,
      inLanguage: meta.tag,
      hasDefinedTerm: c.path.terms.map((t, i) => ({
        '@type': 'DefinedTerm',
        '@id': `${url}#term-${i + 1}`,
        name: t.name,
        alternateName: t.reading,
        description: t.desc,
        inDefinedTermSet: { '@id': `${url}#eightfold-path` },
      })),
    },
    {
      '@type': 'HowTo',
      '@id': `${url}#howto`,
      name: `${c.howto.heading} — ${dict.appName}`,
      inLanguage: meta.tag,
      step: c.howto.steps.map((s, i) => ({ '@type': 'HowToStep', position: i + 1, text: s })),
    },
    {
      '@type': 'FAQPage',
      '@id': `${url}#faq`,
      inLanguage: meta.tag,
      mainEntity: c.faq.items.map((f) => ({
        '@type': 'Question',
        name: f.q,
        acceptedAnswer: { '@type': 'Answer', text: f.a },
      })),
    },
  ];
  // "<" is escaped so the JSON can never close the script element
  return JSON.stringify({ '@context': 'https://schema.org', '@graph': graph }).replace(/</g, '\\u003c');
}

export function renderDocument(lang: Lang, appHtml: string, aboutHtml: string, assets: BuildAssets): string {
  const c = CONTENT[lang];
  const dict = DICTS[lang];
  const meta = langMeta(lang);
  const url = pageUrl(lang);
  const boot = bootScript();
  const policy = csp([sha256(boot)]);

  const alternates = [
    ...LANGS.map((l) => `<link rel="alternate" hreflang="${l.tag}" href="${pageUrl(l.code)}">`),
    `<link rel="alternate" hreflang="x-default" href="${pageUrl('ja')}">`,
  ].join('\n');

  const ogAlternates = LANGS.filter((l) => l.code !== lang)
    .map((l) => `<meta property="og:locale:alternate" content="${l.og}">`)
    .join('\n');

  return `<!doctype html>
<html lang="${meta.tag}" data-lang="${lang}" dir="ltr">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${esc(policy)}">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${esc(c.title)}</title>
<meta name="description" content="${esc(c.description)}">
<meta name="keywords" content="${esc(c.keywords)}">
<meta name="author" content="GitHub30">
<meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1">
<link rel="canonical" href="${url}">
${alternates}
<meta name="application-name" content="${esc(dict.appName)}">
<meta name="apple-mobile-web-app-title" content="${esc(dict.appName)}">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="format-detection" content="telephone=no">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="${THEME_COLORS.light}">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="${THEME_COLORS.dark}">
<link rel="manifest" href="${manifestPath(lang)}">
<link rel="icon" href="${BASE}favicon.svg" type="image/svg+xml">
<link rel="icon" href="${BASE}favicon-32.png" sizes="32x32" type="image/png">
<link rel="apple-touch-icon" href="${BASE}icons/apple-touch-icon.png">
<link rel="alternate" type="text/plain" href="${SITE_URL}llms.txt" title="llms.txt">
<meta property="og:type" content="website">
<meta property="og:site_name" content="${esc(dict.appName)}">
<meta property="og:title" content="${esc(c.title)}">
<meta property="og:description" content="${esc(c.description)}">
<meta property="og:url" content="${url}">
<meta property="og:image" content="${ogImageUrl(lang)}">
<meta property="og:image:type" content="image/png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${esc(c.ogImageAlt)}">
<meta property="og:locale" content="${meta.og}">
${ogAlternates}
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(c.title)}">
<meta name="twitter:description" content="${esc(c.description)}">
<meta name="twitter:image" content="${ogImageUrl(lang)}">
<meta name="twitter:image:alt" content="${esc(c.ogImageAlt)}">
<script>${boot}</script>
<style>${assets.css}</style>
${assets.scripts.map((s) => `<script type="module" src="${s}"></script>`).join('\n')}
<script type="application/ld+json">${jsonLd(lang, assets)}</script>
</head>
<body>
<a class="skip-link" href="#main">${esc(dict.skipToContent)}</a>
<div id="app">${appHtml}</div>
${aboutHtml}
</body>
</html>
`;
}

export function renderManifest(lang: Lang): string {
  const c = CONTENT[lang];
  const dict = DICTS[lang];
  const meta = langMeta(lang);
  const start = langPath(lang);
  return JSON.stringify(
    {
      id: start,
      name: `${dict.appName} — ${dict.tagline}`,
      short_name: dict.appName,
      description: c.description,
      lang: meta.tag,
      dir: 'ltr',
      start_url: `${start}?source=pwa`,
      scope: BASE,
      display: 'fullscreen',
      display_override: ['fullscreen', 'standalone', 'minimal-ui'],
      orientation: 'any',
      background_color: THEME_COLORS.light,
      theme_color: THEME_COLORS.light,
      // dark splash and title bar where the browser supports per-scheme colours (others ignore it)
      color_scheme_dark: { background_color: THEME_COLORS.dark, theme_color: THEME_COLORS.dark },
      categories: ['lifestyle', 'health', 'productivity'],
      prefer_related_applications: false,
      icons: [
        { src: `${BASE}icons/icon-192.png`, sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: `${BASE}icons/icon-512.png`, sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: `${BASE}icons/icon-maskable-512.png`, sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        { src: `${BASE}favicon.svg`, sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
      ],
      screenshots: [
        { src: `${BASE}screenshots/${lang}-narrow.png`, sizes: '780x1688', type: 'image/png', form_factor: 'narrow', label: c.title },
        { src: `${BASE}screenshots/${lang}-wide.png`, sizes: '1280x800', type: 'image/png', form_factor: 'wide', label: c.title },
      ],
      shortcuts: [
        {
          name: dict.tabCheck,
          short_name: dict.tabCheck,
          url: `${start}?source=pwa`,
          icons: [{ src: `${BASE}icons/shortcut-check.png`, sizes: '96x96', type: 'image/png' }],
        },
        {
          name: dict.tabHistory,
          short_name: dict.tabHistory,
          url: `${start}?view=history&source=pwa`,
          icons: [{ src: `${BASE}icons/shortcut-history.png`, sizes: '96x96', type: 'image/png' }],
        },
      ],
    },
    null,
    2,
  );
}

export function renderSitemap(buildDate: string): string {
  const alt = LANGS.map((l) => `    <xhtml:link rel="alternate" hreflang="${l.tag}" href="${pageUrl(l.code)}"/>`)
    .concat(`    <xhtml:link rel="alternate" hreflang="x-default" href="${pageUrl('ja')}"/>`)
    .join('\n');
  const urls = LANGS.map(
    (l) => `  <url>
    <loc>${pageUrl(l.code)}</loc>
    <lastmod>${buildDate}</lastmod>
${alt}
  </url>`,
  ).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
${urls}
</urlset>
`;
}

export function renderRobots(): string {
  // Note: crawlers only read /robots.txt at the host root; this copy documents intent for the project path.
  return `# 涅槃 Nirvana — all crawlers, including AI / answer engines, are welcome.
User-agent: *
Allow: /

User-agent: GPTBot
User-agent: OAI-SearchBot
User-agent: ChatGPT-User
User-agent: ClaudeBot
User-agent: Claude-SearchBot
User-agent: Claude-User
User-agent: PerplexityBot
User-agent: Perplexity-User
User-agent: Google-Extended
User-agent: Applebot-Extended
User-agent: CCBot
User-agent: Amazonbot
User-agent: meta-externalagent
User-agent: DuckAssistBot
User-agent: MistralAI-User
Allow: /

Sitemap: ${SITE_URL}sitemap.xml
`;
}

export function renderLlms(buildDate: string): string {
  const en = CONTENT.en;
  const lines = [
    '# 涅槃 Nirvana',
    '',
    `> ${en.description}`,
    '',
    'Nirvana (涅槃, Japanese "nehan") is a free, privacy-friendly web app (installable PWA, works offline, full screen) for a daily reflection checklist of the Noble Eightfold Path (Right View, Right Intention, Right Speech, Right Action, Right Livelihood, Right Effort, Right Mindfulness, Right Concentration) plus personal habits. Items can be added, edited, deleted and reordered; past days can be reviewed on a calendar with completion rates, streaks and per-item statistics. Data stays in the browser; optional Google One Tap sign-in syncs it across devices via a Cloudflare Worker. Available in Japanese, English, Simplified Chinese, Korean and Vietnamese. No ads, no tracking, no account required.',
    '',
    '## App (one page per language)',
    '',
    ...LANGS.map((l) => `- [${l.native}](${pageUrl(l.code)}): ${CONTENT[l.code].title}`),
    '',
    '## For AI agents (WebMCP)',
    '',
    'In browsers that support WebMCP (`document.modelContext`), every app page registers tools that act on the user’s own checklist, stored in their browser:',
    '',
    '- `get_checklist`: the items for a day (default today) with ids and checked state',
    '- `set_item_checked`: check or uncheck an item (by id, text or title) for today or a past day',
    '- `add_item`, `rename_item`, `delete_item`: edit the list (a deletion can be undone in the app)',
    '- `get_stats`: current and best streak, average completion and per-item rates',
    '',
    '## Docs',
    '',
    `- [Full content for LLMs](${SITE_URL}llms-full.txt): About, Noble Eightfold Path glossary, how-to, FAQ and privacy policy in all five languages`,
    `- [Source code](${REPO_URL}): Preact + TypeScript app, Cloudflare Workers + D1 sync API`,
    '',
    '## Optional',
    '',
    `- [Sitemap](${SITE_URL}sitemap.xml): All language versions with hreflang alternates`,
    '',
    `Last updated: ${buildDate}`,
    '',
  ];
  return lines.join('\n');
}

export function renderLlmsFull(buildDate: string): string {
  const out: string[] = ['# 涅槃 Nirvana — full content', '', `Last updated: ${buildDate}`, ''];
  for (const l of LANGS) {
    const c = CONTENT[l.code];
    out.push(`## ${c.title} (${l.native})`, '', `URL: ${pageUrl(l.code)}`, '', `> ${c.description}`, '');
    out.push(`### ${c.about.heading}`, '', ...c.about.paragraphs.flatMap((p) => [p, '']));
    out.push(`### ${c.path.heading}`, '', c.path.intro, '');
    c.path.terms.forEach((t, i) => out.push(`${i + 1}. **${t.name}** (${t.reading}): ${t.desc}`));
    out.push('', `### ${c.howto.heading}`, '');
    c.howto.steps.forEach((s, i) => out.push(`${i + 1}. ${s}`));
    out.push('', `### ${c.faq.heading}`, '');
    c.faq.items.forEach((f) => out.push(`**Q: ${f.q}**`, '', `A: ${f.a}`, ''));
    out.push(`### ${c.privacy.heading}`, '', ...c.privacy.paragraphs.flatMap((p) => [p, '']));
    out.push('---', '');
  }
  return out.join('\n');
}

/** "Page not found" in each language of the site (the 404 page is the same for all of them). */
const NOT_FOUND: Record<Lang, string> = {
  ja: 'ページが見つかりません',
  en: 'Page not found',
  zh: '页面未找到',
  ko: '페이지를 찾을 수 없습니다',
  vi: 'Không tìm thấy trang',
};

export function render404(assets: BuildAssets): string {
  const policy = csp([]);
  const links = LANGS.map((l) => `<li><a href="${langPath(l.code)}" hreflang="${l.tag}" lang="${l.tag}">${esc(l.native)}</a></li>`).join('');
  // each part marked with its language, so it is read with the right voice (WCAG 3.1.2)
  const message = LANGS.map((l) => `<span lang="${l.tag}">${esc(NOT_FOUND[l.code])}</span>`).join(' / ');
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${esc(policy)}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>404 — 涅槃 Nirvana</title>
<link rel="icon" href="${BASE}favicon.svg" type="image/svg+xml">
<style>${assets.css}</style>
</head>
<body>
<main class="about" id="main">
<h1>404</h1>
<p>${message}</p>
<ul class="lang-links">${links}</ul>
</main>
</body>
</html>
`;
}
