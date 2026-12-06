import type { Lang } from '../i18n/langs';
import { en } from './en';
import { ja } from './ja';
import { ko } from './ko';
import type { Content } from './types';
import { vi } from './vi';
import { zh } from './zh';

export const CONTENT: Record<Lang, Content> = { ja, en, zh, ko, vi };
export type { Content };
