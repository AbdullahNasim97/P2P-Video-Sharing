/**
 * storage.ts — the one place that reads and writes browser storage.
 *
 * - The display name and theme are kept in localStorage, so every tab and
 *   every visit reuses them.
 * - The session token is kept in sessionStorage: it survives a reload of the
 *   same tab (so the server can put you back in your room) but is not shared
 *   with other tabs, so two tabs are always two different people.
 * - Values saved under the app's earlier names (Fluxcast, Bridgelet) are moved
 *   to the Nearcast keys the first time they are read.
 * Every access is wrapped: storage can be blocked (private mode, policies).
 */
import { parseCode } from './remote';

const KEYS = {
  name: 'nearcast_username',
  session: 'nearcast_session',
  theme: 'nearcast_theme',
} as const;

const LEGACY: Record<keyof typeof KEYS, string[]> = {
  name: ['fluxcast_username', 'bridgelet_username'],
  session: ['fluxcast_session'],
  theme: ['fluxcast_theme'],
};

const local = () => window.localStorage;
const session = () => window.sessionStorage;
const STORES: Record<keyof typeof KEYS, () => Storage> = { name: local, session, theme: local };

function rawRead(store: () => Storage, key: string): string | null {
  try {
    return store().getItem(key);
  } catch {
    return null;
  }
}
function rawWrite(store: () => Storage, key: string, value: string | null): void {
  try {
    if (value === null) store().removeItem(key);
    else store().setItem(key, value);
  } catch {
    /* storage unavailable: the app still works for this visit */
  }
}

/** Reads a value; a value found under an old key is moved to the new key. */
function read(kind: keyof typeof KEYS): string | null {
  const store = STORES[kind];
  const current = rawRead(store, KEYS[kind]);
  if (current !== null) return current;
  for (const oldKey of LEGACY[kind]) {
    const old = rawRead(store, oldKey);
    if (old !== null) {
      rawWrite(store, KEYS[kind], old);
      rawWrite(store, oldKey, null);
      return old;
    }
  }
  return null;
}

export const readStoredName = () => (read('name') ?? '').trim();
export const saveName = (name: string) => rawWrite(local, KEYS.name, name.trim());

export const readSessionToken = () => read('session') ?? '';
export const saveSessionToken = (token: string) => rawWrite(session, KEYS.session, token);

/**
 * The saved theme id. The old default ('cobalt') saved by Fluxcast is treated
 * as "no choice made", so existing users move to the new Nearcast default.
 */
export function readStoredTheme(): string | null {
  const migrating = rawRead(local, KEYS.theme) === null;
  const theme = read('theme');
  return migrating && theme === 'cobalt' ? null : theme;
}
export const saveTheme = (theme: string) => rawWrite(local, KEYS.theme, theme);

/** The internet invite of the room this tab hosts, so a reload does not change the code. */
export function readInternetInvite(): { roomId: string; code: string } | null {
  try {
    const value = JSON.parse(rawRead(session, 'nearcast_internet') ?? 'null');
    return typeof value?.roomId === 'string' && parseCode(String(value.code)) ? value : null;
  } catch {
    return null;
  }
}
export const saveInternetInvite = (invite: { roomId: string; code: string } | null) =>
  rawWrite(session, 'nearcast_internet', invite && JSON.stringify(invite));

/** Who we are in a room elsewhere, so a reload returns to the same seat. */
export function readRemoteToken(code: string): string {
  const [savedCode, token] = (rawRead(session, 'nearcast_remote') ?? '').split(' ');
  return savedCode === code ? token ?? '' : '';
}
export const saveRemoteToken = (code: string, token: string) => rawWrite(session, 'nearcast_remote', `${code} ${token}`);

/** The invite code in the URL hash (#join=ABCD-...), or null. */
export const readHashCode = () => (window.location.hash.startsWith('#join=') ? parseCode(window.location.hash) : null);

/** The room named in the URL hash (#Room%20Name), or ''. */
export function readHashRoom(): string {
  if (readHashCode()) return '';
  try {
    return decodeURIComponent(window.location.hash.replace(/^#/, '')).trim();
  } catch {
    return '';
  }
}
