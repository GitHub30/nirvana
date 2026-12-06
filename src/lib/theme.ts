import { PREF_THEME } from './config';
import { readPref, writePref } from './storage';

export type ThemePref = 'system' | 'light' | 'dark';

export const THEME_COLORS = { light: '#f6f2ea', dark: '#141210' } as const;

export function getThemePref(): ThemePref {
  const v = readPref(PREF_THEME);
  return v === 'light' || v === 'dark' ? v : 'system';
}

export function systemPrefersDark(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches;
}

export function effectiveTheme(pref: ThemePref): 'light' | 'dark' {
  return pref === 'system' ? (systemPrefersDark() ? 'dark' : 'light') : pref;
}

export function applyTheme(pref: ThemePref): void {
  const root = document.documentElement;
  if (pref === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', pref);
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    const scheme = meta.media.includes('dark') ? 'dark' : 'light';
    meta.content = THEME_COLORS[pref === 'system' ? scheme : pref];
  }
}

export function setThemePref(pref: ThemePref): void {
  writePref(PREF_THEME, pref === 'system' ? null : pref);
  applyTheme(pref);
}

export function nextTheme(pref: ThemePref): ThemePref {
  return pref === 'system' ? 'light' : pref === 'light' ? 'dark' : 'system';
}
