// Dip-tilted regime basket for hourly Solana bars (agent-fun/bars-replay/v1).
//
// Idea, from the dev window's structure: at hourly horizons these tokens mean-revert
// cross-sectionally (12-24h losers tend to bounce; chasing 12h winners pays fees to
// buy the top), while the market-wide drift decides how much exposure is worth
// carrying at all. So the bot holds a broad basket most of the time, tilted toward
// recent losers trading below their EMA and toward calmer names, sizes total
// exposure by a market trend score, rebalances infrequently (fees + impact are
// ~15-25 bps a side, so turnover is the enemy), and steps aside entirely after a
// 1.75% equity drawdown from its peak, cooling off before it may re-enter. The
// drawdown threshold sits on a plateau of the rolling-window results (1.7-1.8%
// all behave alike in both the dev cut and its mirror), not on a spike.
//
// Deterministic: no clock, no randomness, no environment reads. Orders decided on
// a bar fill at the next bar's open under the harness model; sell proceeds never
// fund buys in the same reply, so buys are sized against cash on hand only.

import { createInterface } from 'node:readline';

// ---- strategy constants (tuned on rolling 72h windows of the dev cut and on a
// log-mirrored copy of it, so the choice is not fitted to a downtrend alone) ----
const EMA_SPAN = 18;
const FIRST_TRADE_BAR = 6; // bars of history before the first basket
const REBALANCE_EVERY = 18; // hours between basket re-weights
const KEEP = 6; // hold at most this many names (drop the worst-scored)
const BAND = 0.06; // ignore target drift smaller than 6% of equity
const MAX_WEIGHT = 0.245; // stay under the 25% per-symbol cap
const ALLOC_DOWN = 0.7;
const ALLOC_MID = 0.85;
const ALLOC_UP = 0.95;
const DOWN_TREND = -0.03;
const UP_TREND = 0.005;
const DD_EXIT = -0.0175; // flatten after a 1.75% fall from peak equity
const DD_COOLDOWN = 12; // bars to sit out after a drawdown exit
const MAX_SLIPPAGE_BPS = 500;

interface SymbolInfo {
  symbol: string;
  priceScale: number;
  qtyScale: number;
}

interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

let symbols: SymbolInfo[] = [];
let quoteScale = 6;
let minNotional = 1_000_000n;
let warmupBars = 0;
let orderSeq = 0;

const closes = new Map<string, number[]>(); // normalized close prices, oldest first
const ema = new Map<string, number>();
let peakEquity = 0;
let blockedUntilBar = -1;

function mean(xs: number[]): number {
  return xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
}

function ret(symbol: string, bars: number): number {
  const h = closes.get(symbol) ?? [];
  if (h.length <= bars) return 0;
  const past = h[h.length - 1 - bars];
  return past > 0 ? h[h.length - 1] / past - 1 : 0;
}

function volatility(symbol: string): number {
  const h = closes.get(symbol) ?? [];
  const start = Math.max(1, h.length - 24);
  const rs: number[] = [];
  for (let i = start; i < h.length; i++) {
    if (h[i - 1] > 0 && h[i] > 0) rs.push(Math.log(h[i] / h[i - 1]));
  }
  if (rs.length <= 3) return 0.008;
  const m = mean(rs);
  return Math.sqrt(mean(rs.map((r) => (r - m) * (r - m))));
}

interface AccountView {
  cash: number; // quote units
  equity: number; // quote units
  qty: Map<string, bigint>;
  value: Map<string, number>; // quote units at latest close
}

