import { hydrate, render } from 'preact';
import { App, type EarlyTick } from './App';
import { langFromTag } from './i18n/langs';
import { seedDefaults } from './lib/model';
import { storage } from './lib/storage';
import { Store } from './lib/store';
import './styles.css';

const lang = langFromTag(document.documentElement.lang);
const store = new Store(storage);
store.load();
seedDefaults(store);

const root = document.getElementById('app');
if (root) {
  // Boxes the visitor ticked on the prerendered page while this script loaded: the app records them.
  const earlyTicks: EarlyTick[] = [];
  for (const box of root.querySelectorAll<HTMLInputElement>('#panel-check .check-input:checked')) {
    const item = box.closest<HTMLElement>('li[data-id]');
    if (item?.dataset.id) earlyTicks.push({ id: item.dataset.id, text: item.querySelector('.item-text')?.textContent ?? '' });
  }
  // The page ships prerendered markup (default data) for a fast first paint and crawlers.
  // A first visit shows exactly that, so it is hydrated in place; with local data (or a
  // deep link to another view) the live app is rendered from scratch instead.
  const fresh = document.documentElement.classList.contains('returning') || new URLSearchParams(location.search).has('view');
  if (fresh) {
    root.replaceChildren();
    render(<App lang={lang} store={store} earlyTicks={earlyTicks} />, root);
  } else {
    hydrate(<App lang={lang} store={store} earlyTicks={earlyTicks} />, root);
  }
  document.documentElement.classList.remove('returning');
}

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  const sw = navigator.serviceWorker;
  // This page's entry script: its file name carries a hash of its content, so it names the build.
  const running = new URL(import.meta.url).pathname;
  // A new worker took over (after a deploy, or on the first visit). Pages come from the network first,
  // so this page usually runs that worker's build already: a reload is offered only when the worker
  // says its build does not have this script, i.e. this page (an older tab, or an offline copy) is behind.
  sw.addEventListener('controllerchange', () => {
    const worker = sw.controller;
    if (!worker) return;
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = (e) => {
      port1.close();
      if (e.data === false) window.dispatchEvent(new Event('nirvana:update'));
    };
    worker.postMessage({ type: 'built?', path: running }, [port2]);
  });
  const register = () => {
    navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`, { scope: import.meta.env.BASE_URL }).catch(() => {});
  };
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });
}
