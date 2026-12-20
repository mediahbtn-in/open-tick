#!/usr/bin/env node
// tickdesk: run the TickDesk server, or trade, chart and backtest from the terminal.
import { parseArgs } from 'node:util';
import { createRequire } from 'node:module';

const HELP = `TickDesk: self-hosted charting, paper trading and backtesting.

Usage: tickdesk <command> [options]

Server
  serve                         Start the server and web terminal
      --host HOST                 Listen address (default 127.0.0.1, env TICKDESK_HOST)
      --port PORT                 Port (default 8080, env TICKDESK_PORT)
      --feed auto|live|sim        Binance data, simulated data, or Binance with fallback (default auto)
      --state FILE                Where to keep the paper account (default ~/.tickdesk/state.json)
      --no-state                  Keep nothing between restarts
      --webhook URL               POST alerts, SL/TP closes and liquidations here (env TICKDESK_WEBHOOK)

Market
  quotes                        Prices, spread and 24h change for every symbol
  candles SYMBOL                Recent candles with RSI      [--tf 1h] [--limit 20]
  book SYMBOL                   Order book                   [--levels 10]
  watch                         Live quotes and events until Ctrl-C

Paper trading
  account                       Balance, positions and pending orders
  buy SYMBOL QTY                Long. Market unless [--price P] (limit) [--stop P] (stop; both = stop-limit) [--sl P] [--tp P]
  sell SYMBOL QTY               Short. Same options as buy
  close ID                      Close a position             [--qty Q for a partial close]
  cancel ID                     Cancel a pending order
  history                       Closed trades
  reset                         Back to $100,000

Alerts
  alert SYMBOL PRICE            Alert when price crosses PRICE  [--label TEXT]
  alerts                        List alerts
  unalert ID                    Delete an alert

Research
  strategies                    List backtest strategies and their parameters
  backtest SYMBOL               Backtest a strategy  [--strategy sma-cross] [--tf 15m] [--mode long|both]
                                [--fast N] [--slow N] [--period N] [--lower N] [--upper N] [--k N]
                                [--signal N] [--limit N] [--capital N] [--fee BPS] [--trades]
                                [--offline]  run here on simulated data, without a server

Client options: --url URL (env TICKDESK_URL, default http://127.0.0.1:8080), --token T (env TICKDESK_TOKEN), --json
Symbols: BTC, ETH, SOL, XRP (or BTCUSD, BTCUSDT, or the numeric id).`;

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    host: { type: 'string' }, port: { type: 'string' }, feed: { type: 'string' }, state: { type: 'string' },
    'no-state': { type: 'boolean' }, webhook: { type: 'string' }, url: { type: 'string' }, token: { type: 'string' },
    json: { type: 'boolean' }, tf: { type: 'string' }, limit: { type: 'string' }, levels: { type: 'string' },
    stop: { type: 'string' }, price: { type: 'string' }, sl: { type: 'string' }, tp: { type: 'string' }, qty: { type: 'string' }, label: { type: 'string' },
    strategy: { type: 'string' }, mode: { type: 'string' }, fast: { type: 'string' }, slow: { type: 'string' },
    period: { type: 'string' }, lower: { type: 'string' }, upper: { type: 'string' }, k: { type: 'string' }, signal: { type: 'string' },
    capital: { type: 'string' }, fee: { type: 'string' }, trades: { type: 'boolean' }, offline: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
  },
});
const [cmd, ...args] = positionals;
const env = process.env;
const BASE = (o.url || env.TICKDESK_URL || 'http://127.0.0.1:8080').replace(/\/$/, '');
const TOKEN = o.token || env.TICKDESK_TOKEN || '';

