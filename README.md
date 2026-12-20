# ◢ TickDesk

**A self-hosted charting, paper-trading and backtesting terminal, with a command-line tool. Plain Node.js, zero dependencies.**

Candlestick charts, 8 indicators, 11 drawing tools, price alerts, bar replay, depth of market and a $100,000 paper account in the browser, plus a `tickdesk` CLI that trades, watches and backtests from your terminal. It runs on any machine with Node.js 22: no build step, no `npm install` and no API keys.

<img src="docs/screenshot.png" alt="TickDesk: BTCUSD 15-minute chart with EMA-cross backtest entries and exits marked on the candles, and the Backtest panel showing return, drawdown and win rate" width="100%">

## Quick start

```sh
git clone https://github.com/mediahbtn-in/open-tick.git
cd open-tick
node bin/tickdesk.mjs serve
```

Open **http://127.0.0.1:8080**. TickDesk streams real BTC, ETH, SOL and XRP prices from Binance's free public market data. If Binance can't be reached, it uses its built-in simulated market instead, and the badge at the top right says which one you're seeing.

To put `tickdesk` on your PATH, run `npm link` in the folder. The commands below assume it's there; otherwise use `node bin/tickdesk.mjs` in their place.

## What TickDesk adds to OpenTick

TickDesk is based on [OpenTick](https://github.com/RitOnchain/opentick) by RitOnchain (MIT). OpenTick's native server is written in Rattle, and building it means bootstrapping that compiler first: 4 to 6 hours and 32 GiB of RAM, on x86-64 Linux only. TickDesk keeps OpenTick's chart UI and its JavaScript engine (paper trading, indicators, alerts, replay) and builds a different tool around them:

| | |
|---|---|
| **Runs anywhere** | A Node.js server with no dependencies. It runs on Linux, macOS and Windows: clone it and run it |
| **Backtester** | 6 strategies (SMA cross, EMA cross, RSI, Bollinger, MACD, Donchian breakout), long-only or long and short, with fees. Signals act at the next bar's open, so a backtest never uses a price it couldn't have seen. You get return, buy-and-hold, max drawdown, win rate, profit factor, Sharpe and the trade list. Run it from the **Backtest** tab, where entries and exits are drawn on the chart, or with `tickdesk backtest` |
| **CLI** | `tickdesk` shows quotes, candles and the order book, places and closes orders, manages alerts, streams live prices and events (`watch`), and runs backtests. Add `--json` to any command for scripting |
| **Saved account** | Your paper account, orders and alerts are saved to `~/.tickdesk/state.json` and come back after a restart |
| **Webhooks** | Price alerts, stop-loss and take-profit closes, liquidations and rejected orders can POST to a Discord, Slack or other webhook |
| **Live data on the server** | The server can stream Binance prices itself, so the CLI, the webhooks and every browser share one live market |

## The CLI

```sh
tickdesk quotes                                   # every symbol: last, bid, ask, 24h change
tickdesk candles btc --tf 1h --limit 10           # recent candles with RSI
tickdesk book eth --levels 8                      # order book with spread and imbalance

tickdesk buy btc 0.25 --sl 95000 --tp 120000      # market long with stop loss and take profit
tickdesk sell eth 2 --price 4200                  # limit short
tickdesk buy sol 10 --stop 250 --price 251        # stop-limit
tickdesk account                                  # equity, positions, pending orders
tickdesk close 3 --qty 0.1                        # partial close; leave out --qty to close it all
tickdesk history

tickdesk alert btc 100000 --label "round number"  # alert when price crosses 100,000
tickdesk alerts
tickdesk watch                                    # live prices, equity and events until Ctrl-C

tickdesk strategies
tickdesk backtest btc --strategy ema-cross --fast 9 --slow 21 --tf 15m --mode both --trades
```

```
BTCUSD 15m · ema-cross fast=12 slow=26 · long and short
  Return         -3.24%        Buy and hold         +9.01%
  Final equity   $9,675.69     Max drawdown         -8.63%
  Trades         103           Win rate             29.1%
  Profit factor  0.84          Sharpe (annualised)  -1.62
  ▅▅▅▅▆▄▄▄▆▇▆▆▅▅▅▅▅▆▄▅▄▅▆▇▇▇▇█▇█▆▆▅▆▅▅▅▅▆▅▆▆▅▇▅▅▆▄▅▅▅▄▂▁  equity
```

Symbols can be written `btc`, `BTCUSD`, `BTCUSDT` or by id. Client commands talk to `http://127.0.0.1:8080` unless you pass `--url` or set `TICKDESK_URL`. If no server is running, `backtest` runs locally on simulated data.

| Strategy | Parameters | Rule |
|---|---|---|
| `sma-cross` | `--fast 10 --slow 30` | Long while the fast SMA is above the slow one; short (or flat) below |
| `ema-cross` | `--fast 12 --slow 26` | The same with EMAs |
| `rsi` | `--period 14 --lower 30 --upper 70` | Long below `lower`, short above `upper`, out at 50 |
| `bollinger` | `--period 20 --k 2` | Long below the lower band, short above the upper band, out at the middle |
| `macd` | `--fast 12 --slow 26 --signal 9` | Long while MACD is above its signal line; short (or flat) below |
| `breakout` | `--period 20` | Long on a close above the last N highs; short on a close below the last N lows |

Every backtest puts the whole account into each trade with no leverage and charges `--fee` basis points (default 4) on each entry and exit.

## Server options

| Flag | Environment | Default | |
|---|---|---|---|
| `--host` | `TICKDESK_HOST` | `127.0.0.1` | Use `0.0.0.0` to reach it from other devices, and set a token when you do |
| `--port` | `TICKDESK_PORT` | `8080` | |
| `--token` | `TICKDESK_TOKEN` | none | When set, every API call needs it. Open the page as `http://host:port/?token=…` |
| `--feed` | `TICKDESK_FEED` | `auto` | `live` (Binance only), `sim` (offline generator) or `auto` (Binance, falling back to sim) |
| `--state` / `--no-state` | `TICKDESK_STATE` | `~/.tickdesk/state.json` | Where the paper account and alerts are saved |
| `--webhook` | `TICKDESK_WEBHOOK` | none | URL to POST events to. The body has `content` (Discord), `text` (Slack) and the raw `event` |

```sh
TICKDESK_TOKEN=$(openssl rand -hex 16) tickdesk serve --host 0.0.0.0 --webhook https://discord.com/api/webhooks/…
```

### Docker

```sh
docker build -t tickdesk .
docker run --rm -p 127.0.0.1:8080:8080 -v tickdesk:/data tickdesk
```

### Security

The server keeps OpenTick's rules. It listens on `127.0.0.1` by default. Every `POST` must carry the `X-TickDesk` header, and its `Origin` must be the server itself, so a website you visit can't trade your account. Without a token, only requests addressed to `localhost` or an IP address are answered, which blocks DNS rebinding. Numbers are checked strictly, and prices must sit on the instrument's tick size.

## HTTP API

Everything the web UI and the CLI do goes through this API. Parameters go in the query string, and `symbol` can be a name or an id.

| Method | Path | Parameters |
|---|---|---|
| GET | `/api/health` | |
| GET | `/api/instruments` | |
| GET | `/api/candles` | `symbol`, `tf` (`1m` … `1w`), `limit`, indicator periods `sma`, `ema`, `bb`, `bbk`, `rsi`, `atr`, `stochk`, `stochd` |
| GET | `/api/dom` | `symbol`, `levels` |
| GET | `/api/account` | |
| GET | `/api/stream` | Server-Sent Events twice a second: quotes, account and events (`alert`, `close`, `rejected`) |
| GET | `/api/strategies` | |
| GET | `/api/backtest` | `symbol`, `tf`, `strategy`, `mode` (`long`/`both`), `limit`, `capital`, `fee`, and strategy parameters |
| POST | `/api/orders` | `symbol`, `side` (`LONG`/`SHORT`), `kind` (`MARKET`, `LIMIT`, `STOP`, `STOP_LIMIT`), `qty`, `price`, `stop`, `sl`, `tp` |
| POST | `/api/orders/cancel` | `id` |
| POST | `/api/positions/close` | `id`, `qty` (optional) |
| POST | `/api/positions/modify` | `id`, `sl`, `tp` |
| POST | `/api/account/reset` | |
| GET / POST | `/api/alerts` | List: `symbol`. Create: `symbol`, `kind`, `p1`, `t1`, `p2`, `t2`, `label` |
| POST | `/api/alerts/delete` | `id` |
| GET / POST | `/api/replay` | `symbol`, `action`, `tf`, `index`, `value` |

```sh
curl -X POST -H "X-TickDesk: 1" "http://127.0.0.1:8080/api/orders?symbol=btc&side=LONG&qty=0.1"
curl "http://127.0.0.1:8080/api/backtest?symbol=eth&tf=1h&strategy=rsi&mode=both"
```

## Static demo

`node tools/build.mjs` writes `docs/index.html`: the whole terminal in one file, backtester included. Served from GitHub Pages (Settings → Pages → `docs/` folder) or Vercel (import the repo; `vercel.json` sets everything up), it runs entirely in the visitor's browser on Binance data, or on simulated data when Binance can't be reached.

## Project layout

```
bin/tickdesk.mjs      CLI: serve, market data, trading, alerts, watch, backtest
src/server.mjs        HTTP + SSE server, security checks, feed selection
src/store.mjs         Saves and restores the paper account and alerts
src/webhook.mjs       Event messages and webhook delivery
src/backtest.mjs      Re-exports the backtester for Node
web/engine.js         Market data, indicators, paper-trading engine, alerts, replay (from OpenTick)
web/backtest.js       Strategies and backtester, shared by the server and the browser
web/terminal.src.html The web terminal
tools/build.mjs       Builds docs/index.html
test/                 Engine tests (from OpenTick) and TickDesk tests: npm test
```

## Disclaimer

TickDesk is a charting, paper-trading and research tool. Every trade is simulated, and past performance in a backtest says nothing about future results. Nothing here is financial advice.

## License

[MIT](LICENSE). TickDesk includes code from [OpenTick](https://github.com/RitOnchain/opentick), © RitOnchain, under the MIT license.
