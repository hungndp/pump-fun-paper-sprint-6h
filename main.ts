// Pump.fun Paper Sprint bot: proven-runner pullback scalp with a guardrail pacer.
//
// Idea in one line: never buy a launch. Buy only a coin that has already run
// hard off its create price, pulled back 12-35% from a FRESH high while
// buyers are stepping back in, and whose creator has not sold. Take half off
// at +8%, let the rest ride to a mechanical stop / stall / breakdown exit.
// A small breadth tier takes the same shape at 0.03 SOL on coins the main
// tier passes over. On top of both sits a pacer: the guardrail needs a
// >=0.01 SOL round trip on >=20 coins, and the final window is only six
// hours, so if completed-plus-committed round trips fall behind a slot
// pace that reaches 20 well inside six hours of dev-rate slots, the bot
// adds cheap 0.02 SOL quick flips on liquid, buy-pressured coins until the
// pace is restored. Sizing is cash-heavy on purpose: at most five open
// positions of at most 0.15 SOL against 10 SOL capital keeps drawdown in
// single digits even if every open position goes to zero.
//
// Deterministic: no clock, no environment, no randomness. Every decision
// is a pure function of the batches seen so far, in batch order.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- strategy parameters (tuned on the kit dev window; see README) ----
const P = {
  // main tier
  mainStakeSol: 0.15,
  mainMinRealSol: 15,
  mainMaxRealSol: 120,
  minAgeSlots: 40,
  maxAgeSlots: 1800,
  minRunUp: 2.5, // recent high vs create price
  minNowMultiple: 1.8, // current price vs create price
  dipMin: 0.12,
  dipMax: 0.35,
  highWindowSlots: 240,
  highFreshSlots: 40,
  flowTrades: 12,
  flowMinBuys: 7,
  flowMinNetSol: 0.3,
  maxSingleSellSol: 2,
  tp1Ratio: 1.08, // sell half here
  stopRatio: 0.94,
  stallSlots: 60,
  stallBelowRatio: 1.02,
  hardHoldSlots: 450,
  breakdownFromHigh: 0.25,
  // breadth tier
  breadthStakeSol: 0.03,
  breadthMinRealSol: 12,
  breadthMinRunUp: 1.5,
  breadthDipMax: 0.45,
  breadthTpRatio: 1.05,
  breadthHardHoldSlots: 90,
  // pacer tier (guardrail insurance, not an edge claim)
  pacerStakeSol: 0.011,
  pacerMinRealSol: 4,
  pacerMinAgeSlots: 100,
  pacerMinMultiple: 1.5,
  pacerTpRatio: 1.03,
  pacerStopRatio: 0.97,
  pacerHardHoldSlots: 25,
  paceSlotsPerTrip: 4500, // 20 trips by ~90k slots, inside a 6h window
  paceTargetCap: 22,
  paceStartSlots: 10000,
  // risk
  maxEntriesPerBatch: 2,
  maxPacerPerBatch: 2,
  lossBudgetSol: 0.5, // past this, main/breadth stop; pacer keeps guardrail
  buySlippageBps: 1500,
  sellSlippageBps: 2000,
};

type Tier = 'main' | 'breadth' | 'pacer';

interface TradeTick {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

interface CoinWatch {
  creator: string;
  createdSlot: number;
  createPrice: number;
  creatorSold: boolean;
  ticks: TradeTick[]; // last flowTrades trades, oldest first
  samples: { slot: number; price: number }[]; // trimmed to high window
}

interface PositionRec {
  tier: Tier;
  decidedSlot: number;
  filledSlot: number; // -1 while the buy is still pending
  buyQuoteSol: number;
  tpDone: boolean;
  sellPending: boolean;
  creatorDumped: boolean;
}

const watch = new Map<string, CoinWatch>();
const positions = new Map<string, PositionRec>();
const tried = new Set<string>(); // one attempt per coin, ever
let firstSlot = -1;
let completedTrips = 0;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

/** Estimated SOL out for selling `tokens` into the curve, after curve fees. */
function sellValueSol(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens === 0n) return 0;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const t = Number(tokens);
  if (vq <= 0 || vt <= 0) return 0;
  const gross = (vq * t) / (vt + t);
  return (gross * 0.9875) / SOL; // ~95+30 bps curve fees
}

