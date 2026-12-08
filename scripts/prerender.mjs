// Post-build step: turns the Vite client build into one static, prerendered page per language
// and generates manifests, sitemap, robots.txt, llms.txt, 404 page and the service worker.
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const ssrDir = join(root, 'dist-ssr');
const BASE = '/nirvana/';

const template = await readFile(join(dist, 'index.html'), 'utf8');
const scripts = [...template.matchAll(/<script type="module"[^>]*src="([^"]+)"/g)].map((m) => m[1]);
const cssHrefs = [...template.matchAll(/<link rel="stylesheet"[^>]*href="([^"]+)"/g)].map((m) => m[1]);
if (!scripts.length) throw new Error('no module script found in dist/index.html');

let css = '';
for (const href of cssHrefs) {
  const file = join(dist, href.replace(BASE, ''));
  css += (await readFile(file, 'utf8')).trim();
  await rm(file);
}
css = css.replace(/\/\*# sourceMappingURL=.*?\*\//g, '');

const ssr = await import(pathToFileURL(join(ssrDir, 'entry-server.js')).href);
const buildDate = new Date().toISOString().slice(0, 10);
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const version = process.env.APP_VERSION || pkg.version;
const assets = { scripts, css, buildDate, version };

const out = async (path, content) => {
  const file = join(dist, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content);
};

for (const { code, dir } of ssr.langs) {
  await out(join(dir, 'index.html'), ssr.renderPage(code, assets));
  await out(`manifest-${code}.webmanifest`, ssr.renderManifest(code));
}
await out('404.html', ssr.render404(assets));
await out('sitemap.xml', ssr.renderSitemap(buildDate));
await out('robots.txt', ssr.renderRobots());
await out('llms.txt', ssr.renderLlms(buildDate));
await out('llms-full.txt', ssr.renderLlmsFull(buildDate));

// ---------------------------------------------------------------- service worker
async function walk(dir) {
  const files = [];
  for (const name of await readdir(dir)) {
    const p = join(dir, name);
    if ((await stat(p)).isDirectory()) files.push(...(await walk(p)));
    else files.push(p);
  }
  return files;
}

const all = (await walk(dist)).map((f) => relative(dist, f).split('\\').join('/'));
/** the Content-Type the service worker serves a cached copy with (never the one stored with it) */
const TYPES = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  webmanifest: 'application/manifest+json',
  txt: 'text/plain; charset=utf-8',
};
/** what the service worker caches for offline use: path → [the SHA-256 it checks before serving a copy, Content-Type] */
const precache = {};
for (const f of all
  .filter((f) => !/^(og|screenshots|article)\//.test(f))
  .filter((f) => !/(^|\/)(404\.html|sw\.js|sitemap\.xml|robots\.txt|llms(-full)?\.txt)$/.test(f))
  .filter((f) => !/\.(map|md)$/.test(f))
  .sort()) {
  const type = TYPES[f.slice(f.lastIndexOf('.') + 1)];
  if (!type) throw new Error(`no Content-Type for ${f}: add it to TYPES in scripts/prerender.mjs`);
  const sha = createHash('sha256')
    .update(await readFile(join(dist, f)))
    .digest('base64');
  precache[BASE + f.replace(/(^|\/)index\.html$/, '$1')] = [sha, type];
}

const hash = createHash('sha256');
for (const f of all.filter((x) => x !== 'sw.js').sort()) hash.update(f).update(await readFile(join(dist, f)));
const cacheVersion = hash.digest('hex').slice(0, 12);

const swTemplate = await readFile(join(root, 'scripts', 'sw.template.js'), 'utf8');
await out(
  'sw.js',
  swTemplate
    .replace('__VERSION__', cacheVersion)
    .replace('__BASE__', BASE)
    .replace('__PRECACHE__', JSON.stringify(precache)),
);

await rm(ssrDir, { recursive: true, force: true });
console.log(`prerendered ${ssr.langs.length} languages, precache ${Object.keys(precache).length} files, sw ${cacheVersion}`);
