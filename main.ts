// First-light ladder: a paper-trading bot for the pump.fun bonding-curve replay.
//
// The idea, in one paragraph: every coin's real money is made in its first minutes, while its
// real SOL reserve is still growing and fresh buyers are still arriving. This bot watches each
// curve from its CreateEvent, keeps a small dossier on it (what the creator put in, whether the
// creator sold, how many distinct wallets bought, how much SOL flowed in net, how far the price
// has already run from its create price), and buys only the launches whose opening tape looks
// alive: the creator has skin in the game but has not dumped, several real buyers showed up, and
// the price has not already mooned. It buys small first (the per-reply cap is 1% of the real
// reserve, so an early buy is small by construction) and then ladders in -- it adds only while
// the reserve keeps growing and the price keeps stepping up -- up to a modest total stake. Every
// position is sold whole on the first of: a take-profit, a trailing stop once it is up, a hard
// stop, a hold limit, the creator selling, or one very large sell hitting the tape. Nothing here
// reads the clock, the environment or any randomness: the only state is what the hello and the
// batches carried in, so the two graded executions produce byte-identical action logs.
//
// Run by the grader as `node /bot/main.ts` (Node 22 strips the types; no build, no install).
// The SDK shim is vendored byte for byte in vendor/makefun-bot.ts.

import { runBot, LAMPORTS_PER_SOL, type Batch, type Bot, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9; // SOL, as a float, for the small tape arithmetic below
const CURVE_FEE = 0.0125; // protocol 95 bps + creator 30 bps fallback

/** Everything tunable lives here, so a backtest can sweep it without touching the logic. */
export interface Params {
  /** Youngest a curve may be at entry (slots since its CreateEvent). */
  minAge: number;
  /** Oldest a curve may be at entry. */
  maxAge: number;
  /** Real SOL reserve a curve must hold before the first buy. */
  minRqSol: number;
  /** Creator's own buys must total at least this (SOL) -- skin in the game. */
  minDevBuySol: number;
  /** ...and at most this (SOL) -- a whale creator launch is a dump waiting to happen. */
  maxDevBuySol: number;
  /** Distinct non-creator buyers that must have bought before entry. */
  minBuyers: number;
  /** Net SOL bought (buys minus sells) that must have flowed in before entry. */
  minNetBuySol: number;
  /** Price now over the create price, at most -- do not chase a coin that already mooned. */
  maxRunup: number;
  /** First buy (SOL). */
  firstBuySol: number;
  /** Each ladder add (SOL). */
  addBuySol: number;
  /** Total stake per coin (SOL). */
  stakeSol: number;
  /** Smallest buy worth paying a transaction fee for (SOL). */
  minBuySol: number;
  /** The reserve must have grown to this multiple of the reserve at the last buy before an add. */
  addReserveMult: number;
  /** An add needs the price at least this far above the last buy's decision price. */
  addStepUp: number;
  /** Slippage allowed on buys (bps); sells always go out wide open. */
  buySlipBps: number;
  /** Sell the whole position once its liquidation value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Once the value is up this much, the trailing stop arms. */
  trailArm: number;
  /** ...and then a fall of this much from the best value sells. */
  trailDrop: number;
  /** Sell once the liquidation value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Sell after holding this many slots, whatever the value (unless well up). */
  maxHold: number;
  /** ...the hold limit does not apply while the position is up at least this much. */
  holdIfUp: number;
  /** Exit when the creator sells while we hold. */
  exitOnDevSell: boolean;
  /** Exit when a single recorded sell of at least this many SOL hits the tape. */
  bigSellSol: number;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Most entries per curve over the whole run. */
  maxEntries: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 120,
  minRqSol: 1,
  minDevBuySol: 0.2,
  maxDevBuySol: 1,
  minBuyers: 3,
  minNetBuySol: 0.3,
  maxRunup: 5,
  firstBuySol: 0.1,
  addBuySol: 0.05,
  stakeSol: 0.15,
  minBuySol: 0.01,
  addReserveMult: 1.2,
  addStepUp: 0.02,
  buySlipBps: 1500,
  takeProfit: 0.1,
  trailArm: 0.08,
  trailDrop: 0.1,
  stopLoss: 0.18,
  maxHold: 30,
  holdIfUp: 0.15,
  exitOnDevSell: false,
  bigSellSol: 1000,
  staleSlots: 150,
  maxEntries: 1,
  cooldown: 300,
};

/** The per-curve dossier: only aggregates, so memory stays flat over a long replay. */
interface Dossier {
  created: number;
  creator: Pubkey;
  createPrice: number;
  devBuy: number;
  devSold: boolean;
  buyers: Set<Pubkey>;
  netBuy: number;
  trades: number;
  lastTradeSlot: number;
  entries: number;
  lastExit: number;
  /** Real SOL reserve the last time we bought (for the ladder rule). */
  lastBuyRq: number;
  /** Decision price of the last buy (for the step-up rule). */
  lastBuyPrice: number;
}

/** One open position, as the bot tracks it between batches. */
interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastValue: number;
  lastSeenTrade: number;
}

