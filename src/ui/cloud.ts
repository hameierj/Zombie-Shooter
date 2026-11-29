// Cloud backup of the save (docs/cloud-saves.sql). Every save gets its own random id and key the first time it backs up;
// the save is uploaded every few minutes while it changes, and when the app goes to the background (iOS can kill a
// hidden tab, and Safari wipes a site's storage after 7 days without a visit unless it's on the home screen). The
// recovery code (id + key) brings it back on any device: Settings → Saves → Restore from cloud.
// Only the published game backs up (test and development copies never write to the real database).
import { game } from '../core/state.ts';
import { supa, LIVE_SITE } from './leader.ts';
import { log } from '../core/log.ts';

const EVERY_MS = 3 * 60_000;
// tests can switch it on for a local copy, with every request to the database intercepted
const ON = LIVE_SITE || (() => { try { return localStorage.getItem('zombie-idle-cloud-test') === '1'; } catch { return false; } })();
const rnd = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, '0')).join('');

export type CloudState = 'off' | 'missing' | 'idle' | 'ok' | 'older' | 'error';
let state: CloudState = ON ? 'idle' : 'off';
let lastSentAt = 0, lastSentPlay = -1, busy = false, missingUntil = 0;
export const cloudState = () => state;

/** This save's backup credentials, created the first time they're needed. */
function creds() {
  const s = game.s;
  if (!s.cloud?.id || !s.cloud?.key) { s.cloud = { id: crypto.randomUUID(), key: rnd(20) }; game.save(); }
  return s.cloud!;
}
/** The code that restores this save anywhere. */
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
  game.on((evt) => { if (evt === 'reset') { lastSentPlay = -1; state = 'idle'; } });   // a different save: its own backup
}