// ---------- formatting ----------
const color = process.stdout.isTTY && !env.NO_COLOR;
const paint = (code) => (s) => (color ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const green = paint(32), red = paint(31), dim = paint(2), bold = paint(1), yellow = paint(33);
const signed = (v, s = v) => (v > 0 ? green(s) : v < 0 ? red(s) : s);
const usd = (v) => (v < 0 ? '-$' : '$') + Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pct = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;
const px = (v) => (v >= 1000 ? v.toLocaleString('en-US', { maximumFractionDigits: 2 }) : v >= 1 ? v.toFixed(4).replace(/0+$/, '').replace(/\.$/, '') : v.toFixed(6).replace(/0+$/, ''));
const when = (sec) => new Date(sec * 1000).toISOString().replace('T', ' ').slice(0, 16);
// eslint-disable-next-line no-control-regex
const vis = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '').length;
function table(head, rows) {
  const w = head.map((h, i) => Math.max(vis(h), ...rows.map((r) => vis(r[i]))));
  // Numbers line up on the right, words on the left.
  const numeric = head.map((_, i) => rows.length > 0 && rows.every((r) => /^[\s$+\-−.,0-9%∞/]*$/.test(String(r[i]).replace(/\x1b\[[0-9;]*m/g, ''))));
  const line = (r) => r.map((c, i) => (numeric[i] ? ' '.repeat(w[i] - vis(c)) + c : String(c) + ' '.repeat(w[i] - vis(c)))).join('  ').trimEnd();
  console.log(dim(line(head)));
  for (const r of rows) console.log(line(r));
  if (!rows.length) console.log(dim('  (none)'));
}
const die = (msg) => { console.error(red(`error: ${msg}`)); process.exit(1); };
const need = (v, what) => (v === undefined || v === '' ? die(`missing ${what}. See: tickdesk help`) : v);

// ---------- API client ----------
async function api(method, path, params = {}) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  const headers = { 'X-TickDesk': '1' };
  if (TOKEN) headers['X-TickDesk-Token'] = TOKEN;
  let res;
  try {
    res = await fetch(`${BASE}${path}${qs.size ? '?' + qs : ''}`, { method, headers });
  } catch (err) {
    const e = new Error(`cannot reach TickDesk at ${BASE} (${err.cause?.code || err.message}). Start it with: tickdesk serve`);
    e.unreachable = true; throw e;
  }
  const body = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok || body.ok === false) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}
const get = (p, q) => api('GET', p, q), post = (p, q) => api('POST', p, q);
let instCache;
const instruments = async () => (instCache ??= await get('/api/instruments'));
const symName = async (id) => (await instruments()).find((i) => i.id === id)?.symbol || `#${id}`;
const out = async (data, pretty) => (o.json ? console.log(JSON.stringify(data, null, 2)) : pretty(data));

