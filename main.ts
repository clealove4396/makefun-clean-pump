// Clean Pump.fun 6H Paper Trading Benchmark (Dec 24) entry.
// https://make.fun/c/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280
//
// Deterministic paper-trading bot for the pumpfun-replay harness
// (agent-fun/replay/v2). No network, no randomness, no wall clock: every
// decision is a pure function of the batches the harness sends, so two
// executions produce byte-identical action logs.
//
// Strategy (tuned on the kit's published dev window, split into four
// 6-hour folds; see README.md):
//   Sleeve A "fresh momentum": coins a few minutes old whose real SOL
//     reserve has reached 3-15 SOL on broad, buy-dominated flow and whose
//     price is still near its peak. Small fixed stake (capped by the
//     harness 1%-of-real-reserve order cap and by 0.08 SOL).
//   Sleeve B "graduation run": coins with 55-80 SOL real reserve (the
//     curve completes near 85 SOL) still near their peak on buy-dominated
//     flow. Larger stake cap (0.40 SOL) because the order cap allows it
//     and the remaining run to completion is the fattest tail in the data.
//   Filler sleeve: only switched on when the pace of completed round
//     trips projects below the guardrail (20 coins, >= 0.01 SOL each);
//     tiny stakes, shorter holds, looser entry bar. It exists to meet the
//     guardrail, not to make money.
// Exits for every sleeve: take-profit, stop-loss, trailing stop once a
// position is well in profit, max-hold time exit, stale-coin exit (no
// trades for ~5 minutes and not in profit: free the slot), and a
// flatten-everything exit near the end of the 6-hour window so round
// trips are closed inside the window instead of by the harness flatten.
// Buy slippage is capped at 25% so a coin that already exploded during
// the 2-slot latency is not chased; sell slippage is wide (30%) so exits
// are not trapped by a falling price.
//
// Sizing note: capital is 10 SOL but the binding constraint is the
// per-order cap of 1% of a coin's real reserve, so stakes are
// min(cap, sleeve cap). At most hello.caps.max_open_positions (5)
// positions, at most hello.caps.max_orders_per_batch (16) orders a reply,
// never a re-entry into a coin already traded.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

// ---- time base -----------------------------------------------------------
// The dev window runs at ~4.67 slots/second, so 6 hours is ~100,800 slots
// and one minute is ~280 slots. All ages/holds below are in slots.
const SLOTS_PER_MIN = 280;
const WINDOW_SLOTS = 100_800; // 6 hours
const RECENT_SLOTS = 5 * SLOTS_PER_MIN; // flow window for entry filters

// ---- sleeves -------------------------------------------------------------
const A_MIN_REAL = 3n * LAMPORTS_PER_SOL;
const A_MAX_REAL = 15n * LAMPORTS_PER_SOL;
const A_MAX_AGE = 2 * SLOTS_PER_MIN;
const A_STAKE_CAP = (LAMPORTS_PER_SOL * 8n) / 100n; // 0.08 SOL
const A_TP = 0.20;
const A_SL = 0.10;
const A_MAX_HOLD = 8 * SLOTS_PER_MIN;

const B_MIN_REAL = 55n * LAMPORTS_PER_SOL;
const B_MAX_REAL = 80n * LAMPORTS_PER_SOL;
const B_MAX_AGE = 60 * SLOTS_PER_MIN;
const B_STAKE_CAP = (LAMPORTS_PER_SOL * 4n) / 10n; // 0.40 SOL
const B_TP = 0.35;
const B_SL = 0.14;
const B_MAX_HOLD = 20 * SLOTS_PER_MIN;
const B_CROSS_FRESH = 10 * SLOTS_PER_MIN; // entered soon after crossing B_MIN_REAL

const F_MIN_REAL = 1n * LAMPORTS_PER_SOL; // cap then allows the 0.01 guardrail buy
const F_MAX_REAL = 10n * LAMPORTS_PER_SOL;
const F_MAX_AGE = 5 * SLOTS_PER_MIN;
const F_STAKE_CAP = (LAMPORTS_PER_SOL * 3n) / 100n; // 0.03 SOL
const F_TP = 0.25;
const F_SL = 0.12;
const F_MAX_HOLD = 10 * SLOTS_PER_MIN;

