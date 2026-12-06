/** localStorage access that never throws (private mode, disabled storage, quota). */
export function getStorage(): Storage | null {
  try {
    const s = globalThis.localStorage;
    const probe = '__nirvana_probe__';
    s.setItem(probe, '1');
    s.removeItem(probe);
    return s;
  } catch {
    return null;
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
