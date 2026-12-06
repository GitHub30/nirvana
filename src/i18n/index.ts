import { en } from './en';
import { ja } from './ja';
import { ko } from './ko';
import type { Lang } from './langs';
import type { Dict } from './types';
import { vi } from './vi';
import { zh } from './zh';

export const DICTS: Record<Lang, Dict> = { ja, en, zh, ko, vi };

export const DEFAULT_ITEM_KEYS = Object.keys(ja.defaults);

/** Replaces {name} placeholders. */
export function fmt(template: string, params: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (m, k: string) => (k in params ? String(params[k]) : m));
}

export type { Dict, Lang };
