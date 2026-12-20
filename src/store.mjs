// Keeps the paper account and alerts across restarts: the server writes them to a JSON
// file every few seconds when something changed, and once more when it shuts down.
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const DEFAULT_STATE_FILE = path.join(os.homedir(), '.tickdesk', 'state.json');
const VERSION = 1;

export function snapshotState(be) {
  const e = be.engine;
  return {
    version: VERSION,
    savedAt: new Date().toISOString(),
    engine: {
      balance: e.balance, realized: e.realized, fees: e.fees, nextId: e.nextId, rejectedTotal: e.rejectedTotal,
      orders: e.orders, positions: e.positions, fills: e.fills, closed: e.closed, rejected: e.rejected,
    },
    alerts: be.alerts,
    nextAlertId: be.nextAlertId,
  };
}

export function restoreState(be, s) {
  if (!s || s.version !== VERSION || !s.engine) throw new Error('Unrecognised state file');
  const known = new Set(be.markets.map((m) => m.inst.id));
  const e = be.engine, x = s.engine;
  for (const k of ['balance', 'realized', 'fees', 'nextId', 'rejectedTotal']) {
    if (!Number.isFinite(x[k])) throw new Error(`State file has a bad '${k}'`);
  }
  const list = (v) => (Array.isArray(v) ? v.filter((o) => o && known.has(o.symbolId)) : []);
  e.balance = x.balance; e.realized = x.realized; e.fees = x.fees;
  e.nextId = x.nextId; e.rejectedTotal = x.rejectedTotal;
  e.orders = list(x.orders); e.positions = list(x.positions); e.fills = list(x.fills);
  e.closed = list(x.closed); e.rejected = list(x.rejected);
  be.seenRejected = e.rejectedTotal;
  be.alerts = list(s.alerts);
  be.nextAlertId = Number.isFinite(s.nextAlertId) ? s.nextAlertId : be.alerts.reduce((m, a) => Math.max(m, a.id + 1), 1);
}

export function loadState(be, file) {
  if (!existsSync(file)) return false;
  restoreState(be, JSON.parse(readFileSync(file, 'utf8')));
  return true;
}

export function saveState(be, file) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(snapshotState(be)));
  renameSync(tmp, file);
}

// Saves every `everyMs` when the state changed since the last save. Returns stop(), which
// saves one last time.
export function autoSave(be, file, everyMs = 5000, onError = () => {}) {
  let last = '';
  const save = () => {
    try {
      const { savedAt, ...rest } = snapshotState(be);
      const key = JSON.stringify(rest);
      if (key === last) return;
      saveState(be, file);
      last = key;
    } catch (err) { onError(err); }
  };
  const timer = setInterval(save, everyMs);
  timer.unref?.();
  return () => { clearInterval(timer); save(); };
}