function recentHigh(w: CoinWatch, nowSlot: number): { high: number; highSlot: number } {
  let high = 0;
  let highSlot = -1;
  for (const s of w.samples) {
    if (nowSlot - s.slot > P.highWindowSlots) continue;
    if (s.price > high) {
      high = s.price;
      highSlot = s.slot;
    }
  }
  return { high, highSlot };
}

function flowOk(w: CoinWatch, minNetSol: number): boolean {
  if (w.ticks.length < P.flowTrades) return false;
  let buys = 0;
  let net = 0;
  for (const t of w.ticks) {
    if (t.isBuy) {
      buys += 1;
      net += t.sol;
    } else {
      net -= t.sol;
      if (t.sol >= P.maxSingleSellSol) return false;
    }
  }
  return buys >= P.flowMinBuys && net >= minNetSol;
}

/** Fold this batch's fills into our own bookkeeping. */
function applyFills(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    const rec = positions.get(f.mint);
    if (f.side === 'buy') {
      if (!rec) continue;
      if (f.status === 'filled') {
        rec.filledSlot = f.slot;
        rec.buyQuoteSol = Number(BigInt(f.quote_lamports)) / SOL;
      } else {
        // Rejected or failed buy: the coin stays tried, the slot frees up.
        positions.delete(f.mint);
      }
    } else {
      // A sell fill. Harness closes (_complete/_flatten/_writeoff) also land
      // here; either way the position record is finished once tokens are gone.
      if (f.status === 'filled') {
        const stillHeld = state.positions.get(f.mint);
        if (stillHeld && stillHeld.token_amount > 0n) {
          // Partial take-profit: the remainder keeps riding under the same
          // record, and the round trip only counts once it fully closes.
          if (rec) rec.sellPending = false;
        } else {
          if (rec && rec.buyQuoteSol >= 0.01) completedTrips += 1;
          positions.delete(f.mint);
        }
      } else if (rec) {
        rec.sellPending = false; // failed/rejected sell is re-sent next batch
      }
    }
  }
}

/** Fold this batch's events into the per-coin watch state. */
function applyEvents(state: BotState, batch: Batch): string[] {
  const traded: string[] = [];
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      watch.set(e.mint, {
        creator: e.creator,
        createdSlot: e.slot,
        createPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        creatorSold: false,
        ticks: [],
        samples: [],
      });
    } else if (e.event === 'TradeEvent') {
      let w = watch.get(e.mint);
      if (!w) {
        // First seen through a trade (curve predates the window): no create
        // price, so it can never pass the run-up test. Track flow only.
        w = {
          creator: e.creator,
          createdSlot: e.slot,
          createPrice: 0,
          creatorSold: false,
          ticks: [],
          samples: [],
        };
        watch.set(e.mint, w);
      }
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      w.ticks.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
      if (w.ticks.length > P.flowTrades) w.ticks.shift();
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (price > 0) w.samples.push({ slot: e.slot, price });
      while (w.samples.length > 0 && e.slot - w.samples[0].slot > P.highWindowSlots) {
        w.samples.shift();
      }
      if (!e.is_buy && e.user === w.creator) {
        w.creatorSold = true;
        const rec = positions.get(e.mint);
        if (rec) rec.creatorDumped = true;
      }
      traded.push(e.mint);
    }
  }
  return traded;
}

