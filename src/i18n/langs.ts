export type Lang = 'ja' | 'en' | 'zh' | 'ko' | 'vi';

export interface LangMeta {
  code: Lang;
  /** BCP 47 tag used for <html lang> and hreflang */
  tag: string;
  /** Intl locale */
  locale: string;
  /** Open Graph locale */
  og: string;
  /** Native language name */
  native: string;
  /** flag-icons code */
  flag: string;
  /** path segment below BASE ('' for the default language) */
  dir: string;
  /** first day of the week in calendars */
  weekStart: 0 | 1;
  /** Google Identity Services locale */
  gsi: string;
}

export const LANGS: readonly LangMeta[] = [
  { code: 'ja', tag: 'ja', locale: 'ja-JP', og: 'ja_JP', native: '日本語', flag: 'jp', dir: '', weekStart: 0, gsi: 'ja' },
  { code: 'en', tag: 'en', locale: 'en-US', og: 'en_US', native: 'English', flag: 'us', dir: 'en/', weekStart: 0, gsi: 'en' },
  { code: 'zh', tag: 'zh-CN', locale: 'zh-CN', og: 'zh_CN', native: '简体中文', flag: 'cn', dir: 'zh/', weekStart: 1, gsi: 'zh_CN' },
  { code: 'ko', tag: 'ko', locale: 'ko-KR', og: 'ko_KR', native: '한국어', flag: 'kr', dir: 'ko/', weekStart: 0, gsi: 'ko' },
  { code: 'vi', tag: 'vi', locale: 'vi-VN', og: 'vi_VN', native: 'Tiếng Việt', flag: 'vn', dir: 'vi/', weekStart: 1, gsi: 'vi' },
];

export const DEFAULT_LANG: Lang = 'ja';
export const BASE = '/nirvana/';
export const SITE_ORIGIN = 'https://github30.github.io';
export const SITE_URL = SITE_ORIGIN + BASE;

export function langMeta(code: Lang): LangMeta {
  return LANGS.find((l) => l.code === code) ?? LANGS[0]!;
}

export function isLang(v: unknown): v is Lang {
  return typeof v === 'string' && LANGS.some((l) => l.code === v);
}

/** Path of the page for a language, e.g. /nirvana/en/ */
export function langPath(code: Lang): string {
  return BASE + langMeta(code).dir;
}

export function langFromTag(tag: string | null | undefined): Lang {
  const t = (tag ?? '').toLowerCase();
  const hit = LANGS.find((l) => t === l.tag.toLowerCase() || t.split('-')[0] === l.code);
  return hit?.code ?? DEFAULT_LANG;
}

export function flagSrc(meta: LangMeta): string {
  return `${BASE}flags/${meta.flag}.svg`;
}
