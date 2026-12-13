// Second-wave paper bot for the pump.fun 6-hour replay (agent-fun/replay/v2).
//
// Idea: the first seconds of a new coin are mostly the creator and snipers
// fighting over a thin curve, and buying there means paying their exit. This
// bot waits for a second wave instead: a coin only becomes buyable once
// several distinct wallets have bought, nobody has dumped yet, the creator
// has not sold, and the real SOL reserve is deep enough that the per-order
// size cap (1% of real reserve) allows a meaningful ticket. Then it takes
// one fixed-size ticket per coin and manages the exit mechanically:
// take-profit, stop-loss, a trailing stop once the trade has worked, a hard
// hold cap, and an immediate exit if the creator sells.
//
// Paper money only: every order is decided from the hello/batch stream the
// harness sends (hello carries the caps and fees, each batch carries events,
// marks and fills for one slot) and returned as that batch's orders. No
// clock, no randomness, no network, no file I/O: the same stream always
// produces the same orders, which the replay's two executions require.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

// ---- ticket sizing -------------------------------------------------------
// One ticket per coin. The guardrails want a round trip of at least
// 0.01 SOL on at least 20 coins, so the floor is exactly that and the
// reserve gate below guarantees the size cap can reach it.
const TICKET_LAMPORTS = LAMPORTS_PER_SOL / 5n; // 0.20 SOL target
const MIN_TICKET_LAMPORTS = LAMPORTS_PER_SOL / 100n; // 0.01 SOL floor
// Keep most of the 10 SOL paper stack unspent: five open positions at most
// (hello.caps.max_open_positions) and each ticket small, so a bad hour
// cannot compound into a deep drawdown.

// ---- entry gates ---------------------------------------------------------
const MAX_AGE_SLOTS = 160; // only young coins: ~64 seconds of slots
const MIN_DISTINCT_BUYERS = 7; // second wave, not just creator + sniper
const MAX_DISTINCT_BUYERS = 40; // past this the move is crowded, skip
const MIN_REAL_RESERVE = (3n * LAMPORTS_PER_SOL) / 2n; // cap reaches 0.015
const MAX_REAL_RESERVE = 45n * LAMPORTS_PER_SOL; // late curves have no room
const MIN_PRICE_RATIO_BPS = 10_000; // not already dumped below creation
const MAX_PRICE_RATIO_BPS = 14_000; // not already up 40% from creation
const MAX_SELL_SHARE_BPS = 1_000; // sells under 10% of traded SOL so far
const MAX_CREATOR_BUY = 2n * LAMPORTS_PER_SOL; // creator did not load up

// ---- exit rules ----------------------------------------------------------
const TAKE_PROFIT_BPS = 1_800; // +18% over cost, sell everything
const STOP_LOSS_BPS = -700; // -7% under cost, sell everything
const TRAIL_ARM_BPS = 800; // trailing stop arms after +8%
const TRAIL_GIVEBACK_BPS = 500; // and exits on a 5-point giveback
const MAX_HOLD_SLOTS = 250; // ~100 seconds, then leave regardless
const STALE_SLOTS = 120; // no trade on the coin for this long: leave

const BUY_SLIPPAGE_BPS = 900; // tolerate the 2-slot latency, not a rug
const SELL_SLIPPAGE_BPS = 1_500; // exits matter more than price

interface Coin {
  mint: string;
  creator: string;
  createdSlot: number;
  // Creation price as virtual_quote / virtual_token, kept as a rational so
  // comparisons stay in bigint and never depend on float rounding.
  createQuote: bigint;
  createToken: bigint;
  buyers: Set<string>;
  buySol: bigint;
  sellSol: bigint;
  creatorBuySol: bigint;
  creatorSold: boolean;
  lastTradeSlot: number;
  decided: boolean; // bought, or permanently passed on
}

interface Held {
  entrySlot: number;
  peakValueBps: number; // best mark-to-cost ratio seen, in bps over cost
  sellSent: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();

function priceRatioBps(state: BotState, coin: Coin): number | null {
  const curve = state.curves.get(coin.mint);
  if (curve === undefined) return null;
  if (curve.virtual_token_reserves <= 0n || coin.createToken <= 0n) return null;
  // (vq/vt) / (cq/ct) in bps = vq*ct*10000 / (vt*cq)
  const num = curve.virtual_quote_reserves * coin.createToken * 10_000n;
  const den = curve.virtual_token_reserves * coin.createQuote;
  if (den <= 0n) return null;
  return Number(num / den);
}

// What the held tokens would fetch right now, as bps over their cost.
// Uses the curve's constant-product shape: selling t tokens into reserves
// (vq, vt) returns roughly vq*t/(vt+t) before fees; fees shave ~1.25%, so
// the exit thresholds are set a little wide to absorb that.
function valueBps(state: BotState, mint: string): number | null {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined) return null;
  if (pos.cost_lamports <= 0n || pos.token_amount <= 0n) return null;
  const proceeds =
    (curve.virtual_quote_reserves * pos.token_amount) /
    (curve.virtual_token_reserves + pos.token_amount);
  return Number((proceeds * 10_000n) / pos.cost_lamports) - 10_000;
}