/** Exit orders for held positions. Returns orders and mints already selling. */
function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, rec] of positions) {
    if (rec.filledSlot < 0 || rec.sellPending) continue;
    const holding = state.positions.get(mint);
    if (!holding || holding.token_amount === 0n) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const costSol = Number(holding.cost_lamports) / SOL;
    if (costSol <= 0) continue;
    const valueSol = sellValueSol(state, mint, holding.token_amount);
    const ratio = valueSol / costSol;
    const heldSlots = batch.slot - rec.filledSlot;
    const w = watch.get(mint);
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const { high } = w ? recentHigh(w, batch.slot) : { high: 0 };

    let sellAll = false;
    let sellHalf = false;
    if (rec.creatorDumped) sellAll = true;
    else if (rec.tier === 'pacer') {
      if (ratio >= P.pacerTpRatio || ratio <= P.pacerStopRatio) sellAll = true;
      else if (heldSlots >= P.pacerHardHoldSlots) sellAll = true;
    } else if (rec.tier === 'breadth') {
      if (ratio >= P.breadthTpRatio || ratio <= P.stopRatio) sellAll = true;
      else if (heldSlots >= P.breadthHardHoldSlots) sellAll = true;
    } else {
      if (!rec.tpDone && ratio >= P.tp1Ratio) sellHalf = true;
      else if (ratio <= P.stopRatio) sellAll = true;
      else if (heldSlots >= P.hardHoldSlots) sellAll = true;
      else if (!rec.tpDone && heldSlots >= P.stallSlots && ratio < P.stallBelowRatio) sellAll = true;
      else if (!rec.tpDone && high > 0 && price > 0 && price <= high * (1 - P.breakdownFromHigh)) sellAll = true;
    }

    if (sellHalf) {
      const half = holding.token_amount / 2n;
      if (half > 0n) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: half,
          max_slippage_bps: P.sellSlippageBps,
        });
        rec.tpDone = true;
        rec.sellPending = true;
      }
    } else if (sellAll) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: P.sellSlippageBps,
      });
      rec.sellPending = true;
    }
    if (orders.length >= state.hello.caps.max_orders_per_batch) break;
  }
  return orders;
}

interface Candidate {
  mint: string;
  tier: Tier;
  stakeSol: number;
  score: number;
}

