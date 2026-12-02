// Flow-rider strategy for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// What the dev tape teaches (measured with the kit's own simulator and oracle studies over
// every recorded trade): launches dump on a 2-slot-late follower, momentum chasing pays the
// 1.25%-per-side curve fee to the tape's informed flow, and every house pilot loses money.
// So this bot trades as little as the guardrails allow, and only where the tape is kindest:
//
//   * Entries only on established, liquid curves (real SOL in a mid band, at least a minute
//     old) showing a fresh, broad buy-flow pulse: net inflow over the last ~20 slots from
//     several distinct wallets, price rising but not vertical, creator not selling.
//   * Small fixed stakes, at most two main positions, a hard cap on total exposure, so the
//     worst day is a shallow drawdown, never a blow-up.
//   * Exits are asymmetric: a wide take-profit and trailing stop let the rare runner pay for
//     the many small cuts; a stop loss, a flow-reversal exit and a time limit keep each loss
//     near the fee floor.
//   * Guardrail pacing: the run must finish round trips of at least 0.01 SOL on at least 20
//     coins. If completed round trips lag the pace the window's block time implies, the bot
//     makes minimal probe round trips (0.012 SOL in, straight back out) on the most liquid
//     active curve it can find, timed into a quiet tape (no net inflow over the last few
//     slots: on this tape a still moment beats a chasing one) and with a tight slippage cap
//     so a probe that would overpay is refused for free instead.
//
// A pure function of the batches it is fed: no clock, no environment, no randomness.

import { BPS, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** SOL per main position. */
  stakeSol: number;
  /** Real SOL reserve band for a main entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before a main entry is allowed. */
  minAge: number;
  /** Tape window (slots) the entry pulse is measured over. */
  flowWindow: number;
  /** Net inflow over the window, SOL. */
  minFlowSol: number;
  /** Distinct non-creator buyers over the window. */
  minBuyers: number;
  /** Buy trades over the window. */
  minBuys: number;
  /** Price change over the window: at least this (no falling knives), at most this (no vertical tops). */
  minMove: number;
  maxMove: number;
  /** Slippage allowed on main buys (bps). Sells always go out at 10000. */
  buySlipBps: number;
  /** Exits, as fractions of cost / peak value. */
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trailDrop: number;
  /** Exit when net flow over the window falls below minus this, SOL. */
  flowExitSol: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Slots after an exit before the coin may be entered again; most entries per coin. */
  cooldown: number;
  maxEntries: number;
  /** Most main positions at once, and most SOL across them. */
  maxMain: number;
  maxExposureSol: number;
  /** Guardrail pacing: round-trip target, the window length it is paced over (seconds of
   *  block time), probe size, and how many probes may be open at once. */
  targetCoins: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  /** Probe timing: net flow over the last probeFlowWindow slots must sit inside
   *  [probeMinFlowSol, probeMaxFlowSol]; the probe buy's slippage cap; and the probe exit:
   *  sell at once, or first at probeTp over cost, else after probeMaxHold slots. */
  probeFlowWindow: number;
  probeMinFlowSol: number;
  probeMaxFlowSol: number;
  probeSlipBps: number;
  probeTp: number;
  probeMaxHold: number;
}

export const DEFAULT_PARAMS: Params = {
  stakeSol: 0.03,
  minRqSol: 2,
  maxRqSol: 70,
  minAge: 300,
  flowWindow: 20,
  minFlowSol: 1.0,
  minBuyers: 5,
  minBuys: 8,
  minMove: -0.05,
  maxMove: 0.8,
  buySlipBps: 1500,
  takeProfit: 0.28,
  stopLoss: 0.09,
  trailArm: 0.15,
  trailDrop: 0.1,
  flowExitSol: 1.0,
  maxHold: 240,
  cooldown: 600,
  maxEntries: 2,
  maxMain: 2,
  maxExposureSol: 0.12,
  targetCoins: 26,
  paceSecs: 21_600,
  probeSol: 0.012,
  maxProbes: 1,
  probeFlowWindow: 5,
  probeMinFlowSol: -Infinity,
  probeMaxFlowSol: 0,
  probeSlipBps: 500,
  probeTp: 0,
  probeMaxHold: 0,
};