function entryPasses(state: BotState, coin: Coin, slot: number): boolean {
  if (coin.decided || coin.creatorSold) return false;
  if (slot - coin.createdSlot > MAX_AGE_SLOTS) return false;
  if (coin.buyers.size < MIN_DISTINCT_BUYERS) return false;
  if (coin.buyers.size > MAX_DISTINCT_BUYERS) return false;
  if (coin.creatorBuySol > MAX_CREATOR_BUY) return false;
  const traded = coin.buySol + coin.sellSol;
  if (traded > 0n && Number((coin.sellSol * 10_000n) / traded) > MAX_SELL_SHARE_BPS) {
    return false;
  }
  const curve = state.curves.get(coin.mint);
  if (curve === undefined || curve.complete) return false;
  if (curve.real_quote_reserves < MIN_REAL_RESERVE) return false;
  if (curve.real_quote_reserves > MAX_REAL_RESERVE) return false;
  const ratio = priceRatioBps(state, coin);
  if (ratio === null) return false;
  if (ratio < MIN_PRICE_RATIO_BPS || ratio > MAX_PRICE_RATIO_BPS) return false;
  return true;
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const slot = batch.slot;
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Fold this batch's events into the per-coin tape first, so entry and
    // exit decisions see the same slot the harness just delivered.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          coins.set(e.mint, {
            mint: e.mint,
            creator: e.creator,
            createdSlot: e.slot,
            createQuote: BigInt(e.virtual_quote_reserves),
            createToken: BigInt(e.virtual_token_reserves),
            buyers: new Set<string>(),
            buySol: 0n,
            sellSol: 0n,
            creatorBuySol: 0n,
            creatorSold: false,
            lastTradeSlot: e.slot,
            decided: false,
          });
        }
      } else if (e.event === 'TradeEvent') {
        const coin = coins.get(e.mint);
        if (coin === undefined) continue; // created before we started
        coin.lastTradeSlot = e.slot;
        const sol = BigInt(e.quote_amount);
        if (e.is_buy) {
          coin.buySol += sol;
          if (e.user !== coin.creator) coin.buyers.add(e.user);
          else coin.creatorBuySol += sol;
        } else {
          coin.sellSol += sol;
          if (e.user === coin.creator) coin.creatorSold = true;
        }
      }
    }

    // Register positions the account now shows (buys that filled), and
    // forget coins that are fully closed.
    for (const mint of state.positions.keys()) {
      if (!held.has(mint)) {
        held.set(mint, { entrySlot: slot, peakValueBps: 0, sellSent: false });
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    // Exits first: freeing a slot matters more than opening a new one, and
    // a creator sell is the loudest signal on the tape.
    for (const [mint, h] of held) {
      if (orders.length >= maxOrders) break;
      if (h.sellSent) continue;
      const pos = state.positions.get(mint);
      if (pos === undefined || pos.token_amount <= 0n) continue;
      const coin = coins.get(mint);
      const curve = state.curves.get(mint);
      if (curve !== undefined && curve.complete) continue; // harness closes
      const value = valueBps(state, mint);
      if (value !== null && value > h.peakValueBps) h.peakValueBps = value;
      const age = slot - h.entrySlot;
      const stale = coin !== undefined && slot - coin.lastTradeSlot > STALE_SLOTS;
      const creatorOut = coin !== undefined && coin.creatorSold;
      const trailing =
        h.peakValueBps >= TRAIL_ARM_BPS &&
        value !== null &&
        value <= h.peakValueBps - TRAIL_GIVEBACK_BPS;
      const shouldSell =
        creatorOut ||
        stale ||
        age > MAX_HOLD_SLOTS ||
        (value !== null && value >= TAKE_PROFIT_BPS) ||
        (value !== null && value <= STOP_LOSS_BPS) ||
        trailing;
      if (!shouldSell) continue;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      h.sellSent = true;
    }

    // Entries: one ticket per coin, only while a position slot is free and
    // free cash covers the ticket plus its transaction fee.
    let slotsFree =
      state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    for (const coin of coins.values()) {
      if (orders.length >= maxOrders || slotsFree <= 0) break;
      if (coin.decided) continue;
      if (slot - coin.createdSlot > MAX_AGE_SLOTS) {
        coin.decided = true; // too old now, never revisit
        continue;
      }
      if (!entryPasses(state, coin, slot)) continue;
      const cap = state.maxBuyLamports(coin.mint);
      const amount = cap < TICKET_LAMPORTS ? cap : TICKET_LAMPORTS;
      if (amount < MIN_TICKET_LAMPORTS) continue; // wait for a deeper reserve
      if (free < amount + tx) break;
      orders.push({
        side: 'buy',
        mint: coin.mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      coin.decided = true;
      free -= amount + tx;
      slotsFree -= 1;
    }

    return orders;
  },
});
