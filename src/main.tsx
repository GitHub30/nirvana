import { hydrate, render } from 'preact';
import { App } from './App';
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
  // The page ships prerendered markup (default data) for a fast first paint and crawlers.
  // A first visit shows exactly that, so it is hydrated in place; with local data (or a
  // deep link to another view) the live app is rendered from scratch instead.
  const fresh = document.documentElement.classList.contains('returning') || new URLSearchParams(location.search).has('view');
  if (fresh) {
    root.replaceChildren();
    render(<App lang={lang} store={store} />, root);
  } else {
    hydrate(<App lang={lang} store={store} />, root);
  }
  document.documentElement.classList.remove('returning');
}

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController) window.dispatchEvent(new Event('nirvana:update'));
  });
  const register = () => {
    navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`, { scope: import.meta.env.BASE_URL }).catch(() => {});
  };
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });
}