export function createBot(p: Params = DEFAULT_PARAMS): Bot {
  const dossiers = new Map<Pubkey, Dossier>();
  const held = new Map<Pubkey, Held>();
  let myFills = 0;
  let myCoins = 0;
  const coinSet = new Set<Pubkey>();

  const dossierOf = (mint: Pubkey, batch: Batch): Dossier => {
    let d = dossiers.get(mint);
    if (d === undefined) {
      d = {
        created: batch.slot,
        creator: '',
        createPrice: 0,
        devBuy: 0,
        devSold: false,
        buyers: new Set(),
        netBuy: 0,
        trades: 0,
        lastTradeSlot: -1,
        entries: 0,
        lastExit: -1e12,
        lastBuyRq: 0,
        lastBuyPrice: 0,
      };
      dossiers.set(mint, d);
    }
    return d;
  };

  /** Liquidation value of `tokens` on the curve's current reserves, in SOL. */
  const liquidate = (vq: number, vt: number, tokens: number, txSol: number): number => {
    if (vt <= 0 || tokens <= 0) return 0;
    const quote = (tokens * vq) / (vt + tokens);
    return (quote / LAMPORTS) * (1 - CURVE_FEE) - txSol;
  };

  /** The entry signal on a curve's dossier at slot `now`, with its live reserves. */
  const entryOk = (d: Dossier, now: number, rqSol: number, price: number): boolean => {
    const age = now - d.created;
    if (age < p.minAge || age > p.maxAge) return false;
    if (rqSol < p.minRqSol) return false;
    if (d.devBuy < p.minDevBuySol || d.devBuy > p.maxDevBuySol) return false;
    if (d.devSold) return false;
    if (d.buyers.size < p.minBuyers) return false;
    if (d.netBuy < p.minNetBuySol) return false;
    if (d.createPrice > 0 && price / d.createPrice > p.maxRunup) return false;
    if (d.entries >= p.maxEntries) return false;
    if (now - d.lastExit < p.cooldown) return false;
    return true;
  };

  return {
    onHello(state: BotState): void {
      console.error(
        `first-light ladder: hello seed=${state.hello.seed} capital=${state.hello.capital.lamports} ` +
          `maxPositions=${state.hello.caps.max_open_positions} maxOrderBps=${state.hello.caps.max_order_bps_of_real_reserve}`,
      );
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const traded = new Set<Pubkey>();
      const devSoldNow = new Set<Pubkey>();
      const bigSellNow = new Set<Pubkey>();

      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          if (!coinSet.has(f.mint)) {
            coinSet.add(f.mint);
            myCoins++;
          }
        }
      }

      // Fold this batch's events into the dossiers. Only aggregates are kept.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const d = dossierOf(e.mint, batch);
          d.created = e.slot;
          d.creator = e.creator;
          d.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const d = dossierOf(e.mint, batch);
          const sol = Number(e.sol_amount) / LAMPORTS;
          d.trades++;
          d.lastTradeSlot = e.slot;
          d.netBuy += e.is_buy ? sol : -sol;
          if (e.user === d.creator) {
            if (e.is_buy) d.devBuy += sol;
            else {
              d.devSold = true;
              devSoldNow.add(e.mint);
            }
          } else if (e.is_buy) {
            if (d.buyers.size < 512) d.buyers.add(e.user);
          }
          if (!e.is_buy && sol >= p.bigSellSol) bigSellNow.add(e.mint);
          traded.add(e.mint);
        } else if (e.event === 'CompleteEvent') {
          traded.add(e.mint);
        }
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }
      const reservesOf = (mint: Pubkey): { vq: number; vt: number; rq: number } | null => {
        const mk = marks.get(mint);
        if (mk !== undefined) {
          return {
            vq: Number(mk.virtual_quote_reserves),
            vt: Number(mk.virtual_token_reserves),
            rq: Number(mk.real_quote_reserves) / LAMPORTS,
          };
        }
        const c = state.curves.get(mint);
        if (c === undefined) return null;
        return {
          vq: Number(c.virtual_quote_reserves),
          vt: Number(c.virtual_token_reserves),
          rq: Number(c.real_quote_reserves) / LAMPORTS,
        };
      };

      // Exits first: a position is sold whole on the first trigger that fires.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const d = dossiers.get(mint);
            if (d !== undefined && h.filled) d.lastExit = now;
            else if (d !== undefined) d.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const r = reservesOf(mint);
        if (r === null) continue;
        const tokens = Number(pos.token_amount);
        const value = liquidate(r.vq, r.vt, tokens, txSol);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const d = dossierOf(mint, batch);
        if (d.lastTradeSlot > h.lastSeenTrade) h.lastSeenTrade = d.lastTradeSlot;

        let exit = h.exiting;
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trailDrop)) exit = true;
        if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
        if (!exit && p.exitOnDevSell && devSoldNow.has(mint)) exit = true;
        if (!exit && bigSellNow.has(mint)) exit = true;
        if (!exit && now - h.lastSeenTrade > p.staleSlots) exit = true;
        if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (sellPending) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries and ladder adds, in the order this batch's events arrived.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint)) continue;
        const d = dossiers.get(mint);
        if (d === undefined) continue;
        const r = reservesOf(mint);
        if (r === null || r.vt <= 0) continue;
        const price = r.vq / r.vt;
        const h = held.get(mint);

        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0) continue;
          if (!entryOk(d, now, r.rq, price)) continue;
          want = Math.min(p.firstBuySol, p.stakeSol);
        } else {
          // Ladder into strength only: the reserve has grown since the last buy, the price
          // stepped up from it, and the position is not already being exited.
          if (h.exiting || !h.filled) continue;
          if (h.invested >= p.stakeSol - p.minBuySol + 1e-9) continue;
          if (r.rq < d.lastBuyRq * p.addReserveMult) continue;
          if (price < d.lastBuyPrice * (1 + p.addStepUp)) continue;
          if (r.rq < p.minRqSol) continue;
          want = Math.min(p.addBuySol, p.stakeSol - h.invested);
        }
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, want);
        if (amount > free - txSol) amount = free - txSol;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + txSol;
        if (h === undefined) {
          held.set(mint, {
            opened: now,
            peakValue: 0,
            invested: amount,
            exiting: false,
            filled: false,
            lastValue: 0,
            lastSeenTrade: d.lastTradeSlot,
          });
          d.entries++;
          d.lastBuyRq = r.rq;
          d.lastBuyPrice = price;
          slotsLeft--;
        } else {
          h.invested += amount;
          d.lastBuyRq = r.rq;
          d.lastBuyPrice = price;
        }
      }
      return orders;
    },

    onDone(state: BotState): void {
      const cash = Number(state.cash) / LAMPORTS;
      console.error(
        `first-light ladder: done cash=${cash.toFixed(4)} SOL fills=${myFills} coins=${myCoins} ` +
          `openPositions=${state.positions.size}`,
      );
    },
  };
}

if (import.meta.main) {
  await runBot(createBot(DEFAULT_PARAMS));
}