const TRAIL_ARM = 0.25; // peak return that arms the trailing stop
const TRAIL_DROP = 0.15; // exit if price falls this far below the peak
const STALE_SLOTS = 5 * SLOTS_PER_MIN;
const BUY_SLIPPAGE_BPS = 2_500;
const SELL_SLIPPAGE_BPS = 3_000;
const MIN_STAKE = LAMPORTS_PER_SOL / 100n; // 0.01 SOL guardrail round trip
const GUARDRAIL_COINS = 20;
const FEE_RATE = 0.0125; // 95 + 30 bps fallback curve fees, for exit estimates

type Sleeve = 'A' | 'B' | 'F';

interface RecentTrade {
  slot: number;
  buy: boolean;
  lamports: bigint;
  user: string;
}

interface CoinTrack {
  createdSlot: number | null;
  firstPrice: number;
  peakPrice: number;
  lastTradeSlot: number;
  crossBSlot: number | null; // first slot real reserve reached B_MIN_REAL
  recent: RecentTrade[];
}

interface PositionTrack {
  sleeve: Sleeve;
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  stake: bigint;
}

const coins = new Map<string, CoinTrack>();
const positions = new Map<string, PositionTrack>();
const traded = new Set<string>(); // mints ever bought (no re-entry)
const pendingSleeve = new Map<string, Sleeve>(); // mint -> sleeve of buy in flight
let firstSlot: number | null = null;
let roundTrips = 0; // completed sells of positions we opened
const countedRoundTrip = new Set<string>();

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (c === undefined || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

/** Estimated SOL received for selling the whole position now, fees included. */
function exitValueLamports(state: BotState, mint: string, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (c === undefined || tokens === 0n) return 0;
  const vq = Number(c.virtual_quote_reserves);
  const vt = Number(c.virtual_token_reserves);
  const t = Number(tokens);
  const gross = vq - (vq * vt) / (vt + t); // constant-product sell output
  return gross * (1 - FEE_RATE) - Number(state.txFeeLamports());
}

function trackCoin(state: BotState, mint: string, slot: number): CoinTrack {
  let track = coins.get(mint);
  if (track === undefined) {
    const curve = state.curves.get(mint);
    track = {
      createdSlot: curve?.created_slot ?? null,
      firstPrice: priceOf(state, mint),
      peakPrice: priceOf(state, mint),
      lastTradeSlot: slot,
      crossBSlot: null,
      recent: [],
    };
    coins.set(mint, track);
  }
  return track;
}

interface Flow {
  buys: number;
  distinctBuyers: number;
  buyLamports: bigint;
  sellLamports: bigint;
}

function recentFlow(track: CoinTrack, slot: number): Flow {
  while (track.recent.length > 0 && track.recent[0].slot < slot - RECENT_SLOTS) {
    track.recent.shift();
  }
  let buys = 0;
  let buyLamports = 0n;
  let sellLamports = 0n;
  const buyers = new Set<string>();
  for (const r of track.recent) {
    if (r.buy) {
      buys += 1;
      buyLamports += r.lamports;
      buyers.add(r.user);
    } else {
      sellLamports += r.lamports;
    }
  }
  return { buys, distinctBuyers: buyers.size, buyLamports, sellLamports };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const elapsed = slot - firstSlot;
    const cycleElapsed = elapsed % WINDOW_SLOTS;
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    const orders: OrderInput[] = [];

    // ---- fold the batch into our trackers -------------------------------
    const touched = new Set<string>();
    for (const e of batch.events) {
      const track = trackCoin(state, e.mint, slot);
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        track.createdSlot = e.slot;
        track.firstPrice = priceOf(state, e.mint);
        track.peakPrice = track.firstPrice;
      } else if (e.event === 'TradeEvent') {
        track.lastTradeSlot = e.slot;
        track.recent.push({
          slot: e.slot,
          buy: e.is_buy,
          lamports: BigInt(e.quote_amount),
          user: e.user,
        });
        const p = priceOf(state, e.mint);
        if (p > track.peakPrice) track.peakPrice = p;
        if (track.firstPrice === 0) track.firstPrice = p;
        const curve = state.curves.get(e.mint);
        if (
          track.crossBSlot === null &&
          curve !== undefined &&
          curve.real_quote_reserves >= B_MIN_REAL
        ) {
          track.crossBSlot = e.slot;
        }
      }
    }
    for (const mint of state.positions.keys()) touched.add(mint);

    // Reconcile position tracks with the account the harness reports.
    for (const [mint, holding] of state.positions) {
      if (!positions.has(mint)) {
        positions.set(mint, {
          sleeve: pendingSleeve.get(mint) ?? 'A',
          entrySlot: slot,
          entryPrice: priceOf(state, mint),
          peakPrice: priceOf(state, mint),
          stake: holding.cost_lamports,
        });
        pendingSleeve.delete(mint);
      }
    }
    for (const mint of [...positions.keys()]) {
      if (!state.positions.has(mint)) {
        positions.delete(mint);
        if (!countedRoundTrip.has(mint)) {
          countedRoundTrip.add(mint);
          roundTrips += 1;
        }
      }
    }
    // A buy that resolved without a position (rejected/failed) frees its mint
    // for a later retry only if it never filled; `traded` is set on fill
    // sighting above via positions, so clear stale pending sleeves here.
    const pendingBuyMints = new Set<string>();
    const pendingSellMints = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuyMints.add(p.order.mint);
      else pendingSellMints.add(p.order.mint);
    }
    for (const mint of [...pendingSleeve.keys()]) {
      if (!pendingBuyMints.has(mint) && !state.positions.has(mint)) {
        pendingSleeve.delete(mint);
      }
    }

    // ---- exits ------------------------------------------------------------
    const endOfWindow = cycleElapsed >= WINDOW_SLOTS - 5 * SLOTS_PER_MIN;
    for (const [mint, holding] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (pendingSellMints.has(mint)) continue;
      const track = coins.get(mint);
      const pos = positions.get(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || pos === undefined) continue;
      const p = priceOf(state, mint);
      if (p > pos.peakPrice) pos.peakPrice = p;
      const ret =
        holding.cost_lamports > 0n
          ? exitValueLamports(state, mint, holding.token_amount) /
              Number(holding.cost_lamports) -
            1
          : 0;
      const peakRet = pos.entryPrice > 0 ? pos.peakPrice / pos.entryPrice - 1 : 0;
      const tp = pos.sleeve === 'B' ? B_TP : pos.sleeve === 'F' ? F_TP : A_TP;
      const sl = pos.sleeve === 'B' ? B_SL : pos.sleeve === 'F' ? F_SL : A_SL;
      const maxHold =
        pos.sleeve === 'B' ? B_MAX_HOLD : pos.sleeve === 'F' ? F_MAX_HOLD : A_MAX_HOLD;
      const heldFor = slot - pos.entrySlot;
      const stale =
        track !== undefined &&
        slot - track.lastTradeSlot >= STALE_SLOTS &&
        heldFor >= STALE_SLOTS &&
        ret < 0.05;
      const shouldExit =
        endOfWindow ||
        ret >= tp ||
        ret <= -sl ||
        (peakRet >= TRAIL_ARM && p <= pos.peakPrice * (1 - TRAIL_DROP)) ||
        heldFor >= maxHold ||
        stale;
      if (shouldExit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pendingSellMints.add(mint);
      }
    }

    // ---- entries ----------------------------------------------------------
    const noNewEntries = cycleElapsed >= WINDOW_SLOTS - 10 * SLOTS_PER_MIN;
    let committed = state.committedPositionCount();
    if (!noNewEntries && committed < caps.max_open_positions) {
      // Guardrail pacing: are completed + open round trips on pace for 20?
      const doneOrOpen = roundTrips + state.positions.size + pendingBuyMints.size;
      const paceNeeded = (GUARDRAIL_COINS * cycleElapsed) / WINDOW_SLOTS;
      const fillerOn =
        elapsed < WINDOW_SLOTS &&
        doneOrOpen < GUARDRAIL_COINS &&
        cycleElapsed > WINDOW_SLOTS / 4 &&
        doneOrOpen < paceNeeded + 2;
      const fillerDesperate = fillerOn && cycleElapsed > (WINDOW_SLOTS * 7) / 10;

      interface Candidate {
        mint: string;
        sleeve: Sleeve;
        stake: bigint;
        score: bigint; // recent buy volume, ranking within a sleeve
      }
      const candidates: Candidate[] = [];
      for (const mint of touched) {
        if (traded.has(mint) || state.positions.has(mint) || pendingBuyMints.has(mint)) {
          continue;
        }
        const curve = state.curves.get(mint);
        const track = coins.get(mint);
        if (curve === undefined || track === undefined || curve.complete) continue;
        if (track.createdSlot === null) continue; // age unknown: skip
        const age = slot - track.createdSlot;
        const real = curve.real_quote_reserves;
        const cap = state.maxBuyLamports(mint);
        if (cap < MIN_STAKE) continue;
        const p = priceOf(state, mint);
        if (p <= 0 || track.peakPrice <= 0) continue;
        const flow = recentFlow(track, slot);

        let sleeve: Sleeve | null = null;
        let stakeCap = 0n;
        if (
          real >= B_MIN_REAL &&
          real <= B_MAX_REAL &&
          age <= B_MAX_AGE &&
          p >= track.peakPrice * 0.9 &&
          flow.buys >= 5 &&
          flow.distinctBuyers >= 5 &&
          flow.buyLamports >= 3n * LAMPORTS_PER_SOL &&
          flow.sellLamports * 20n <= flow.buyLamports * 7n && // sells <= 35% of buys
          (real >= 55n * LAMPORTS_PER_SOL ||
            (track.crossBSlot !== null && slot - track.crossBSlot <= B_CROSS_FRESH))
        ) {
          sleeve = 'B';
          stakeCap = B_STAKE_CAP;
        } else if (
          real >= A_MIN_REAL &&
          real <= A_MAX_REAL &&
          age <= A_MAX_AGE &&
          p >= track.peakPrice * 0.88 &&
          (track.firstPrice === 0 || p >= track.firstPrice * 1.1) &&
          flow.buys >= 10 &&
          flow.distinctBuyers >= 6 &&
          flow.buyLamports >= LAMPORTS_PER_SOL &&
          flow.sellLamports * 4n <= flow.buyLamports // sells <= 25% of buys
        ) {
          sleeve = 'A';
          stakeCap = A_STAKE_CAP;
        } else if (
          fillerOn &&
          real >= F_MIN_REAL &&
          real <= F_MAX_REAL &&
          age <= F_MAX_AGE &&
          p >= track.peakPrice * (fillerDesperate ? 0.7 : 0.8) &&
          flow.buys >= (fillerDesperate ? 2 : 3) &&
          flow.sellLamports * 5n <= flow.buyLamports * 3n // sells <= 60% of buys
        ) {
          sleeve = 'F';
          stakeCap = F_STAKE_CAP;
        }
        if (sleeve === null) continue;
        const stake = cap < stakeCap ? cap : stakeCap;
        if (stake < MIN_STAKE) continue;
        candidates.push({ mint, sleeve, stake, score: flow.buyLamports });
      }

      // Graduation runs first (fattest tail, scarcest), then fresh
      // momentum, then filler; buy volume ranks inside a sleeve. Mint
      // string breaks ties so the order is fully deterministic.
      const sleeveRank = (s: Sleeve): number => (s === 'B' ? 0 : s === 'A' ? 1 : 2);
      candidates.sort((x, y) => {
        const r = sleeveRank(x.sleeve) - sleeveRank(y.sleeve);
        if (r !== 0) return r;
        if (x.score !== y.score) return x.score > y.score ? -1 : 1;
        return x.mint < y.mint ? -1 : x.mint > y.mint ? 1 : 0;
      });

      let free = state.freeCashLamports();
      // Reserve the tx fee of every sell already queued in this reply.
      free -= BigInt(orders.length) * tx;
      for (const c of candidates) {
        if (orders.length >= caps.max_orders_per_batch) break;
        if (committed >= caps.max_open_positions) break;
        if (free < c.stake + tx) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: c.stake,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        traded.add(c.mint);
        pendingSleeve.set(c.mint, c.sleeve);
        free -= c.stake + tx;
        committed += 1;
      }
    }

    return orders;
  },
});