const LAMPORTS = 1e9;
const FEE_BPS = 125n; // protocol 95 + creator 30

/** What selling `tokens` against (vq, vt) pays after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: Pubkey;
  price: number;
}

interface Coin {
  created: number | null;
  creator: Pubkey | null;
  ticks: Tick[];
  entries: number;
  lastExit: number;
  devSold: boolean;
}

interface Held {
  opened: number;
  peak: number;
  probe: boolean;
  exiting: boolean;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Strategy {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Coins with a completed round trip of at least 0.01 SOL (the guardrail's coin count). */
  const roundTripped = new Set<Pubkey>();
  /** Per-coin SOL bought through fills, to tell a qualifying round trip from a dust one. */
  const filledBuySol = new Map<Pubkey, number>();
  let firstTime: number | null = null;
  let lastTime = 0;

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { created: null, creator: null, ticks: [], entries: 0, lastExit: -1e12, devSold: false };
      coins.set(mint, c);
    }
    return c;
  };

  /** Net flow, distinct buyers, buy count and price move over the last `w` slots. */
  function windowStats(c: Coin, now: number, w: number) {
    let net = 0;
    let buys = 0;
    let firstPrice = -1;
    let lastPrice = 0;
    const buyers = new Set<Pubkey>();
    for (const t of c.ticks) {
      if (t.slot <= now - w) continue;
      if (firstPrice < 0) firstPrice = t.price;
      lastPrice = t.price;
      net += t.buy ? t.sol : -t.sol;
      if (t.buy) {
        buys++;
        if (t.user !== c.creator) buyers.add(t.user);
      }
    }
    return { net, buys, buyers: buyers.size, move: firstPrice > 0 ? lastPrice / firstPrice - 1 : 0 };
  }

  return {
    onBatch(state, batch) {
      const now = batch.slot;
      const tradedNow = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint);
          c.created = e.slot;
          c.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          c.ticks.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves) });
          tradedNow.add(e.mint);
          if (!e.is_buy && e.user === c.creator) c.devSold = true;
        }
      }
      // Trim tapes to the longest window the strategy reads.
      const keep = Math.max(p.flowWindow, 1) + 5;
      for (const mint of tradedNow) {
        const c = coins.get(mint)!;
        let cut = 0;
        while (cut < c.ticks.length && c.ticks[cut]!.slot <= now - keep) cut++;
        if (cut > 0) c.ticks.splice(0, cut);
      }
      // Round-trip bookkeeping from fills.
      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        if (f.side === 'buy' && !f.client_id.startsWith('_')) {
          filledBuySol.set(f.mint, (filledBuySol.get(f.mint) ?? 0) + Number(f.quote_lamports) / LAMPORTS);
        }
        if (f.side === 'sell' && (filledBuySol.get(f.mint) ?? 0) >= 0.01) roundTripped.add(f.mint);
      }
      const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
      for (const po of state.pending.values()) {
        const cur = pendingByMint.get(po.order.mint) ?? { buy: false, sell: false };
        if (po.order.side === 'buy') cur.buy = true;
        else cur.sell = true;
        pendingByMint.set(po.order.mint, cur);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;

      // Positions the account no longer holds are forgotten (harness closes included).
      for (const [mint, h] of held) {
        if (!state.positions.has(mint) && !pendingByMint.has(mint)) {
          held.delete(mint);
          coinOf(mint).lastExit = now;
          void h;
        }
      }

      // Exits first.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        const pend = pendingByMint.get(mint);
        if (pend?.sell) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        let h = held.get(mint);
        if (h === undefined) {
          h = { opened: now, peak: 0, probe: false, exiting: false };
          held.set(mint, h);
        }
        const mk = marks.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
        const value = Number(sellValue(pos.token_amount, vq, vt)) / LAMPORTS - txSol;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peak) h.peak = value;
        let exit = h.exiting;
        if (h.probe) {
          // A probe sells on the first batch after it lands, unless a take-profit probe is
          // configured: then it waits for probeTp over cost, up to probeMaxHold slots.
          if (p.probeTp <= 0) exit = true;
          else if (cost > 0 && (value >= cost * (1 + p.probeTp) || now - h.opened >= p.probeMaxHold)) exit = true;
        }
        if (!exit && cost > 0) {
          if (value >= cost * (1 + p.takeProfit)) exit = true;
          if (value <= cost * (1 - p.stopLoss)) exit = true;
          if (h.peak >= cost * (1 + p.trailArm) && value <= h.peak * (1 - p.trailDrop)) exit = true;
          if (now - h.opened >= p.maxHold) exit = true;
          const c = coins.get(mint);
          if (c !== undefined) {
            if (c.devSold) exit = true;
            if (windowStats(c, now, p.flowWindow).net <= -p.flowExitSol) exit = true;
          }
        }
        if (!exit) continue;
        h.exiting = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Main entries.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let mainOpen = 0;
      let exposure = 0;
      for (const [mint, h] of held) {
        if (!h.probe) {
          mainOpen++;
          exposure += Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS;
        }
      }
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      if (slotsLeft > 0 && mainOpen < p.maxMain) {
        for (const mint of tradedNow) {
          if (orders.length >= cap || slotsLeft <= 0 || mainOpen >= p.maxMain) break;
          if (held.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const c = coins.get(mint);
          if (c === undefined || c.created === null || c.devSold) continue;
          if (now - c.created < p.minAge) continue;
          if (c.entries >= p.maxEntries || now - c.lastExit < p.cooldown) continue;
          const rq = Number(curve.real_quote_reserves) / LAMPORTS;
          if (rq < p.minRqSol || rq > p.maxRqSol) continue;
          const ws = windowStats(c, now, p.flowWindow);
          if (ws.net < p.minFlowSol || ws.buyers < p.minBuyers || ws.buys < p.minBuys) continue;
          if (ws.move < p.minMove || ws.move > p.maxMove) continue;
          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          const amount = Math.min(p.stakeSol, capSol, p.maxExposureSol - exposure, free - txSol);
          if (amount < 0.01) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
          held.set(mint, { opened: now, peak: 0, probe: false, exiting: false });
          c.entries++;
          mainOpen++;
          exposure += amount;
          free -= amount + txSol;
          slotsLeft--;
        }
      }

      // Guardrail pacing probes: cheap round trips on liquid, currently-trading curves.
      let probesOpen = 0;
      for (const h of held.values()) if (h.probe) probesOpen++;
      if (probesOpen < p.maxProbes && slotsLeft > 0 && firstTime !== null && orders.length < cap) {
        const pace = Math.min(1, Math.max(0, (lastTime - firstTime) / p.paceSecs));
        const due = Math.ceil(p.targetCoins * pace);
        if (roundTripped.size + probesOpen < due) {
          let best: Pubkey | null = null;
          let bestRq = 0;
          for (const mint of tradedNow) {
            if (held.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (roundTripped.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const pc = coins.get(mint);
            if (pc !== undefined && (p.probeMinFlowSol > -Infinity || p.probeMaxFlowSol < Infinity)) {
              const flow = windowStats(pc, now, p.probeFlowWindow).net;
              if (flow < p.probeMinFlowSol || flow > p.probeMaxFlowSol) continue;
            }
            const rq = Number(curve.real_quote_reserves) / LAMPORTS;
            // The probe buy must clear the 0.01 SOL round-trip bar under the 1% reserve cap.
            if (rq >= 1.2 && rq > bestRq) {
              best = mint;
              bestRq = rq;
            }
          }
          if (best !== null && free >= p.probeSol + 2 * txSol) {
            const capSol = Number(state.maxBuyLamports(best)) / LAMPORTS;
            const amount = Math.min(p.probeSol, capSol);
            if (amount >= 0.0105) {
              orders.push({ side: 'buy', mint: best, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.probeSlipBps });
              held.set(best, { opened: now, peak: 0, probe: true, exiting: false });
              free -= amount + txSol;
            }
          }
        }
      }
      return orders;
    },
  };
}
