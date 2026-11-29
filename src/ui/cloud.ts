// Cloud backup of the save (docs/cloud-saves.sql). Every save gets its own random id and key the first time it backs up;
// the save is uploaded every few minutes while it changes, and when the app goes to the background (iOS can kill a
// hidden tab, and Safari wipes a site's storage after 7 days without a visit unless it's on the home screen). The
// recovery code (id + key) brings it back on any device: Settings → Saves → Restore from cloud.
// Only the published game backs up (test and development copies never write to the real database).
import { game } from '../core/state.ts';
import { supa, LIVE_SITE } from './leader.ts';
import { log } from '../core/log.ts';
import { signedIn, token } from './auth.ts';
import type { SaveData } from '../core/state.ts';

const EVERY_MS = 3 * 60_000;
// tests can switch it on for a local copy, with every request to the database intercepted
const ON = LIVE_SITE || (() => { try { return localStorage.getItem('zombie-idle-cloud-test') === '1'; } catch { return false; } })();
const rnd = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, '0')).join('');

export type CloudState = 'off' | 'missing' | 'idle' | 'ok' | 'older' | 'error';
let state: CloudState = ON ? 'idle' : 'off';
let lastSentAt = 0, lastSentPlay = -1, busy = false, missingUntil = 0;
export const cloudState = () => state;
// signed in: the same uploads also go to the account (docs/accounts.sql), so the game shows up in the account's list
export type AccountState = 'none' | 'idle' | 'ok' | 'older' | 'missing' | 'error';
let acct: AccountState = 'idle', acctAt = 0, acctMissingUntil = 0;
export const accountState = (): AccountState => (signedIn() ? acct : 'none');
export const accountAt = () => acctAt;
const meta = (s: SaveData) => ({ name: s.player?.name ?? '', best: Math.max(s.bestHorde ?? 0, s.hordes ?? 0), runs: s.prestige?.runs ?? 0 });
/** Save one game (as a save code) to the signed-in account. Its id is the game's own cloud id. */
export async function accountBackup(code: string, s: SaveData, leaving = false): Promise<AccountState> {
  if (!ON || !signedIn() || !s.cloud?.id || Date.now() < acctMissingUntil) return accountState();
  const t = await token();
  if (!t) return 'none';
  try {
    const r = await supa('rpc/account_backup', { method: 'POST', keepalive: leaving, headers: { Authorization: `Bearer ${t}` },
      body: JSON.stringify({ p_save_id: s.cloud.id, p_save: code, p_play: Math.floor(s.playSec ?? 0), p_meta: meta(s) }) });
    if (r.status === 404) { acctMissingUntil = Date.now() + 10 * 60_000; return (acct = 'missing'); }
    if (!r.ok) { log('warn', `account backup failed: HTTP ${r.status}`); return (acct = 'error'); }
    const res = (await r.json()) as string;
    if (res === 'older') return (acct = 'older');
    if (res === 'ok') acctAt = Date.now();
    return (acct = 'ok');
  } catch (e) { log('warn', `account backup failed: ${e instanceof Error ? e.message : String(e)}`); return (acct = 'error'); }
}
export interface AccountGame { save_id: string; play_sec: number; meta: { name?: string; best?: number; runs?: number }; updated_at: string }
/** The signed-in account's games, most recently played first. */
export async function accountGames(): Promise<AccountGame[] | { error: string }> {
  const t = await token();
  if (!t) return { error: 'Sign in again to see your games.' };
  try {
    const r = await supa('account_saves?select=save_id,play_sec,meta,updated_at&order=updated_at.desc', { headers: { Authorization: `Bearer ${t}` } });
    if (r.status === 404) return { error: 'Accounts aren’t switched on yet on the server.' };
    if (!r.ok) return { error: `Couldn’t load your games (HTTP ${r.status}).` };
    return (await r.json()) as AccountGame[];
  } catch { return { error: 'Couldn’t reach the server. Check your connection.' }; }
}
export async function accountGame(id: string): Promise<string | { error: string }> {
  const t = await token();
  if (!t) return { error: 'Sign in again first.' };
  try {
    const r = await supa(`account_saves?select=save&save_id=eq.${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${t}` } });
    const rows = r.ok ? ((await r.json()) as { save: string }[]) : [];
    return rows[0]?.save ?? { error: 'That game couldn’t be loaded.' };
  } catch { return { error: 'Couldn’t reach the server. Check your connection.' }; }
}

