/*
 * TickDesk backtester: runs a rule-based strategy over a list of candles and reports
 * trades, an equity curve and the usual statistics. Signals are computed on a bar's close
 * and filled at the next bar's open, so a strategy never trades on a price it could not
 * have seen. The same file runs in the server and in the browser.
 */
(function (root) {
  'use strict';
  const OT = typeof module !== 'undefined' && module.exports ? require('./engine.js') : root.OT;

  // Lines an indicator series up with the bars it came from: out[i] is the value at bars[i],
  // or NaN before the indicator has enough history.
  function align(bars, series) {
    const out = new Array(bars.length).fill(NaN);
    const at = new Map(series.map((p) => [p.t, p.v]));
    for (let i = 0; i < bars.length; i++) if (at.has(bars[i].t)) out[i] = at.get(bars[i].t);
    return out;
  }

  const num = (v, d) => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v)) ? d : Number(v));
  const int = (v, d, lo = 1, hi = 500) => {
    const n = Math.trunc(num(v, d));
    if (n < lo || n > hi) throw new Error(`Period ${n} is out of range (${lo} to ${hi})`);
    return n;
  };

  // Each strategy returns, for every bar, the position it wants after that bar closes:
  // 1 long, -1 short, 0 flat, or null to keep whatever it holds.
  const STRATEGIES = {
    'sma-cross': {
      about: 'Long while the fast SMA is above the slow SMA, short (or flat) below it',
      defaults: { fast: 10, slow: 30 },
      signals(bars, p) {
        const fast = int(p.fast, 10), slow = int(p.slow, 30);
        if (fast >= slow) throw new Error('fast must be smaller than slow');
        const f = align(bars, OT.sma(bars, fast)), s = align(bars, OT.sma(bars, slow));
        return bars.map((_, i) => (Number.isNaN(s[i]) ? 0 : f[i] > s[i] ? 1 : f[i] < s[i] ? -1 : null));
      },
    },
    'ema-cross': {
      about: 'Long while the fast EMA is above the slow EMA, short (or flat) below it',
      defaults: { fast: 12, slow: 26 },
      signals(bars, p) {
        const fast = int(p.fast, 12), slow = int(p.slow, 26);
        if (fast >= slow) throw new Error('fast must be smaller than slow');
        const f = align(bars, OT.ema(bars, fast)), s = align(bars, OT.ema(bars, slow));
        return bars.map((_, i) => (Number.isNaN(s[i]) ? 0 : f[i] > s[i] ? 1 : f[i] < s[i] ? -1 : null));
      },
    },
    rsi: {
      about: 'Mean reversion: long when RSI drops below lower, short when it rises above upper, out at 50',
      defaults: { period: 14, lower: 30, upper: 70 },
      signals(bars, p) {
        const period = int(p.period, 14), lower = num(p.lower, 30), upper = num(p.upper, 70);
        if (!(lower > 0 && lower < 50 && upper > 50 && upper < 100)) throw new Error('lower must be in 0-50 and upper in 50-100');
        const r = align(bars, OT.rsi(bars, period));
        let pos = 0;
        return r.map((v) => {
          if (Number.isNaN(v)) return 0;
          if (v < lower) pos = 1;
          else if (v > upper) pos = -1;
          else if ((pos === 1 && v >= 50) || (pos === -1 && v <= 50)) pos = 0;
          return pos;
        });
      },
    },
    bollinger: {
      about: 'Mean reversion: long below the lower band, short above the upper band, out at the middle',
      defaults: { period: 20, k: 2 },
      signals(bars, p) {
        const period = int(p.period, 20), k = num(p.k, 2);
        if (!(k > 0 && k <= 10)) throw new Error('k must be between 0 and 10');
        const b = OT.bollinger(bars, period, k);
        const up = align(bars, b.upper), mid = align(bars, b.middle), lo = align(bars, b.lower);
        let pos = 0;
        return bars.map((bar, i) => {
          if (Number.isNaN(mid[i])) return 0;
          if (bar.c < lo[i]) pos = 1;
          else if (bar.c > up[i]) pos = -1;
          else if ((pos === 1 && bar.c >= mid[i]) || (pos === -1 && bar.c <= mid[i])) pos = 0;
          return pos;
        });
      },
    },
    macd: {
      about: 'Long while MACD (12, 26) is above its 9-period signal line, short (or flat) below it',
      defaults: { fast: 12, slow: 26, signal: 9 },
      signals(bars, p) {
        const fast = int(p.fast, 12), slow = int(p.slow, 26), sig = int(p.signal, 9);
        if (fast >= slow) throw new Error('fast must be smaller than slow');
        const m = OT.macd(bars, fast, slow, sig);
        const line = align(bars, m.macd), signal = align(bars, m.signal);
        return bars.map((_, i) => (Number.isNaN(signal[i]) ? 0 : line[i] > signal[i] ? 1 : line[i] < signal[i] ? -1 : null));
      },
    },
    breakout: {
      about: 'Donchian breakout: long on a close above the last N highs, short on a close below the last N lows',
      defaults: { period: 20 },
      signals(bars, p) {
        const period = int(p.period, 20);
        let pos = 0;
        return bars.map((bar, i) => {
          if (i < period) return 0;
          let hi = -Infinity, lo = Infinity;
          for (let j = i - period; j < i; j++) { if (bars[j].h > hi) hi = bars[j].h; if (bars[j].l < lo) lo = bars[j].l; }
          if (bar.c > hi) pos = 1;
          else if (bar.c < lo) pos = -1;
          return pos;
        });
      },
    },
  };

  const BARS_PER_YEAR = { '1m': 525600, '5m': 105120, '15m': 35040, '30m': 17520, '1h': 8760, '4h': 2190, '1d': 365, '1w': 52 };

  /**
   * Runs `strategy` over `bars`.
   * opts: { strategy, params, mode: 'long' | 'both', capital, feeBps, tf }
   * The whole account is in the market while a position is open (no leverage), and every
   * entry and exit pays feeBps of the traded value.
   */
  function backtest(bars, opts = {}) {
    const name = opts.strategy || 'sma-cross';
    const strat = STRATEGIES[name];
    if (!strat) throw new Error(`Unknown strategy '${name}'. Choose one of: ${Object.keys(STRATEGIES).join(', ')}`);
    const mode = opts.mode === 'both' ? 'both' : 'long';
    const capital = num(opts.capital, 10000);
    const fee = num(opts.feeBps, 4) / 10000;
    if (!(capital > 0)) throw new Error('capital must be positive');
    if (!(fee >= 0 && fee < 0.05)) throw new Error('feeBps must be between 0 and 500');
    if (bars.length < 3) throw new Error('Not enough candles to backtest');

    const params = { ...strat.defaults, ...(opts.params || {}) };
    for (const k of Object.keys(params)) if (!(k in strat.defaults)) delete params[k];
    const raw = strat.signals(bars, params);
    const want = raw.map((s) => (s === -1 && mode === 'long' ? 0 : s));

    let cash = capital, pos = 0, units = 0, entryPrice = 0, entryT = 0, entryValue = 0;
    let held = 0, inMarket = 0;
    const trades = [], equity = [];
    const close = (price, t) => {
      const gross = pos === 1 ? units * price : units * (2 * entryPrice - price);
      const value = gross * (1 - fee);
      trades.push({ side: pos === 1 ? 'LONG' : 'SHORT', entryT, exitT: t, entry: entryPrice, exit: price,
        pnl: value - entryValue, returnPct: ((value - entryValue) / entryValue) * 100, bars: held });
      cash = value; pos = 0; units = 0;
    };
    const open = (side, price, t) => {
      entryValue = cash; units = (cash * (1 - fee)) / price; entryPrice = price; entryT = t; pos = side; held = 0; cash = 0;
    };
    const markValue = (price) => (pos === 0 ? cash : pos === 1 ? units * price : units * (2 * entryPrice - price));

    for (let i = 0; i < bars.length; i++) {
      const bar = bars[i];
      // Act on the previous bar's signal at this bar's open.
      if (i > 0) {
        const target = want[i - 1];
        if (target !== null && target !== pos) {
          if (pos !== 0) close(bar.o, bar.t);
          if (target !== 0) open(target, bar.o, bar.t);
        }
      }
      if (pos !== 0) { held++; inMarket++; }
      const v = markValue(bar.c);
      if (v <= 0 && pos !== 0) { close(bar.c, bar.t); } // a short can lose the whole stake
      equity.push({ t: bar.t, v: Math.max(0, v) });
    }
    const last = bars[bars.length - 1];
    const openTrade = pos !== 0 ? { side: pos === 1 ? 'LONG' : 'SHORT', entryT, entry: entryPrice, mark: last.c } : null;
    const final = equity[equity.length - 1].v;

    // Statistics.
    let peak = -Infinity, maxDd = 0;
    for (const e of equity) { if (e.v > peak) peak = e.v; if (peak > 0) maxDd = Math.max(maxDd, (peak - e.v) / peak); }
    const rets = [];
    for (let i = 1; i < equity.length; i++) if (equity[i - 1].v > 0) rets.push(equity[i].v / equity[i - 1].v - 1);
    const mean = rets.reduce((a, b) => a + b, 0) / (rets.length || 1);
    const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length || 1));
    const perYear = BARS_PER_YEAR[opts.tf] || 0;
    const wins = trades.filter((t) => t.pnl > 0), losses = trades.filter((t) => t.pnl <= 0);
    const grossWin = wins.reduce((a, t) => a + t.pnl, 0), grossLoss = -losses.reduce((a, t) => a + t.pnl, 0);

    return {
      strategy: name, about: strat.about, params, mode, tf: opts.tf || null,
      from: bars[0].t, to: last.t, bars: bars.length,
      capital, final,
      stats: {
        returnPct: (final / capital - 1) * 100,
        buyHoldPct: (last.c / bars[0].o - 1) * 100,
        trades: trades.length,
        winRatePct: trades.length ? (wins.length / trades.length) * 100 : 0,
        profitFactor: grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? Infinity : 0,
        avgTradePct: trades.length ? trades.reduce((a, t) => a + t.returnPct, 0) / trades.length : 0,
        bestTradePct: trades.length ? Math.max(...trades.map((t) => t.returnPct)) : 0,
        worstTradePct: trades.length ? Math.min(...trades.map((t) => t.returnPct)) : 0,
        maxDrawdownPct: maxDd * 100,
        sharpe: sd > 0 && perYear ? (mean / sd) * Math.sqrt(perYear) : 0,
        exposurePct: (inMarket / bars.length) * 100,
      },
      trades, openTrade, equity,
    };
  }

  // Every backend gets backtest(q): q has symbol, tf, strategy, mode, limit, capital, fee
  // and the strategy's own parameters (fast, slow, signal, period, lower, upper, k).
  const PARAM_KEYS = ['fast', 'slow', 'signal', 'period', 'lower', 'upper', 'k'];
  OT.LocalBackend.prototype.backtest = async function (q = {}) {
    const m = this.market(q.symbol);
    const tf = OT.TF_SECS[q.tf] ? q.tf : '15m';
    if (this.ensure) await this.ensure(m, tf);
    let bars = this.barsFor(m, tf, null);
    if (q.limit !== undefined && q.limit !== null && q.limit !== '') bars = bars.slice(-Math.min(20000, Math.max(50, Number(q.limit))));
    const params = {};
    for (const k of PARAM_KEYS) if (q[k] !== undefined && q[k] !== null && q[k] !== '') params[k] = Number(q[k]);
    const r = backtest(bars, { strategy: q.strategy || 'sma-cross', params, mode: q.mode, tf, capital: q.capital, feeBps: q.fee });
    // Keep the answer small: at most 500 equity points and the last 200 trades.
    const step = Math.max(1, Math.ceil(r.equity.length / 500));
    const equity = r.equity.filter((_, i) => i % step === 0 || i === r.equity.length - 1);
    return { ok: true, symbol: m.inst.symbol, simulated: this.source !== 'binance', ...r, equity, trades: r.trades.slice(-200) };
  };
  OT.RemoteBackend.prototype.backtest = function (q) { return this.get('/api/backtest', q); };
  OT.STRATEGIES = STRATEGIES;
  OT.backtest = backtest;
  if (typeof module !== 'undefined' && module.exports) module.exports = OT;
})(typeof window !== 'undefined' ? window : globalThis);
