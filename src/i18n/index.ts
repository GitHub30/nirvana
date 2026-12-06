import { en } from './en';
import { ja } from './ja';
import { ko } from './ko';
import type { Lang } from './langs';
import type { Dict, Plural } from './types';
import { vi } from './vi';
import { zh } from './zh';

export const DICTS: Record<Lang, Dict> = { ja, en, zh, ko, vi };

export const DEFAULT_ITEM_KEYS = Object.keys(ja.defaults);

/** Replaces {name} placeholders. */
export function fmt(template: string, params: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (m, k: string) => (k in params ? String(params[k]) : m));
}

const pluralRules = new Map<string, Intl.PluralRules>();

/** A {n} message in the form the language uses for n ("1 day", "2 days"). */
export function fmtCount(locale: string, message: Plural, n: number): string {
  if (typeof message === 'string') return fmt(message, { n });
  let rules = pluralRules.get(locale);
  if (!rules) pluralRules.set(locale, (rules = new Intl.PluralRules(locale)));
  return fmt(message[rules.select(n)] ?? message.other, { n });
}

export type { Dict, Lang, Plural };
