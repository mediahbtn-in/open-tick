// The TickDesk server: plain Node.js, no dependencies. It serves the terminal page and the
// HTTP API, streams quotes and events over Server-Sent Events, keeps the paper account in
// a state file, sends events to a webhook, and runs backtests.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { loadState, autoSave, DEFAULT_STATE_FILE } from './store.mjs';
import { webhookSender } from './webhook.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// backtest.js loads engine.js and adds backtest() to every backend.
const OT = createRequire(import.meta.url)(path.join(root, 'web', 'backtest.js'));
export const VERSION = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;

const MAX_CONNECTIONS = 64, MAX_STREAMS = 16;

export function buildPage() {
  const src = readFileSync(path.join(root, 'web', 'terminal.src.html'), 'utf8');
  const engine = ['engine.js', 'backtest.js'].map((f) => readFileSync(path.join(root, 'web', f), 'utf8')).join('\n');
  const marker = '<script>/*ENGINE*/</script>';
  if (src.split(marker).length !== 2) throw new Error('terminal.src.html must contain the engine marker once');
  return src.replace(marker, () => `<script>\n${engine}</script>`);
}

// A malformed number is an error, never a silent default.
const num = (q, k) => {
  if (!q.has(k)) return undefined;
  const v = q.get(k).trim(), n = Number(v);
  if (v === '' || !Number.isFinite(n)) throw new OT.EngineError(`Parameter '${k}' must be a number`);
  return n;
};

// Picks the market data source: 'live' (Binance), 'sim' (offline generator) or 'auto'
// (Binance, falling back to simulated data when it can't be reached).
export async function createBackend(feed = 'auto', log = () => {}) {
  if (feed === 'sim') return new OT.LocalBackend();
  try {
    const be = await OT.LiveBackend.create({ timeoutMs: 8000 });
    return be;
  } catch (err) {
    if (feed === 'live') throw new Error(`Could not reach Binance market data: ${err.message}`);
    log(`Binance unreachable (${err.message}); using simulated market data`);
    return new OT.LocalBackend();
  }
}

export function resolveSymbol(be, v) {
  if (v === undefined || v === null || v === '') return be.markets[0].inst.id;
  const s = String(v).trim().toUpperCase();
  if (/^\d+$/.test(s)) return Number(s);
  const m = be.markets.find((x) => x.inst.symbol === s || x.inst.base === s || `${x.inst.base}USD` === s || `${x.inst.base}USDT` === s);
  if (!m) throw new OT.EngineError(`Unknown symbol '${v}'`);
  return m.inst.id;
}

function hostAllowed(host = '') {
  if (host.startsWith('[')) return host.includes(']');
  const name = host.split(':')[0];
  return name === 'localhost' || /^\d{1,3}(\.\d{1,3}){3}$/.test(name);
}
// A POST must come from the TickDesk page or a client that sets X-TickDesk: a cross-site
// page cannot send that header without the server's consent, which it never gives.
function sameOriginPost(req) {
  const h = req.headers, origin = h.origin, site = h['sec-fetch-site'];
  if (h['x-tickdesk'] === undefined) return false;
  if (origin && origin !== `http://${h.host}` && origin !== `https://${h.host}`) return false;
  if (site && site !== 'same-origin' && site !== 'none') return false;
  return true;
}

/**
 * Starts the server. Options: host, port, token, feed ('auto' | 'live' | 'sim'),
 * stateFile (false to keep nothing), webhook (URL), backend (an existing backend, for tests),
 * log (function).
 */
