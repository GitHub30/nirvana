import { renderToString } from 'preact-render-to-string';
import { App } from '../App';
import { type Lang, LANGS } from '../i18n/langs';
import { seedDefaults } from '../lib/model';
import { Store } from '../lib/store';
import { About } from './About';
import {
  type BuildAssets,
  render404,
  renderDocument,
  renderLlms,
  renderLlmsFull,
  renderManifest,
  renderRobots,
  renderSitemap,
} from './document';

export function renderPage(lang: Lang, assets: BuildAssets): string {
  const store = new Store(null);
  seedDefaults(store);
  const appHtml = renderToString(<App lang={lang} store={store} ssr />);
  const aboutHtml = renderToString(<About lang={lang} year={Number(assets.buildDate.slice(0, 4))} />);
  return renderDocument(lang, appHtml, aboutHtml, assets);
}

export const langs = LANGS.map((l) => ({ code: l.code, dir: l.dir }));
export { render404, renderLlms, renderLlmsFull, renderManifest, renderRobots, renderSitemap };