/** Classify one traded coin for entry this batch, or null to pass. */
function classify(
  state: BotState,
  mint: string,
  nowSlot: number,
  pacerArmed: boolean,
): Candidate | null {
  if (tried.has(mint) || positions.has(mint)) return null;
  const w = watch.get(mint);
  const curve = state.curves.get(mint);
  if (!w || !curve || curve.complete || w.creatorSold || w.createPrice <= 0) return null;
  const age = nowSlot - w.createdSlot;
  const realSol = Number(curve.real_quote_reserves) / SOL;
  const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (price <= 0) return null;
  const multiple = price / w.createPrice;
  const { high, highSlot } = recentHigh(w, nowSlot);
  if (high <= 0) return null;
  const dip = 1 - price / high;
  const capSol = Number(state.maxBuyLamports(mint)) / SOL;

  // Main tier: the proven-runner pullback.
  if (
    age >= P.minAgeSlots &&
    age <= P.maxAgeSlots &&
    realSol >= P.mainMinRealSol &&
    realSol <= P.mainMaxRealSol &&
    high / w.createPrice >= P.minRunUp &&
    multiple >= P.minNowMultiple &&
    dip >= P.dipMin &&
    dip <= P.dipMax &&
    nowSlot - highSlot <= P.highFreshSlots &&
    flowOk(w, P.flowMinNetSol) &&
    capSol >= P.mainStakeSol
  ) {
    return { mint, tier: 'main', stakeSol: P.mainStakeSol, score: multiple };
  }

  // Breadth tier: same shape, looser, smaller.
  if (
    age >= P.minAgeSlots &&
    age <= P.maxAgeSlots &&
    realSol >= P.breadthMinRealSol &&
    high / w.createPrice >= P.breadthMinRunUp &&
    dip >= P.dipMin &&
    dip <= P.breadthDipMax &&
    nowSlot - highSlot <= P.highFreshSlots &&
    flowOk(w, P.flowMinNetSol) &&
    capSol >= P.breadthStakeSol
  ) {
    return { mint, tier: 'breadth', stakeSol: P.breadthStakeSol, score: multiple };
  }

  // Pacer tier: only when behind the guardrail pace. Liquid coin, still well
  // above create, buyers in control, no creator dump. Cheap insurance.
  if (
    pacerArmed &&
    age >= P.pacerMinAgeSlots &&
    realSol >= P.pacerMinRealSol &&
    multiple >= P.pacerMinMultiple &&
    dip <= P.dipMax &&
    flowOk(w, 0) &&
    capSol >= P.pacerStakeSol
  ) {
    return { mint, tier: 'pacer', stakeSol: P.pacerStakeSol, score: multiple };
  }
  return null;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot < 0) firstSlot = batch.slot;
  applyFills(state, batch);
  const traded = applyEvents(state, batch);
  const orders = exitOrders(state, batch);

  // Equity check for the loss budget: cash plus marked positions vs capital.
  const capitalSol = Number(BigInt(state.hello.capital.lamports)) / SOL;
  let equitySol = Number(state.cash) / SOL;
  for (const [mint, holding] of state.positions) {
    equitySol += sellValueSol(state, mint, holding.token_amount);
  }
  const pastLossBudget = equitySol < capitalSol - P.lossBudgetSol;

  // Guardrail pace: completed trips plus committed (open/pending) ones.
  const elapsed = batch.slot - firstSlot;
  const paceTarget =
    elapsed < P.paceStartSlots
      ? 0
      : Math.min(P.paceTargetCap, Math.floor(elapsed / P.paceSlotsPerTrip));
  const committed = completedTrips + positions.size;
  const pacerArmed = committed < paceTarget;

  // Entry candidates from coins that traded this batch, best multiple first,
  // mint as the deterministic tiebreak.
  const seen = new Set<string>();
  const candidates: Candidate[] = [];
  for (const mint of traded) {
    if (seen.has(mint)) continue;
    seen.add(mint);
    const c = classify(state, mint, batch.slot, pacerArmed);
    if (c) candidates.push(c);
  }
  // Event order, not score order: the first coin to set up in a batch is
  // taken first. Sorting by run-up multiple preferentially bought the most
  // extended coin in the batch and measured worse on the dev window.

  const caps = state.hello.caps;
  const txSol = Number(state.txFeeLamports()) / SOL;
  let freeSol = Number(state.freeCashLamports()) / SOL;
  let openSlots = caps.max_open_positions - state.committedPositionCount();
  let entries = 0;
  let pacerEntries = 0;
  let pacerOpen = 0;
  for (const rec of positions.values()) if (rec.tier === 'pacer') pacerOpen += 1;
  for (const c of candidates) {
    if (orders.length >= caps.max_orders_per_batch) break;
    if (openSlots <= 0) break;
    if (c.tier === 'pacer') {
      if (pacerEntries >= P.maxPacerPerBatch || pacerOpen + pacerEntries >= 1) continue;
      if (committed + pacerEntries >= paceTarget) continue;
    } else {
      if (entries >= P.maxEntriesPerBatch) continue;
      if (pastLossBudget) continue;
    }
    if (freeSol < c.stakeSol + txSol) continue;
    orders.push({
      side: 'buy',
      mint: c.mint,
      quote_lamports: BigInt(Math.round(c.stakeSol * SOL)),
      max_slippage_bps: P.buySlippageBps,
    });
    tried.add(c.mint);
    positions.set(c.mint, {
      tier: c.tier,
      decidedSlot: batch.slot,
      filledSlot: -1,
      buyQuoteSol: c.stakeSol,
      tpDone: false,
      sellPending: false,
      creatorDumped: false,
    });
    freeSol -= c.stakeSol + txSol;
    openSlots -= 1;
    if (c.tier === 'pacer') pacerEntries += 1;
    else entries += 1;
  }
  return orders;
}

await runBot({ onBatch });
