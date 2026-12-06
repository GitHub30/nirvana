import { API_BASE, GOOGLE_CLIENT_ID, PREF_REVOKE, PREF_SESSION, PREF_SIGNED_OUT } from './config';
import { readJson, readPref, writeJson, writePref } from './storage';

export interface User {
  name: string;
  email?: string;
  picture?: string;
}

export interface Session {
  token: string;
  /** token expiry (ms since epoch) */
  exp: number;
  /** Google account id (pseudonymous); used to detect account switches */
  sub: string;
  user: User;
}

interface GsiCredentialResponse {
  credential?: string;
}

interface GsiId {
  initialize(config: Record<string, unknown>): void;
  prompt(): void;
  renderButton(parent: HTMLElement, options: Record<string, unknown>): void;
  disableAutoSelect(): void;
  cancel(): void;
}

declare global {
  interface Window {
    google?: { accounts?: { id?: GsiId } };
  }
}

const GSI_SRC = 'https://accounts.google.com/gsi/client';

let gsiPromise: Promise<GsiId> | null = null;
let initialized = false;
let credentialHandler: ((credential: string) => void) | null = null;

export function loadSession(): Session | null {
  const s = readJson<Session>(PREF_SESSION);
  if (
    !s ||
    typeof s.token !== 'string' ||
    typeof s.exp !== 'number' ||
    typeof s.sub !== 'string' ||
    !s.user ||
    typeof s.user.name !== 'string' ||
    s.exp <= Date.now()
  ) {
    return null;
  }
  return s;
}

export function saveSession(s: Session | null): void {
  writeJson(PREF_SESSION, s);
}

export function wasSignedOut(): boolean {
  return readPref(PREF_SIGNED_OUT) === '1';
}

export function setSignedOut(v: boolean): void {
  writePref(PREF_SIGNED_OUT, v ? '1' : null);
}

export function gsiLoaded(): boolean {
  return !!window.google?.accounts?.id;
}

/** Loads Google Identity Services once (only on demand, never during the first paint). */
export function loadGsi(locale: string): Promise<GsiId> {
  if (gsiPromise) return gsiPromise;
  gsiPromise = new Promise<GsiId>((resolve, reject) => {
    const existing = window.google?.accounts?.id;
    if (existing) return resolve(existing);
    const s = document.createElement('script');
    s.src = `${GSI_SRC}?hl=${encodeURIComponent(locale)}`;
    s.async = true;
    s.onload = () => {
      const id = window.google?.accounts?.id;
      if (id) resolve(id);
      else reject(new Error('gsi unavailable'));
    };
    s.onerror = () => {
      s.remove();
      reject(new Error('gsi load failed'));
    };
    document.head.appendChild(s);
  }).catch((e: unknown) => {
    gsiPromise = null;
    throw e;
  });
  return gsiPromise;
}

/** Initializes GIS once; the latest handler receives credentials. */
export function initGsi(id: GsiId, onCredential: (credential: string) => void, autoSelect: boolean): void {
  credentialHandler = onCredential;
  if (initialized) return;
  id.initialize({
    client_id: GOOGLE_CLIENT_ID,
    callback: (resp: GsiCredentialResponse) => {
      if (resp.credential) credentialHandler?.(resp.credential);
    },
    auto_select: autoSelect,
    cancel_on_tap_outside: true,
    context: 'signin',
    ux_mode: 'popup',
    itp_support: true,
    use_fedcm_for_prompt: true,
  });
  initialized = true;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    /** a daily budget refused the request: when it resets (ms, server clock) */
    public resetAt?: number,
  ) {
    super(`${status} ${code}`);
  }
}

interface PendingRevoke {
  token: string;
  /** when the token expires anyway (ms) */
  exp: number;
}

/** Asks the server to end a session. True when it is over (also when it already was). */
async function endOnServer(token: string): Promise<boolean> {
  try {
    const res = await fetch(`${API_BASE}/api/logout`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    return res.ok || res.status === 401;
  } catch {
    return false; // offline
  }
}

function pendingRevokes(): PendingRevoke[] {
  const list = readJson<PendingRevoke[]>(PREF_REVOKE);
  return Array.isArray(list) ? list.filter((r) => r && typeof r.token === 'string' && typeof r.exp === 'number' && r.exp > Date.now()) : [];
}

/**
 * Ends the session on the server too. The local sign-out happens regardless; if the server
 * could not be reached (offline, rate limited), the token is kept and sent again later
 * (`retryRevocations`) until the server confirms or the token expires on its own.
 */
export async function revokeSession(token: string, exp: number): Promise<boolean> {
  if (await endOnServer(token)) return true;
  const list = pendingRevokes().filter((r) => r.token !== token);
  writeJson(PREF_REVOKE, [...list, { token, exp }].slice(-10));
  return false;
}

let retrying: Promise<void> | null = null;

/** Sends sign-outs that did not reach the server again. */
export function retryRevocations(): Promise<void> {
  retrying ??= (async () => {
    try {
      for (const r of pendingRevokes()) {
        if (!(await endOnServer(r.token))) continue;
        writeJson(PREF_REVOKE, pendingRevokes().filter((x) => x.token !== r.token));
      }
      const left = pendingRevokes();
      writeJson(PREF_REVOKE, left.length ? left : null);
    } finally {
      retrying = null;
    }
  })();
  return retrying;
}

/** Exchanges a Google ID token for an app session (verified server-side). */
export async function exchangeCredential(credential: string): Promise<Session> {
  const res = await fetch(`${API_BASE}/api/auth/google`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ credential }),
  });
  const body = (await res.json().catch(() => ({}))) as Partial<Session> & { error?: string; quotaResetAt?: unknown };
  if (!res.ok || typeof body.token !== 'string' || typeof body.exp !== 'number' || typeof body.sub !== 'string' || !body.user) {
    throw new ApiError(res.status, body.error ?? 'bad_response', typeof body.quotaResetAt === 'number' ? body.quotaResetAt : undefined);
  }
  return {
    token: body.token,
    exp: body.exp,
    sub: body.sub,
    user: {
      name: String(body.user.name ?? '').slice(0, 100),
      ...(body.user.email ? { email: String(body.user.email).slice(0, 200) } : {}),
      ...(typeof body.user.picture === 'string' && body.user.picture.startsWith('https://') ? { picture: body.user.picture } : {}),
    },
  };
}

export async function deleteCloudData(token: string): Promise<void> {
  const res = await fetch(`${API_BASE}/api/account`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(res.status, body.error ?? 'error');
  }
}