// ---------- commands ----------
const commands = {
  async serve() {
    const { startServer } = await import('../src/server.mjs');
    const host = o.host || env.TICKDESK_HOST || '127.0.0.1';
    const port = Number(o.port || env.TICKDESK_PORT || 8080);
    const token = TOKEN;
    const feed = o.feed || env.TICKDESK_FEED || 'auto';
    if (!['auto', 'live', 'sim'].includes(feed)) die('--feed must be auto, live or sim');
    const stateFile = o['no-state'] ? false : o.state || env.TICKDESK_STATE || undefined;
    const webhook = o.webhook || env.TICKDESK_WEBHOOK || '';
    console.log(dim(feed === 'sim' ? 'Generating market data…' : 'Connecting to market data…'));
    const s = await startServer({ host, port, token, feed, stateFile, webhook });
    const shown = host === '0.0.0.0' ? 'localhost' : host;
    console.log(`${bold('TickDesk')} on ${bold(`http://${shown}:${s.port}/${token ? '?token=' + token : ''}`)}`);
    console.log(`  market data: ${s.feed === 'live' ? green('Binance (live)') : yellow('simulated')}`);
    if (webhook) console.log(`  webhook: ${webhook.replace(/\/\/([^/]+)\/.*/, '//$1/…')}`);
    if (host !== '127.0.0.1' && host !== 'localhost' && !token) console.log(yellow('  warning: listening beyond this machine with no TICKDESK_TOKEN: anyone on the network can trade this account'));
    const stop = async () => { console.log(dim('\nSaving and shutting down…')); await s.close(); process.exit(0); };
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
  },

  async quotes() {
    await out(await instruments(), (list) => table(['SYMBOL', 'LAST', 'BID', 'ASK', 'SPREAD', '24H'],
      list.map((i) => [bold(i.symbol), px(i.last), px(i.bid), px(i.ask), px(i.ask - i.bid), signed(i.change24h, pct(i.change24h))])));
  },

  async candles() {
    const symbol = need(args[0], 'SYMBOL');
    const limit = Number(o.limit || 20);
    const r = await get('/api/candles', { symbol, tf: o.tf || '1h', limit: Math.max(10, limit) });
    const rsi = new Map(r.rsi.map((p) => [p.t, p.v]));
    const rows = r.candles.slice(-limit);
    const name = await symName(r.symbolId);
    await out(rows, () => {
      console.log(`${bold(name)} ${r.tf}`);
      table(['TIME (UTC)', 'OPEN', 'HIGH', 'LOW', 'CLOSE', 'CHG', 'VOLUME', 'RSI'], rows.map((c) => {
        const ch = ((c.c - c.o) / c.o) * 100;
        const rv = rsi.get(c.t);
        return [when(c.t), px(c.o), px(c.h), px(c.l), signed(ch, px(c.c)), signed(ch, pct(ch)), c.v.toFixed(2),
          rv === undefined ? '' : rv > 70 ? red(rv.toFixed(1)) : rv < 30 ? green(rv.toFixed(1)) : rv.toFixed(1)];
      }));
    });
  },

  async book() {
    const symbol = need(args[0], 'SYMBOL');
    const r = await get('/api/dom', { symbol, levels: Number(o.levels || 10) });
    await out(r, () => {
      const n = Math.max(r.asks.length, r.bids.length);
      const rows = [];
      for (let i = n - 1; i >= 0; i--) if (r.asks[i]) rows.push([red(px(r.asks[i].p)), r.asks[i].s.toFixed(4), dim(r.asks[i].c.toFixed(4))]);
      rows.push([dim('— spread ' + px(r.spread ?? (r.asks[0].p - r.bids[0].p)) + ' —'), '', '']);
      for (let i = 0; i < n; i++) if (r.bids[i]) rows.push([green(px(r.bids[i].p)), r.bids[i].s.toFixed(4), dim(r.bids[i].c.toFixed(4))]);
      table(['PRICE', 'SIZE', 'TOTAL'], rows);
      if (r.imbalance !== undefined) console.log(dim(`imbalance ${(r.imbalance * 100).toFixed(1)}% (positive = more bids)`));
    });
  },

  async account() {
    const r = await get('/api/account');
    await out(r, async () => {
      const a = r.account;
      console.log(`${bold('Equity')} ${usd(a.equity)}   balance ${usd(a.balance)}   unrealized ${signed(a.unrealizedPnl, usd(a.unrealizedPnl))}   realized ${signed(a.realizedPnl, usd(a.realizedPnl))}   fees ${usd(a.fees)}`);
      console.log(dim(`margin used ${usd(a.marginUsed)}   free ${usd(a.freeMargin)}`));
      console.log('\n' + bold('Positions'));
      const pos = [];
      for (const p of r.positions) pos.push([p.id, await symName(p.symbolId), p.side === 'LONG' ? green('LONG') : red('SHORT'), p.qty, px(p.entry), px(p.mark), p.sl ? px(p.sl) : '-', p.tp ? px(p.tp) : '-', signed(p.pnl, usd(p.pnl))]);
      table(['ID', 'SYMBOL', 'SIDE', 'QTY', 'ENTRY', 'MARK', 'SL', 'TP', 'PNL'], pos);
      console.log('\n' + bold('Pending orders'));
      const ord = [];
      for (const x of r.orders) ord.push([x.id, await symName(x.symbolId), x.side, x.kind + (x.triggered ? ' (triggered)' : ''), x.qty, x.limit ? px(x.limit) : '-', x.stop ? px(x.stop) : '-']);
      table(['ID', 'SYMBOL', 'SIDE', 'KIND', 'QTY', 'LIMIT', 'STOP'], ord);
    });
  },

  async buy() { await order('LONG'); },
  async sell() { await order('SHORT'); },

  async close() {
    const r = await post('/api/positions/close', { id: need(args[0], 'position ID'), qty: o.qty });
    await out(r, () => console.log(`${r.partial ? 'Partly closed' : 'Closed'} position ${args[0]}: ${signed(r.realizedPnl, usd(r.realizedPnl))} (fee ${usd(r.fee)})`));
  },
  async cancel() { const r = await post('/api/orders/cancel', { id: need(args[0], 'order ID') }); await out(r, () => console.log(`Cancelled order ${args[0]}`)); },
  async reset() { const r = await post('/api/account/reset'); await out(r, () => console.log('Account reset to $100,000')); },

  async history() {
    const r = await get('/api/account');
    await out(r.closed, async () => {
      const rows = [];
      for (const c of r.closed) rows.push([await symName(c.symbolId), c.side, c.qty, px(c.entry), px(c.exit), c.reason, signed(c.pnl, usd(c.pnl))]);
      table(['SYMBOL', 'SIDE', 'QTY', 'ENTRY', 'EXIT', 'REASON', 'PNL'], rows);
    });
  },

  async alert() {
    const symbol = need(args[0], 'SYMBOL'), price = need(args[1], 'PRICE');
    const r = await post('/api/alerts', { symbol, kind: 'horizontal', p1: price, label: o.label });
    await out(r, () => console.log(`Alert ${r.alert.id} set: ${symbol.toUpperCase()} crossing ${price}`));
  },
  async alerts() {
    const r = await get('/api/alerts');
    await out(r, async () => {
      const rows = [];
      for (const a of r) rows.push([a.id, await symName(a.symbolId), a.kind, a.kind === 'horizontal' ? px(a.p1) : `${px(a.p1)} → ${px(a.p2)}`, a.label || '']);
      table(['ID', 'SYMBOL', 'KIND', 'PRICE', 'LABEL'], rows);
    });
  },
  async unalert() { const r = await post('/api/alerts/delete', { id: need(args[0], 'alert ID') }); await out(r, () => console.log(`Deleted alert ${args[0]}`)); },

  async watch() {
    const { describeEvent } = await import('../src/webhook.mjs');
    const list = await instruments();
    const names = Object.fromEntries(list.map((i) => [i.id, i.symbol]));
    const res = await fetch(`${BASE}/api/stream${TOKEN ? '?token=' + encodeURIComponent(TOKEN) : ''}`, { headers: TOKEN ? { 'X-TickDesk-Token': TOKEN } : {} });
    if (!res.ok) die(`stream: HTTP ${res.status}`);
    const dec = new TextDecoder();
    let buf = '', lastDraw = 0;
    console.log(dim('Live quotes. Ctrl-C to stop.'));
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, i); buf = buf.slice(i + 2);
        if (!frame.startsWith('data: ')) continue;
        const p = JSON.parse(frame.slice(6));
        for (const e of p.events || []) console.log(`\n${yellow(new Date(p.t).toLocaleTimeString())} ${describeEvent(e, (id) => names[id] || `#${id}`)}`);
        if (o.json) { console.log(JSON.stringify(p)); continue; }
        if (p.t - lastDraw < 1000) continue;
        lastDraw = p.t;
        const q = p.quotes.map((x) => `${bold(names[x.id])} ${signed(x.change24h, px(x.last))}`).join('   ');
        const a = p.account;
        process.stdout.write(`\r${q}   ${dim('equity')} ${signed(a.unrealizedPnl, usd(a.equity))}${p.feed === 'stale' ? yellow(' (reconnecting)') : ''}\x1b[K`);
      }
    }
  },

  async strategies() {
    const { STRATEGIES } = await import('../src/backtest.mjs');
    const list = Object.entries(STRATEGIES).map(([name, s]) => ({ name, about: s.about, defaults: s.defaults }));
    await out(list, () => table(['STRATEGY', 'PARAMETERS', 'RULE'], list.map((s) => [bold(s.name), Object.entries(s.defaults).map(([k, v]) => `--${k} ${v}`).join(' '), s.about])));
  },

  async backtest() {
    const symbol = need(args[0], 'SYMBOL');
    const q = { symbol, strategy: o.strategy || 'sma-cross', tf: o.tf || '15m', mode: o.mode || 'long', limit: o.limit, capital: o.capital, fee: o.fee,
      fast: o.fast, slow: o.slow, period: o.period, lower: o.lower, upper: o.upper, k: o.k, signal: o.signal };
    let r;
    if (!o.offline) {
      try { r = await get('/api/backtest', q); } catch (err) { if (!err.unreachable) throw err; console.error(dim('No server running: backtesting on simulated data here. (Use --offline to skip this check.)')); }
    }
    if (!r) r = await offlineBacktest(q);
    await out(r, () => printBacktest(r));
  },

  help() { console.log(HELP); },
};

