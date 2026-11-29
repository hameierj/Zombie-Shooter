// Accounts: email + password sign-in through Supabase Auth (docs/accounts.sql), spoken to directly over its REST API
// (no SDK). The session lives on the device (not in a save), so every save slot backs up to the signed-in account.
// Password resets: Supabase emails a link back to the game, which arrives with the session in the URL's #fragment
// (type=recovery); the game then asks for a new password.
import { SUPA_URL, SUPA_KEY } from './leader.ts';
import { log } from '../core/log.ts';

export interface Session { access_token: string; refresh_token: string; expires_at: number; user: { id: string; email: string } }
const KEY = 'zombie-idle-auth';
let session: Session | null = (() => { try { return JSON.parse(localStorage.getItem(KEY) ?? 'null'); } catch { return null; } })();
const store = (s: Session | null) => { session = s; try { if (s) localStorage.setItem(KEY, JSON.stringify(s)); else localStorage.removeItem(KEY); } catch { /* storage blocked */ } for (const f of watchers) f(); };
const watchers: (() => void)[] = [];
/** Called whenever someone signs in or out. */
export const onAuthChange = (f: () => void) => { watchers.push(f); };
export const signedIn = () => session?.user ?? null;

type Raw = { access_token?: string; refresh_token?: string; expires_in?: number; expires_at?: number; user?: { id: string; email?: string } };
const toSession = (r: Raw): Session | null => (r.access_token && r.refresh_token && r.user
  ? { access_token: r.access_token, refresh_token: r.refresh_token, expires_at: r.expires_at ?? Math.floor(Date.now() / 1000) + (r.expires_in ?? 3600), user: { id: r.user.id, email: r.user.email ?? '' } }
  : null);

async function call(path: string, body?: unknown, init: RequestInit = {}) {
  const r = await fetch(`${SUPA_URL}/auth/v1/${path}`, { method: 'POST', ...init, headers: { apikey: SUPA_KEY, 'Content-Type': 'application/json', ...(init.headers ?? {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  let data: Record<string, unknown> = {};
  try { data = await r.json(); } catch { /* empty body */ }
  return { ok: r.ok, status: r.status, data };
}
/** Supabase's error text, made friendly. */
function why(d: Record<string, unknown>, status: number) {
  const raw = String(d.error_description ?? d.msg ?? d.message ?? d.error ?? '');
  if (/invalid login credentials/i.test(raw)) return 'Wrong email or password.';
  if (/already registered|already exists/i.test(raw)) return 'That email already has an account. Sign in instead.';
  if (/email not confirmed/i.test(raw)) return 'Check your email and tap the confirmation link first.';
  if (/password should be|weak/i.test(raw)) return 'Pick a longer password (at least 6 characters).';
  if (/rate limit|too many/i.test(raw) || status === 429) return 'Too many tries. Wait a minute and try again.';
  if (/invalid.*email|unable to validate email/i.test(raw)) return 'That email address doesn’t look right.';
  if (/signups? not allowed|disabled/i.test(raw)) return 'New accounts aren’t open yet.';
  return raw || `Something went wrong (HTTP ${status}). Try again.`;
}

export async function signUp(email: string, password: string): Promise<{ ok: true; confirm?: boolean } | { error: string }> {
  try {
    const r = await call('signup', { email: email.trim(), password });
    if (!r.ok) return { error: why(r.data, r.status) };
    const s = toSession(r.data as Raw);
    if (s) { store(s); log('event', 'signed up'); return { ok: true }; }
    return { ok: true, confirm: true };   // email confirmation is switched on: no session until they tap the link
  } catch { return { error: 'Couldn’t reach the server. Check your connection.' }; }
}
export async function signIn(email: string, password: string): Promise<{ ok: true } | { error: string }> {
  try {
    const r = await call('token?grant_type=password', { email: email.trim(), password });
    if (!r.ok) return { error: why(r.data, r.status) };
    const s = toSession(r.data as Raw);
    if (!s) return { error: 'Sign-in didn’t return a session. Try again.' };
    store(s); log('event', 'signed in'); return { ok: true };
  } catch { return { error: 'Couldn’t reach the server. Check your connection.' }; }
}
export async function signOut() {
  const s = session; store(null); log('event', 'signed out');
  if (s) try { await call('logout', undefined, { headers: { Authorization: `Bearer ${s.access_token}` } }); } catch { /* signed out locally anyway */ }
}
/** Email a password-reset link that comes back to this page. */
export async function sendReset(email: string): Promise<{ ok: true } | { error: string }> {
  try {
    const back = location.origin + location.pathname;
    const r = await call(`recover?redirect_to=${encodeURIComponent(back)}`, { email: email.trim() });
    return r.ok ? { ok: true } : { error: why(r.data, r.status) };
  } catch { return { error: 'Couldn’t reach the server. Check your connection.' }; }
}
export async function setPassword(password: string): Promise<{ ok: true } | { error: string }> {
  const t = await token();
  if (!t) return { error: 'The reset link has expired. Ask for a new one.' };
  try {
    const r = await call('user', { password }, { method: 'PUT', headers: { Authorization: `Bearer ${t}` } });
    return r.ok ? { ok: true } : { error: why(r.data, r.status) };
  } catch { return { error: 'Couldn’t reach the server. Check your connection.' }; }
}

/** A valid access token (refreshed when it's about to expire), or null when signed out / the session can't be renewed. */
let refreshing: Promise<string | null> | null = null;
export async function token(): Promise<string | null> {
  if (!session) return null;
  if (session.expires_at - 60 > Date.now() / 1000) return session.access_token;
  return (refreshing ??= (async () => {
    try {
      const r = await call('token?grant_type=refresh_token', { refresh_token: session!.refresh_token });
      if (r.ok) { const s = toSession(r.data as Raw); if (s) { store(s); return s.access_token; } }
      if (r.status === 400 || r.status === 401) { store(null); log('warn', 'session expired; signed out'); }   // revoked or too old
      return null;
    } catch { return null; }   // offline: try again next time
    finally { refreshing = null; }
  })());
}

/** Coming back from an emailed link (password reset or email confirmation): take the session out of the URL.
 * Returns what the link was for, so the UI can follow up (e.g. ask for a new password). */
export function takeLinkSession(): 'recovery' | 'signup' | 'error' | null {
  const h = new URLSearchParams(location.hash.replace(/^#/, ''));
  if (!h.get('access_token') && !h.get('error')) return null;
  history.replaceState(null, '', location.pathname + location.search);   // don't leave tokens in the address bar
  if (h.get('error')) { log('warn', `auth link error: ${h.get('error_description') ?? h.get('error')}`); return 'error'; }
  const s = toSession({ access_token: h.get('access_token')!, refresh_token: h.get('refresh_token') ?? '', expires_in: Number(h.get('expires_in') ?? 3600),
    expires_at: h.get('expires_at') ? Number(h.get('expires_at')) : undefined, user: parseUser(h.get('access_token')!) });
  if (s) store(s);
  return h.get('type') === 'recovery' ? 'recovery' : 'signup';
}
/** The account id and email from the access token itself (a JWT). */
function parseUser(jwt: string) {
  try { const p = JSON.parse(atob(jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))); return { id: String(p.sub), email: String(p.email ?? '') }; }
  catch { return undefined; }
}
