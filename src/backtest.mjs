// The backtester lives in web/backtest.js so the browser and the server run the same code.
import { createRequire } from 'node:module';

const OT = createRequire(import.meta.url)('../web/backtest.js');
export const { backtest, STRATEGIES } = OT;