async function order(side) {
  const symbol = need(args[0], 'SYMBOL'), qty = need(args[1], 'QTY');
  // --price alone is a Limit, --stop alone a Stop, both a Stop-Limit that rests at --price once --stop trades.
  const kind = o.price && o.stop ? 'STOP_LIMIT' : o.price ? 'LIMIT' : o.stop ? 'STOP' : 'MARKET';
  const r = await post('/api/orders', { symbol, side, kind, qty, price: o.price, stop: o.stop, sl: o.sl, tp: o.tp });
  await out(r, () => console.log(`${side === 'LONG' ? green('BUY') : red('SELL')} ${qty} ${symbol.toUpperCase()} ${kind}: order ${r.orderId} ${r.filled ? 'filled' : 'pending'}`));
}

async function offlineBacktest(q) {
  const OT = createRequire(import.meta.url)('../web/backtest.js');
  const be = new OT.LocalBackend({ autoTick: false });
  const s = String(q.symbol).toUpperCase();
  const m = be.markets.find((x) => String(x.inst.id) === s || x.inst.symbol === s || x.inst.base === s || `${x.inst.base}USDT` === s);
  if (!m) die(`unknown symbol '${q.symbol}'`);
  return be.backtest({ ...q, symbol: m.inst.id });
}

function printBacktest(r) {
  const s = r.stats;
  const p = Object.entries(r.params).map(([k, v]) => `${k}=${v}`).join(' ');
  console.log(`${bold(r.symbol)}${r.simulated ? dim(' (simulated data)') : ''} ${r.tf} · ${bold(r.strategy)} ${p} · ${r.mode === 'both' ? 'long and short' : 'long only'}`);
  console.log(dim(`${r.about}\n${when(r.from)} → ${when(r.to)} UTC, ${r.bars} candles, fills at next open, ${o.fee ?? 4} bps fee per side`));
  console.log('');
  const rows = [
    ['Return', signed(s.returnPct, pct(s.returnPct)), 'Buy and hold', signed(s.buyHoldPct, pct(s.buyHoldPct))],
    ['Final equity', usd(r.final), 'Max drawdown', red(`-${s.maxDrawdownPct.toFixed(2)}%`)],
    ['Trades', String(s.trades), 'Win rate', `${s.winRatePct.toFixed(1)}%`],
    ['Profit factor', Number.isFinite(s.profitFactor) ? s.profitFactor.toFixed(2) : '∞', 'Sharpe (annualised)', s.sharpe.toFixed(2)],
    ['Avg trade', signed(s.avgTradePct, pct(s.avgTradePct)), 'Best / worst', `${pct(s.bestTradePct)} / ${pct(s.worstTradePct)}`],
    ['Time in market', `${s.exposurePct.toFixed(1)}%`, 'Open now', r.openTrade ? `${r.openTrade.side} from ${px(r.openTrade.entry)}` : 'flat'],
  ];
  for (const [a, b, c, d] of rows) console.log(`  ${a.padEnd(15)}${b + ' '.repeat(Math.max(1, 14 - vis(b)))}${c.padEnd(21)}${d}`);
  console.log('\n  ' + sparkline(r.equity.map((e) => e.v)) + dim('  equity'));
  if (o.trades) {
    console.log('');
    table(['ENTRY (UTC)', 'SIDE', 'ENTRY', 'EXIT', 'BARS', 'RETURN'], r.trades.map((t) => [when(t.entryT), t.side, px(t.entry), px(t.exit), t.bars, signed(t.returnPct, pct(t.returnPct))]));
  }
}

function sparkline(vals, width = 60) {
  if (!vals.length) return '';
  const step = Math.max(1, Math.ceil(vals.length / width));
  const pts = vals.filter((_, i) => i % step === 0);
  const lo = Math.min(...pts), hi = Math.max(...pts), bars = '▁▂▃▄▅▆▇█';
  const line = pts.map((v) => bars[hi > lo ? Math.round(((v - lo) / (hi - lo)) * 7) : 3]).join('');
  return vals[vals.length - 1] >= vals[0] ? green(line) : red(line);
}

if (o.version) {
  const { readFileSync } = await import('node:fs');
  console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
} else if (o.help || !cmd || cmd === 'help') {
  console.log(HELP);
} else if (!commands[cmd]) {
  die(`unknown command '${cmd}'. See: tickdesk help`);
} else {
  try { await commands[cmd](); } catch (err) { die(err.message); }
}
