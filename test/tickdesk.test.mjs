// Tests for what TickDesk adds: the backtester, the state file, webhooks and the server.
// Run with `npm test` (node --test).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { backtest, STRATEGIES } from '../src/backtest.mjs';
import { saveState, loadState } from '../src/store.mjs';
import { describeEvent, webhookSender } from '../src/webhook.mjs';
import { startServer } from '../src/server.mjs';

const OT = createRequire(import.meta.url)('../web/backtest.js');
const bar = (i, c, o = c) => ({ t: 1700000000 + i * 60, o, h: Math.max(o, c) + 0.5, l: Math.min(o, c) - 0.5, c, v: 1 });

test('backtest: buy and hold on a steady rise matches the price move', () => {
  // Fast SMA above slow from the first possible bar: one long trade, held to the end.
  const bars = Array.from({ length: 200 }, (_, i) => bar(i, 100 + i, 100 + i));
  const r = backtest(bars, { strategy: 'sma-cross', params: { fast: 2, slow: 3 }, capital: 1000, feeBps: 0, tf: '1m' });
  assert.equal(r.trades.length, 0);
  assert.ok(r.openTrade && r.openTrade.side === 'LONG');
  // Signal on bar 2's close, filled at bar 3's open (103), marked at the last close (299).
  assert.equal(r.openTrade.entry, 103);
  assert.ok(Math.abs(r.final - 1000 * (299 / 103)) < 1e-6);
  assert.ok(r.stats.maxDrawdownPct < 1e-9);
});

test('backtest: fills at the next open, never on the signal bar', () => {
  const closes = [10, 10, 10, 10, 10, 20, 20, 20, 20, 5, 5, 5, 5, 5];
  const bars = closes.map((c, i) => bar(i, c, i ? closes[i - 1] : c));
  const r = backtest(bars, { strategy: 'breakout', params: { period: 3 }, mode: 'both', feeBps: 0 });
  // The breakout closes at 20 on bar 5; the long opens at bar 6's open (20).
  assert.equal(r.trades[0].side, 'LONG');
  assert.equal(r.trades[0].entryT, bars[6].t);
  assert.equal(r.trades[0].entry, 20);
  // The breakdown closes at 5 on bar 9; the long closes and a short opens at bar 10's open.
  assert.equal(r.trades[0].exitT, bars[10].t);
  assert.equal(r.openTrade.side, 'SHORT');
});

test('backtest: short profit and fees are counted', () => {
  const falling = Array.from({ length: 120 }, (_, i) => bar(i, 200 - i, 200 - i + 0.5));
  const both = backtest(falling, { strategy: 'ema-cross', params: { fast: 3, slow: 8 }, mode: 'both', feeBps: 10, capital: 1000 });
  const longOnly = backtest(falling, { strategy: 'ema-cross', params: { fast: 3, slow: 8 }, mode: 'long', feeBps: 10, capital: 1000 });
  assert.ok(both.final > 1000, 'shorting a falling market makes money');
  assert.ok(Math.abs(longOnly.final - 1000) < 1e-9, 'long-only stays flat');
  // With fees, the same short is worth less.
  const free = backtest(falling, { strategy: 'ema-cross', params: { fast: 3, slow: 8 }, mode: 'both', feeBps: 0, capital: 1000 });
  assert.ok(free.final > both.final);
});

test('backtest: rejects bad input', () => {
  const bars = Array.from({ length: 50 }, (_, i) => bar(i, 100 + Math.sin(i) * 5));
  assert.throws(() => backtest(bars, { strategy: 'nope' }), /Unknown strategy/);
  assert.throws(() => backtest(bars, { strategy: 'sma-cross', params: { fast: 30, slow: 10 } }), /fast must be smaller/);
  assert.throws(() => backtest(bars, { strategy: 'rsi', params: { lower: 60 } }), /lower must be/);
  assert.throws(() => backtest(bars.slice(0, 2), {}), /Not enough candles/);
  for (const name of Object.keys(STRATEGIES)) {
    const r = backtest(bars, { strategy: name });
    assert.equal(r.equity.length, bars.length, name);
    assert.ok(Number.isFinite(r.final), name);
  }
});

test('state file: the account, orders and alerts survive a restart', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tickdesk-'));
  const file = path.join(dir, 'state.json');
  const a = new OT.LocalBackend({ autoTick: false, minutes: 2000 });
  await a.placeOrder({ symbol: 1, side: 'LONG', kind: 'MARKET', qty: 0.5, sl: 1000 });
  await a.placeOrder({ symbol: 2, side: 'SHORT', kind: 'LIMIT', qty: 1, price: 99999 });
  await a.createAlert({ symbol: 3, kind: 'horizontal', p1: 1, label: 'x' });
  saveState(a, file);
  const b = new OT.LocalBackend({ autoTick: false, minutes: 2000 });
  assert.equal(loadState(b, file), true);
  const [sa, sb] = [await a.account(), await b.account()];
  assert.deepEqual(sb.account, sa.account);
  assert.equal(sb.positions.length, 1);
  assert.equal(sb.orders.length, 1);
  assert.equal((await b.alertsList(0)).length, 1);
  // New ids carry on from where the saved account stopped.
  const o = await b.placeOrder({ symbol: 1, side: 'LONG', kind: 'MARKET', qty: 0.1 });
  assert.ok(o.orderId > Math.max(...sa.positions.map((p) => p.id), ...sa.orders.map((x) => x.id)));
  assert.equal(loadState(b, path.join(dir, 'missing.json')), false);
});