export async function startServer(opts = {}) {
  const log = opts.log || ((...a) => console.log(...a));
  const host = opts.host || '127.0.0.1';
  const port = opts.port ?? 8080;
  const token = opts.token || '';
  const be = opts.backend || (await createBackend(opts.feed || 'auto', log));
  const feedName = be.source === 'binance' ? 'live' : 'sim';
  const page = buildPage();

  let stopSaving = () => {};
  const stateFile = opts.stateFile === undefined ? DEFAULT_STATE_FILE : opts.stateFile;
  if (stateFile) {
    try { if (loadState(be, stateFile)) log(`Restored paper account and alerts from ${stateFile}`); } catch (err) {
      log(`Could not restore ${stateFile} (${err.message}); starting a fresh account`);
    }
    stopSaving = autoSave(be, stateFile, 5000, (err) => log(`Could not save state: ${err.message}`));
  }

  let unhook = () => {};
  if (opts.webhook) {
    const symbolName = (id) => be.markets.find((m) => m.inst.id === id)?.inst.symbol || `#${id}`;
    const send = webhookSender(opts.webhook, { symbolName, log });
    unhook = be.subscribe((p) => { for (const e of p.events || []) send(e); });
  }

  const routes = {
    'GET /api/health': () => ({ ok: true, name: 'tickdesk', version: VERSION, server: feedName }),
    'GET /api/instruments': () => be.instruments(),
    'GET /api/candles': (q) => be.candles({ symbol: resolveSymbol(be, q.get('symbol')), tf: q.get('tf') || '1m', limit: num(q, 'limit'),
      sma: num(q, 'sma'), ema: num(q, 'ema'), bb: num(q, 'bb'), bbk: num(q, 'bbk'), rsi: num(q, 'rsi'), atr: num(q, 'atr'),
      stochk: num(q, 'stochk'), stochd: num(q, 'stochd') }),
    'GET /api/dom': (q) => be.dom(resolveSymbol(be, q.get('symbol')), num(q, 'levels') || 12),
    'GET /api/account': () => be.account(),
    'GET /api/alerts': (q) => be.alertsList(q.has('symbol') ? resolveSymbol(be, q.get('symbol')) : 0),
    'GET /api/replay': (q) => be.replay(resolveSymbol(be, q.get('symbol'))),
    'GET /api/strategies': () => Object.entries(OT.STRATEGIES).map(([name, s]) => ({ name, about: s.about, defaults: s.defaults })),
    'GET /api/backtest': (q) => be.backtest({ symbol: resolveSymbol(be, q.get('symbol')), tf: q.get('tf'), strategy: q.get('strategy'), mode: q.get('mode'),
      limit: num(q, 'limit'), capital: num(q, 'capital'), fee: num(q, 'fee'), fast: num(q, 'fast'), slow: num(q, 'slow'), signal: num(q, 'signal'),
      period: num(q, 'period'), lower: num(q, 'lower'), upper: num(q, 'upper'), k: num(q, 'k') }),
    'POST /api/orders': (q) => be.placeOrder({ symbol: resolveSymbol(be, q.get('symbol')), side: q.get('side') ?? undefined, kind: q.get('kind') || 'MARKET',
      qty: num(q, 'qty'), price: num(q, 'price'), stop: num(q, 'stop'), sl: num(q, 'sl'), tp: num(q, 'tp') }),
    'POST /api/orders/cancel': (q) => be.cancelOrder(num(q, 'id')),
    'POST /api/positions/close': (q) => be.closePosition(num(q, 'id'), num(q, 'qty')),
    'POST /api/positions/modify': (q) => be.modifyPosition(num(q, 'id'), num(q, 'sl'), num(q, 'tp')),
    'POST /api/account/reset': () => be.resetAccount(),
    'POST /api/alerts': (q) => be.createAlert({ symbol: resolveSymbol(be, q.get('symbol')), kind: q.get('kind'), p1: num(q, 'p1'), t1: num(q, 't1'),
      p2: num(q, 'p2'), t2: num(q, 't2'), label: q.get('label') }),
    'POST /api/alerts/delete': (q) => be.deleteAlert(num(q, 'id')),
    'POST /api/replay': (q) => be.replayAction({ symbol: resolveSymbol(be, q.get('symbol')), action: q.get('action'), tf: q.get('tf'),
      index: num(q, 'index'), value: num(q, 'value') }),
  };

  const send = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(JSON.stringify(body));
  };
  let streams = 0;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (!token && !hostAllowed(req.headers.host)) return send(res, 403, { ok: false, error: 'Open TickDesk by localhost or an IP address, or set TICKDESK_TOKEN' });
    if (token && url.pathname.startsWith('/api/') && url.pathname !== '/api/health'
        && req.headers['x-tickdesk-token'] !== token && url.searchParams.get('token') !== token) {
      return send(res, 401, { ok: false, error: 'This server needs its access token: open the page with ?token=YOUR_TOKEN' });
    }
    if (req.method === 'POST' && !sameOriginPost(req)) return send(res, 403, { ok: false, error: 'Cross-site requests are not allowed' });
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' });
      return res.end(page);
    }
    if (req.method === 'GET' && url.pathname === '/api/stream') {
      if (streams >= MAX_STREAMS) return send(res, 503, { ok: false, error: 'Too many live streams' });
      streams++;
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(': connected\n\n');
      const off = be.subscribe((p) => res.write(`data: ${JSON.stringify(p)}\n\n`));
      return req.on('close', () => { streams--; off(); });
    }
    const route = routes[`${req.method} ${url.pathname}`];
    if (!route) return send(res, 404, { ok: false, error: 'Not found' });
    try {
      send(res, 200, await route(url.searchParams));
    } catch (err) {
      send(res, 400, { ok: false, error: err.message });
    }
  });
  server.maxConnections = MAX_CONNECTIONS;
  server.headersTimeout = 10000;
  server.requestTimeout = 15000;

  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  const addr = server.address();
  const close = async () => {
    unhook(); stopSaving();
    clearInterval(be.timer); clearInterval(be.watchdog); be.close?.();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  };
  return { server, backend: be, port: addr.port, host, feed: feedName, close };
}
