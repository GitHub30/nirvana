/** Public configuration (no secrets live in the client). */
export const GOOGLE_CLIENT_ID =
  import.meta.env.VITE_GOOGLE_CLIENT_ID ?? '628607829305-vaq4a7km6nbpht6jgoll3h6m8t5uhe21.apps.googleusercontent.com';

/** Cloudflare Worker sync API (see /worker). */
export const API_BASE = (import.meta.env.VITE_API_BASE ?? 'https://nirvana-api.6j.workers.dev').replace(/\/$/, '');

export const APP_VERSION = import.meta.env.VITE_APP_VERSION ?? 'dev';

export const REPO_URL = 'https://github.com/GitHub30/nirvana';

export const PREF_LANG = 'nirvana:lang';
export const PREF_THEME = 'nirvana:theme';
export const PREF_SESSION = 'nirvana:session';
export const PREF_SYNC = 'nirvana:sync';
/** sign-outs that did not reach the server yet (sent again later) */
export const PREF_REVOKE = 'nirvana:revoke';
export const PREF_SIGNED_OUT = 'nirvana:signedOut';
export const PREF_LANG_HINT = 'nirvana:langHintDismissed';