test('webhook: events become readable messages and are posted as JSON', async () => {
  const name = (id) => ({ 1: 'BTCUSD' }[id]);
  assert.match(describeEvent({ type: 'alert', symbolId: 1, linePrice: 100000, price: 100001.23456789, label: 'ath' }, name), /BTCUSD crossed 100000 \(ath\): now 100001\.23/);
  assert.match(describeEvent({ type: 'close', position: { symbolId: 1, side: 'LONG', qty: 1, exit: 90, pnl: -10, reason: 'STOP_LOSS' } }, name), /stop loss hit at 90: -\$10\.00/);
  const sent = [];
  const send = webhookSender('https://hooks.example/x', { symbolName: name, fetchImpl: async (url, init) => { sent.push({ url, init }); return { ok: true }; } });
  await send({ type: 'alert', symbolId: 1, linePrice: 1, price: 2, label: '' });
  assert.equal(sent[0].url, 'https://hooks.example/x');
  const body = JSON.parse(sent[0].init.body);
  assert.equal(body.content, body.text);
  assert.equal(body.event.type, 'alert');
});

// ---------- server ----------
function request(port, method, p, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => resolve({ status: res.statusCode, body: d, json: () => JSON.parse(d) }));
    });
    req.on('error', reject); req.end();
  });
}

test('server: API, symbols by name, backtest and security rules', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tickdesk-'));
  const stateFile = path.join(dir, 'state.json');
  const backend = new OT.LocalBackend({ autoTick: false, minutes: 3000 });
  const s = await startServer({ port: 0, backend, stateFile, log: () => {} });
  t.after(() => s.close());
  const P = s.port, H = { 'X-TickDesk': '1' };

  const health = (await request(P, 'GET', '/api/health')).json();
  assert.equal(health.name, 'tickdesk');
  assert.equal(health.server, 'sim');

  const page = await request(P, 'GET', '/');
  assert.equal(page.status, 200);
  assert.match(page.body, /<title>TickDesk<\/title>/);
  assert.ok(page.body.includes('OT.STRATEGIES'), 'the page carries the backtester');

  const c = (await request(P, 'GET', '/api/candles?symbol=eth&tf=1h&limit=10')).json();
  assert.equal(c.symbolId, 2);
  assert.equal(c.candles.length, 10);

  const bt = (await request(P, 'GET', '/api/backtest?symbol=BTCUSD&tf=5m&strategy=macd&mode=both')).json();
  assert.equal(bt.ok, true);
  assert.equal(bt.strategy, 'macd');
  assert.ok(bt.equity.length <= 501);
  assert.equal((await request(P, 'GET', '/api/backtest?symbol=btc&strategy=bad')).status, 400);
  assert.equal((await request(P, 'GET', '/api/backtest?symbol=btc&fast=abc')).status, 400);
  assert.equal((await request(P, 'GET', '/api/strategies')).json().length, Object.keys(STRATEGIES).length);

  // POSTs need X-TickDesk and a same-origin Origin.
  assert.equal((await request(P, 'POST', '/api/orders?symbol=btc&side=LONG&qty=0.1')).status, 403);
  assert.equal((await request(P, 'POST', '/api/orders?symbol=btc&side=LONG&qty=0.1', { ...H, Origin: 'https://evil.example' })).status, 403);
  const ord = await request(P, 'POST', '/api/orders?symbol=btc&side=LONG&qty=0.1', H);
  assert.equal(ord.json().filled, true);
  assert.equal((await request(P, 'GET', '/api/candles?symbol=DOGE')).status, 400);
  // DNS rebinding: a request addressed to a domain name is refused without a token.
  assert.equal((await request(P, 'GET', '/api/health', { Host: 'evil.example' })).status, 403);

  await s.close();
  assert.ok(existsSync(stateFile), 'state is saved on shutdown');
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).engine.positions.length, 1);
});

test('server: a token guards every API call but health', async (t) => {
  const s = await startServer({ port: 0, token: 'sekret', backend: new OT.LocalBackend({ autoTick: false, minutes: 2000 }), stateFile: false, log: () => {} });
  t.after(() => s.close());
  assert.equal((await request(s.port, 'GET', '/api/health')).status, 200);
  assert.equal((await request(s.port, 'GET', '/api/account')).status, 401);
  assert.equal((await request(s.port, 'GET', '/api/account', { 'X-TickDesk-Token': 'sekret' })).status, 200);
  assert.equal((await request(s.port, 'GET', '/api/account?token=sekret')).status, 200);
});
