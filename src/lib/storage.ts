/** Whether a storage error says the storage is full (browsers name it differently). */
export function isQuotaError(e: unknown): boolean {
  return (
    e instanceof DOMException &&
    (e.name === 'QuotaExceededError' || e.name === 'NS_ERROR_DOM_QUOTA_REACHED' || e.code === 22 || e.code === 1014)
  );
}

/**
 * localStorage, or null where it cannot be used (disabled, blocked). Storage that is full is still
 * used: what is saved can be read, and saving reports its failure (Store.onError) rather than
 * silently keeping everything in memory.
 */
export function getStorage(): Storage | null {
  const probe = '__nirvana_probe__';
  let s: Storage;
  try {
    s = globalThis.localStorage;
    s.getItem(probe);
  } catch {
    return null;
  }
  try {
    s.setItem(probe, '1');
    s.removeItem(probe);
    return s;
  } catch (e) {
    return isQuotaError(e) ? s : null;
  }
}

const storage = typeof window === 'undefined' ? null : getStorage();

export function readPref(key: string): string | null {
  try {
    return storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function writePref(key: string, value: string | null): void {
  try {
    if (value === null) storage?.removeItem(key);
    else storage?.setItem(key, value);
  } catch {
    /* ignore quota / privacy errors */
  }
}

export function readJson<T>(key: string): T | null {
  const raw = readPref(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function writeJson(key: string, value: unknown): void {
  writePref(key, value === null || value === undefined ? null : JSON.stringify(value));
}

export { storage };