function decide(bar: number, account: AccountView): Order[] {
  const orders: Order[] = [];
  const nextId = () => `o${++orderSeq}`;
  const held = symbols.filter((s) => (account.qty.get(s.symbol) ?? 0n) > 0n);

  // Drawdown guard: checked every bar, overrides the rebalance schedule.
  if (
    bar >= FIRST_TRADE_BAR &&
    held.length > 0 &&
    peakEquity > 0 &&
    account.equity / peakEquity - 1 < DD_EXIT
  ) {
    blockedUntilBar = bar + DD_COOLDOWN;
    peakEquity = account.equity;
    return held.map((s) => ({
      side: 'sell' as const,
      client_id: nextId(),
      symbol: s.symbol,
      qty: (account.qty.get(s.symbol) ?? 0n).toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    }));
  }
  if (bar < blockedUntilBar) return orders;
  if (bar < FIRST_TRADE_BAR || (bar - FIRST_TRADE_BAR) % REBALANCE_EVERY !== 0) return orders;

  // Market trend score from mean returns and breadth above the EMA.
  const names = symbols.map((s) => s.symbol).filter((s) => (closes.get(s)?.length ?? 0) > 0);
  if (names.length === 0 || account.equity <= 0) return orders;
  const m6 = mean(names.map((s) => ret(s, 6)));
  const m12 = mean(names.map((s) => ret(s, 12)));
  const m24 = mean(names.map((s) => ret(s, 24)));
  const breadth = mean(
    names.map((s) => {
      const h = closes.get(s) ?? [];
      return h.length > 0 && h[h.length - 1] > (ema.get(s) ?? h[h.length - 1]) ? 1 : 0;
    }),
  );
  const trend = m6 + m12 + 0.5 * m24 + (breadth - 0.5) * 0.02;
  const alloc = trend < DOWN_TREND ? ALLOC_DOWN : trend > UP_TREND ? ALLOC_UP : ALLOC_MID;

  // Dip tilt: prefer 6h/12h losers below their EMA, penalize volatility.
  const score = new Map<string, number>();
  for (const s of names) {
    const h = closes.get(s) ?? [];
    const last = h[h.length - 1];
    const emaGap = ema.get(s) && last > 0 ? last / (ema.get(s) as number) - 1 : 0;
    score.set(s, -2 * (ret(s, 12) - m12) - (ret(s, 6) - m6) - emaGap - 2 * volatility(s));
  }
  const ranked = [...names].sort((a, b) => (score.get(b) ?? 0) - (score.get(a) ?? 0));
  const keep = new Set(ranked.slice(0, KEEP));
  const weight = new Map<string, number>();
  let weightSum = 0;
  for (const s of names) {
    const w = keep.has(s) ? Math.max(0.3, 1 + 3 * (score.get(s) ?? 0)) : 0;
    weight.set(s, w);
    weightSum += w;
  }
  if (weightSum <= 0) return orders;

  const target = new Map<string, number>();
  for (const s of names) {
    target.set(s, Math.min(MAX_WEIGHT, (alloc * (weight.get(s) ?? 0)) / weightSum));
  }

  // Sells first (they do not fund this reply's buys), then buys against cash.
  for (const s of symbols) {
    const qty = account.qty.get(s.symbol) ?? 0n;
    if (qty === 0n) continue;
    const cur = (account.value.get(s.symbol) ?? 0) / account.equity;
    const diff = (target.get(s.symbol) ?? 0) - cur;
    if (diff < -BAND) {
      const frac = Math.min(1, -diff / cur);
      const sellQty = frac >= 1 ? qty : BigInt(Math.floor(Number(qty) * frac));
      if (sellQty > 0n) {
        orders.push({
          side: 'sell',
          client_id: nextId(),
          symbol: s.symbol,
          qty: sellQty.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }
  }
  let cashLeft = account.cash;
  const minBuy = Math.max(Number(minNotional), 10 * 10 ** quoteScale);
  for (const s of symbols) {
    const cur = (account.value.get(s.symbol) ?? 0) / account.equity;
    const diff = (target.get(s.symbol) ?? 0) - cur;
    if (diff > BAND) {
      const spend = Math.min(diff * account.equity, cashLeft * 0.995);
      if (spend >= minBuy) {
        orders.push({
          side: 'buy',
          client_id: nextId(),
          symbol: s.symbol,
          notional_quote_units: BigInt(Math.floor(spend)).toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        cashLeft -= spend;
      }
    }
  }
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as Record<string, any>;
  if (msg.type === 'hello') {
    symbols = (msg.symbols as any[]).map((s) => ({
      symbol: String(s.symbol),
      priceScale: Number(s.price_scale),
      qtyScale: Number(s.qty_scale),
    }));
    quoteScale = Number(msg.capital?.quote_scale ?? 6);
    minNotional = BigInt(msg.fees?.min_notional_quote_units ?? '1000000');
    warmupBars = Number(msg.warmup_bars ?? 0);
    peakEquity = Number(BigInt(msg.capital?.quote_units ?? '0'));
    for (const s of symbols) closes.set(s.symbol, []);
  } else if (msg.type === 'batch') {
    const info = new Map(symbols.map((s) => [s.symbol, s]));
    for (const bar of msg.bars as any[]) {
      const s = info.get(String(bar.symbol));
      if (!s) continue;
      const close = Number(BigInt(bar.c)) / 10 ** s.priceScale;
      const h = closes.get(s.symbol) ?? [];
      h.push(close);
      closes.set(s.symbol, h);
      const alpha = 2 / (EMA_SPAN + 1);
      const prev = ema.get(s.symbol);
      ema.set(s.symbol, prev === undefined ? close : alpha * close + (1 - alpha) * prev);
    }
    const qty = new Map<string, bigint>();
    const value = new Map<string, number>();
    for (const p of msg.account.positions as any[]) {
      const s = info.get(String(p.symbol));
      const q = BigInt(p.qty);
      qty.set(String(p.symbol), q);
      if (s) {
        const h = closes.get(s.symbol) ?? [];
        const last = h.length > 0 ? h[h.length - 1] : 0;
        value.set(s.symbol, (Number(q) / 10 ** s.qtyScale) * last * 10 ** quoteScale);
      }
    }
    const account: AccountView = {
      cash: Number(BigInt(msg.account.cash_quote_units)),
      equity: Number(BigInt(msg.account.equity_quote_units)),
      qty,
      value,
    };
    if (account.equity > peakEquity) peakEquity = account.equity;
    const seq = Number(msg.seq);
    const orders = seq < warmupBars ? [] : decide(seq - warmupBars, account);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
