// Sends price alerts, SL/TP closes, liquidations and rejected orders to a webhook.
// The body carries `content` (Discord), `text` (Slack, ntfy-style relays) and the raw
// event, so the same URL works with most chat tools and with your own code.
const num = (v) => (typeof v === 'number' ? Number(v.toPrecision(8)) : v);
const money = (v) => (v < 0 ? '-$' : '$') + Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function describeEvent(e, symbolName = (id) => `#${id}`) {
  if (e.type === 'alert') {
    return `🔔 ${symbolName(e.symbolId)} crossed ${num(e.linePrice)}${e.label ? ` (${e.label})` : ''}: now ${num(e.price)}`;
  }
  if (e.type === 'close') {
    const p = e.position;
    const why = { STOP_LOSS: 'stop loss hit', TAKE_PROFIT: 'take profit hit', LIQUIDATION: 'liquidated' }[p.reason] || 'closed';
    return `${p.pnl >= 0 ? '✅' : '❌'} ${symbolName(p.symbolId)} ${p.side} ${p.qty} ${why} at ${num(p.exit)}: ${money(p.pnl)}`;
  }
  if (e.type === 'rejected') {
    const o = e.order;
    return `⚠️ ${symbolName(o.symbolId)} ${o.kind} ${o.side} ${o.qty} rejected: not enough margin when its price came`;
  }
  return `${e.type}`;
}

export function webhookSender(url, { symbolName, fetchImpl = fetch, log = console.error, timeoutMs = 5000 } = {}) {
  return async (event) => {
    const text = describeEvent(event, symbolName);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, {
        method: 'POST', signal: ctl.signal,
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'tickdesk' },
        body: JSON.stringify({ content: text, text, event }),
      });
      if (!res.ok) log(`webhook: HTTP ${res.status} for ${event.type} event`);
    } catch (err) {
      log(`webhook: ${err.name === 'AbortError' ? 'timed out' : err.message}`);
    } finally { clearTimeout(timer); }
  };
}