/** This save's backup credentials, created the first time they're needed. */
function creds() {
  const s = game.s;
  if (!s.cloud?.id || !s.cloud?.key) { s.cloud = { id: crypto.randomUUID(), key: rnd(20) }; game.save(); }
  return s.cloud!;
}
/** The code that restores this save anywhere. */
/** Make sure a save (from a slot) has its cloud id, so it can be saved to the account. Returns true if it was added. */
export function ensureCloudId(s: SaveData) { if (s.cloud?.id && s.cloud?.key) return false; s.cloud = { id: crypto.randomUUID(), key: rnd(20) }; return true; }
export function recoveryCode() { const c = creds(); return `ZI1-${c.id}-${c.key}`; }
export function markCodeCopied() { creds().copied = true; game.save(); }
export const codeCopied = () => !!game.s.cloud?.copied;
export const lastBackup = () => game.s.cloud?.at ?? 0;

/** Upload now if anything changed since the last one (or `force`). `leaving`: the app is going to the background. */
export async function backupNow(force = false, leaving = false) {
  if (!ON || busy || Date.now() < missingUntil) return;
  const play = Math.floor(game.s.playSec ?? 0);
  if (!force && play === lastSentPlay) return;   // nothing played since the last upload
  const c = creds();
  busy = true;
  if (signedIn()) void accountBackup(game.exportSave(), game.s, leaving);
  try {
    const r = await supa('rpc/backup_save', { method: 'POST', keepalive: leaving,
      body: JSON.stringify({ p_id: c.id, p_key: c.key, p_save: game.exportSave(), p_play: play }) });
    if (r.status === 404) { state = 'missing'; missingUntil = Date.now() + 10 * 60_000; return; }   // the SQL hasn't been run yet
    if (!r.ok) { state = 'error'; log('warn', `cloud backup failed: HTTP ${r.status}`); return; }
    const res = (await r.json()) as string;
    lastSentPlay = play; lastSentAt = Date.now();
    if (res === 'older') { state = 'older'; return; }
    if (res === 'ok') { state = 'ok'; c.at = Date.now(); game.save(); }
    else if (state !== 'ok') state = 'ok';   // 'rate': a backup a moment ago already holds it
  } catch (e) {
    state = 'error'; log('warn', `cloud backup failed: ${e instanceof Error ? e.message : String(e)}`);
  } finally { busy = false; }
}

/** Fetch the save a recovery code points at. Returns the save code, or an error message for the player. */
export async function fetchBackup(code: string): Promise<{ save: string; play: number; at: string } | { error: string }> {
  const m = code.trim().match(/^ZI1-([0-9a-f-]{36})-([0-9a-f]{40})$/i);
  if (!m) return { error: 'That isn’t a recovery code. It starts with ZI1- and is quite long; paste the whole thing.' };
  if (!ON) return { error: 'Cloud saves only work on the published game.' };
  try {
    const r = await supa('rpc/load_save', { method: 'POST', body: JSON.stringify({ p_id: m[1].toLowerCase(), p_key: m[2].toLowerCase() }) });
    if (r.status === 404) return { error: 'Cloud saves aren’t switched on yet. Try again later.' };
    if (!r.ok) return { error: `The cloud didn’t answer (HTTP ${r.status}). Try again in a moment.` };
    const rows = (await r.json()) as { save: string; play_sec: number; updated_at: string }[];
    if (!rows.length) return { error: 'No backup found for that code. Check you copied all of it.' };
    return { save: rows[0].save, play: Number(rows[0].play_sec), at: rows[0].updated_at };
  } catch { return { error: 'Couldn’t reach the cloud. Check your connection and try again.' }; }
}

/** Start backing up: on a timer while playing, and whenever the app goes to the background. */
export function initCloud() {
  if (!ON) return;
  window.setTimeout(() => void backupNow(true), 20_000);   // soon after starting, so a new device is covered quickly
  window.setInterval(() => { if (!document.hidden && Date.now() - lastSentAt >= EVERY_MS) void backupNow(); }, 30_000);
  document.addEventListener('visibilitychange', () => { if (document.hidden) void backupNow(false, true); });
  game.on((evt) => { if (evt === 'reset') { lastSentPlay = -1; state = 'idle'; acct = 'idle'; acctAt = 0; } });   // a different save: its own backup
}
