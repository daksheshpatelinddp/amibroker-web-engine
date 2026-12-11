// Back-testing core. Pure functions (no DOM, no AFL): turns Buy/Sell/Short/Cover signals into trades,
// sizes them in a portfolio and reports the statistics.  Follows AmiBroker's two-pass design:
//   pass 1 (per symbol)  -> rawTrades(): trade delays, trade prices, built-in stops, hold-min-bars; removes redundant signals
//   pass 2 (portfolio)   -> portfolio(): rank by PositionScore, MaxOpenPositions/Long/Short, position size, cash, margin, commission, interest
//   rotational mode      -> rotational(): rebalance every bar by PositionScore
//   individual mode      -> individual(): every symbol gets its own account
import { computeStats } from './bt-report.js';

const truthy = (x) => x !== 0 && x !== undefined && !Number.isNaN(x);
const SIG_SCALE_IN = 2, SIG_SCALE_OUT = 3;   /* AmiBroker sigScaleIn / sigScaleOut: such a value is NOT an ordinary entry / exit signal */
const at = (arr, i, d) => (arr && typeof arr === 'object' ? arr[i] : (arr === undefined ? d : arr));
const dayNum = (d) => Date.parse(d) / 86400000;

export const DEFAULT_OPTIONS = {
  initialEquity: 100000, positions: 'both', futuresMode: 0, minShares: 1, minPosValue: 0, maxPosValue: 0, accountMargin: 100, roundLotSize: 1, tickSize: 0,
  commissionMode: 0, commissionAmount: 0, commissionTable: null, interestRate: 0,
  allowPositionShrinking: 0, activateStopsImmediately: 0, reverseEntrySignalForce: 1, allowSameBarExit: 1, reenterSameBar: 0, stopEntriesOnFailure: 1, equityNetOfExitCost: 1, priceBounds: 1,
  tradePrices: { buy: 'close', sell: 'close', short: 'close', cover: 'close' }, tradeDelays: [0, 0, 0, 0], stops: [],
  maxOpenPositions: 10, maxOpenLong: 0, maxOpenShort: 0, separateLongShortRank: 0, worstRankHeld: 0, positionSize: { size: 100, type: 2 },
  limitVolPct: 0, noVolLimitIfZero: 1, usePrevBarEquity: 1, holdMinBars: 0, holdMinDays: 0, earlyExitBars: 0, earlyExitDays: 0, earlyExitFee: 0,
  riskFree: 5, mode: 0, reportMode: 0,
};

const FORMULA_KEYS = {
  initialequity: 'initialEquity', maxopenpositions: 'maxOpenPositions', maxopenlong: 'maxOpenLong', maxopenshort: 'maxOpenShort',
  separatelongshortrank: 'separateLongShortRank', commissionmode: 'commissionMode', commissionamount: 'commissionAmount',
  allowsamebarexit: 'allowSameBarExit', reentersamebar: 'reenterSameBar', stopentriesonfailure: 'stopEntriesOnFailure', equitynetofexitcost: 'equityNetOfExitCost', allowpositionshrinking: 'allowPositionShrinking', activatestopsimmediately: 'activateStopsImmediately',
  pricebounds: 'priceBounds', priceboundchecking: 'priceBounds', minshares: 'minShares', minposvalue: 'minPosValue', roundlotsize: 'roundLotSize', ticksize: 'tickSize',
  worstrankheld: 'worstRankHeld', reverseentrysignalforce: 'reverseEntrySignalForce', reversesignalforcesexit: 'reverseEntrySignalForce',
  holdminbars: 'holdMinBars', holdmindays: 'holdMinDays', earlyexitbars: 'earlyExitBars', earlyexitdays: 'earlyExitDays', earlyexitfee: 'earlyExitFee',
  interestrate: 'interestRate', marginrequirement: 'accountMargin', accountmargin: 'accountMargin', futuresmode: 'futuresMode',
  usepreviousbarequityforpossizing: 'usePrevBarEquity', portfolioreportmode: 'reportMode',
};

/**
 * Merge, in AmiBroker's order of priority:  Settings window (base)  <  the formula's SetOption / SetTradeDelays / SetPositionSize  <  overrides.
 */
export function optionsFromResult(res, overrides = {}, base = {}) {
  const o = { ...DEFAULT_OPTIONS, ...base, tradeDelays: [...(base.tradeDelays || DEFAULT_OPTIONS.tradeDelays)], tradePrices: { ...DEFAULT_OPTIONS.tradePrices, ...(base.tradePrices || {}) },
    positionSize: { ...(base.positionSize || DEFAULT_OPTIONS.positionSize) }, stops: [...(base.stops || [])] };
  const r = (res && res.options) || {};
  for (const [k, v] of Object.entries(r)) { const key = FORMULA_KEYS[k]; if (!key) continue; const x = typeof v === 'boolean' ? (v ? 1 : 0) : Number(v); if (Number.isFinite(x)) o[key] = x; }
  if (Array.isArray(r.tradedelays)) for (let i = 0; i < 4; i++) if (Number.isFinite(r.tradedelays[i])) o.tradeDelays[i] = r.tradedelays[i];
  if (r.positionsizeset) o.positionSize = { ...r.positionsizeset };
  if (Number.isFinite(r.backtestmode)) o.mode = r.backtestmode;
  return { ...o, ...overrides };
}

const priceAt = (b, f, i) => (f === 'open' ? b.o[i] : f === 'high' ? b.h[i] : f === 'low' ? b.l[i] : f === 'avg' ? (b.h[i] + b.l[i]) / 2 : b.c[i]);

/** Stops from the Settings window are replaced by ApplyStop() calls of the same type in the formula. */
function mergeStops(fromSettings, fromFormula) {
  const f = fromFormula || [], have = new Set(f.map((s) => s.type));
  return [...(fromSettings || []).filter((s) => !have.has(s.type)), ...f];
}

/**
 * Pass 1. bars: {t,o,h,l,c}; sig: {buy,sell,short,cover (arrays|null), buyPrice,... (array|scalar|undefined), stops:[...]}
 * Returns raw trades [{dir:1|-1, ei, xi, ep, xp, reason}]. A trade still open on the last bar is closed there (open:true).
 */
export function rawTrades(bars, sig, opt = DEFAULT_OPTIONS) {
  const n = bars.t.length, trades = [];
  const [dB, dS, dSh, dC] = opt.tradeDelays || [0, 0, 0, 0];
  const tp = { ...DEFAULT_OPTIONS.tradePrices, ...(opt.tradePrices || {}) };
  const sg = (arr, i) => (arr && i >= 0 && i < n ? truthy(arr[i]) : false);   /* a sigScaleIn value with NO open position is an ordinary entry (AmiBroker T11: COROMANDEL entered on a scale-in signal); sigScaleOut is an ordinary exit */
  const isAdd = (arr, i) => !!(arr && i >= 0 && i < n && arr[i] === SIG_SCALE_IN);
  const px = (arr, field, i) => {
    let p = at(arr, i, undefined);
    if (p === undefined || Number.isNaN(p)) p = priceAt(bars, field, i);
    if (opt.priceBounds) p = Math.min(bars.h[i], Math.max(bars.l[i], p));
    return p;
  };
  const sellPx = (i) => px(sig.sellPrice, tp.sell, i), coverPx = (i) => px(sig.coverPrice, tp.cover, i);
  const buyPx = (i) => px(sig.buyPrice, tp.buy, i), shortPx = (i) => px(sig.shortPrice, tp.short, i);
  const exitPx = (dir, i) => (dir > 0 ? sellPx(i) : coverPx(i));
  const stops = mergeStops(opt.stops, sig.stops), F32 = Math.fround;
  const tick = opt.tickSize > 0 ? opt.tickSize : 0, snap = (x) => (tick ? Math.round(x / tick) * tick : x);
  const longOK = opt.positions !== 'short', shortOK = opt.positions !== 'long';
  const holdBars = opt.holdMinBars || 0, holdDays = opt.holdMinDays || 0;
  let pos = null, blockUntil = -1, sigExitBar = -1, sigExitDir = 0;   // sigExit*: a position closed by its own exit signal on this bar

  const sigNow = (i) => (pos.dir > 0 ? sg(sig.sell, i - dS) : sg(sig.cover, i - dC));
  // AmiBroker: a position whose own exit signal is also true on the bar it leaves is closed as a regular signal exit (processed before the entries), whichever stop fired
  const close = (i, p, why) => { if (opt.activateStopsImmediately && why !== 'signal' && why !== 'reverse' && why !== 'open' && sigNow(i)) why = 'signal'; sigExitBar = i; sigExitDir = pos.dir; trades.push({ dir: pos.dir, ei: pos.ei, xi: i, ep: pos.ep, xp: p, reason: why, hi: pos.hi, lo: pos.lo, sigBar: pos.sigBar, adds: pos.adds, outs: pos.outs }); pos = null; };
  const open = (dir, i, p) => { const sb = i - (dir > 0 ? dB : dSh); pos = { dir, ei: i, ep: p, hi: Math.max(bars.h[i], p), lo: Math.min(bars.l[i], p), sigBar: Math.max(0, sb), adds: [], outs: [] }; };
  const runStops = (i) => {
    const dir = pos.dir;
      // AmiBroker: N-bar stop has the lowest priority, unless ExitAtStop = 1 (formula) or "Has priority" (settings) puts it first
      const order = stops.some((x) => x.type === 3 && (x.priority || x.exitAtStop === 1)) || (stops.some((x) => x.type === 3) && stops.some((x) => x.type !== 3 && x.exitAtStop === 1)) ? [3, 0, 1, 2] : [0, 1, 2, 3];   /* T12: an N-bar exit (made at the open) also comes before intrabar (ExitAtStop = 1) stops */
      for (const type of order) {
        for (const s of stops.filter((x) => x.type === type)) {
          if (!pos) break;
          if (!(s.mode > 0 || type === 3)) continue;
          const k = i - pos.ei, from = s.validFrom || 0, to = s.validTo === undefined ? -1 : s.validTo;
          if (k < from || (to >= 0 && k > to)) continue;
          const amt = s.amountArr ? (s.volatile ? s.amountArr[i] : s.amountArr[pos.ei]) : s.amount;
          if (!Number.isFinite(amt)) continue;
          if (type === 3) { if (k >= amt) { close(i, exitPx(dir, i), 'nbar'); blockUntil = i + (s.reentry || 0); } continue; }
          const pct = s.mode === 1, risk = s.mode === 3;
          let level;
          if (type === 0) level = dir > 0 ? F32(pos.ep) - (pct ? F32(pos.ep) * amt / 100 : amt) : F32(pos.ep) + (pct ? F32(pos.ep) * amt / 100 : amt);
          else if (type === 1) level = dir > 0 ? F32(pos.ep) + (pct ? F32(pos.ep) * amt / 100 : amt) : F32(pos.ep) - (pct ? F32(pos.ep) * amt / 100 : amt);
          else {
            const base = dir > 0 ? F32(pos.hi) : F32(pos.lo);
            if (risk) { const gain = dir > 0 ? F32(pos.hi) - F32(pos.ep) : F32(pos.ep) - F32(pos.lo); if (!(gain > 0)) continue; level = dir > 0 ? F32(pos.ep) + gain * (1 - amt / 100) : F32(pos.ep) - gain * (1 - amt / 100); }
            else level = dir > 0 ? base - (pct ? base * amt / 100 : amt) : base + (pct ? base * amt / 100 : amt);
          }
          level = snap(level);
          const eas = s.exitAtStop === undefined ? 0 : s.exitAtStop;
          const why = ['loss', 'profit', 'trail'][type];
          if (eas === 0) {                                  // only the trade price is compared with the stop
            const p = exitPx(dir, i), F = Math.fround, hit = type === 1 ? (dir > 0 ? F(p) >= level : F(p) <= level) : (dir > 0 ? F(p) <= level : F(p) >= level);
            if (hit) { close(i, p, why); blockUntil = i + (s.reentry || 0); }
          } else {
            const F = Math.fround, hit = type === 1 ? (dir > 0 ? F(bars.h[i]) >= level : F(bars.l[i]) <= level) : (dir > 0 ? F(bars.l[i]) <= level : F(bars.h[i]) >= level);   // AmiBroker: prices are 32-bit floats, the stop level is computed from them in double and NOT rounded back (18.8 +20% hits a 22.56 high; 20.5 -10% = 18.45 does not hit a 18.45 low)
            if (!hit) continue;
            if (eas === 2) { if (!pos.pending) { pos.pending = why; pos.pendingBar = i; pos.pendingReentry = s.reentry || 0; } }
            else {
              let p = level;
              // gap beyond the stop: filled at the open. AmiBroker (observed with ActivateStopsImmediately on): a trailing stop is filled at its level even when the bar opened below it
              // (a real gap through the stop shows up as an exit signal at the open instead), so no open clamp is applied to a trailing stop in that case.
              if (type === 2 && opt.activateStopsImmediately) p = level;
              else if (type !== 1) p = dir > 0 ? Math.min(level, bars.o[i]) : Math.max(level, bars.o[i]);
              else p = dir > 0 ? Math.max(level, bars.o[i]) : Math.min(level, bars.o[i]);
              p = Math.min(bars.h[i], Math.max(bars.l[i], p));
              close(i, p, why); blockUntil = i + (s.reentry || 0);
            }
          }
        }
        if (!pos) break;
      }
      };

  for (let i = 0; i < n; i++) {
    if (!(bars.c[i] > 0)) continue;
    const dir = pos ? pos.dir : 0;
    if (pos) { pos.hiPrev = pos.hi; pos.loPrev = pos.lo; pos.hi = Math.max(pos.hi, bars.h[i]); pos.lo = Math.min(pos.lo, bars.l[i]); }
    const held = pos ? i - pos.ei : 0;
    const blocked = pos && (held < holdBars || (holdDays > 0 && dayNum(bars.t[i]) - dayNum(bars.t[pos.ei]) < holdDays));
    // ---- a stop that fired last bar with ExitAtStop = 2 exits now at the normal price
    // ---- ActivateStopsImmediately OFF: the built-in stops are applied BEFORE the regular signals (AmiBroker T07: a max-loss stop fills at its level even when the exit signal is also true on that bar)
    if (pos && !blocked && !opt.activateStopsImmediately && i > pos.ei) runStops(i);
    // ---- AmiBroker ruin stop: a position is closed when its loss reaches 99.96% of the position value (a short: price +99.96%; a long: price -99.96%); a gap through the level fills at the open
    if (pos && i > pos.ei && opt.ruinStop !== false) {
      const F = Math.fround, lv = pos.dir < 0 ? pos.ep * 1.9996 : pos.ep * 0.0004;
      const hitR = pos.dir < 0 ? F(bars.h[i]) >= lv : F(bars.l[i]) <= lv;
      if (hitR) { const pr = pos.dir < 0 ? Math.max(lv, bars.o[i]) : Math.min(lv, bars.o[i]); close(i, Math.min(bars.h[i], Math.max(bars.l[i], pr)), 'ruin'); blockUntil = i + 1; }   /* the ruin exit uses the bar: no new entry on it (AmiBroker dropped IDBI's Buy on the very bar its never-filled short was ruined) */
    }
    // ---- exits by signal, and exits forced by a reverse entry signal (AmiBroker handles the regular signals first and the built-in stops after them: when both apply on one bar the signal price wins)
    if (pos && !blocked) {
      const exitSig = pos.dir > 0 ? sg(sig.sell, i - dS) : sg(sig.cover, i - dC);
      const revSig = opt.reverseEntrySignalForce && (pos.dir > 0 ? (shortOK && sg(sig.short, i - dSh)) : (longOK && sg(sig.buy, i - dB)));
      // sigScaleOut with a size in shares / % of position: only part of the position leaves (the portfolio works out how many shares); the trade stays open
      const exitVal = exitSig && sig.scaleOutPartial ? at(pos.dir > 0 ? sig.sell : sig.cover, pos.dir > 0 ? i - dS : i - dC, 0) : 0;
      if (exitSig && exitVal === SIG_SCALE_OUT) { if (i > pos.ei) pos.outs.push({ i, price: exitPx(pos.dir, i) }); }
      else if (exitSig) { close(i, exitPx(pos.dir, i), 'signal'); }
      else if (revSig) close(i, exitPx(pos.dir, i), 'reverse');
    }
    // ---- built-in stops (active from the bar after entry unless ActivateStopsImmediately)
    if (pos && !blocked && opt.activateStopsImmediately) runStops(i);
    // ---- a stop that fired on an earlier bar with Exit-at = 2 leaves now at the normal price, unless another (intraday) stop already closed the position on this bar (AmiBroker: profit target at 20% in mode 1 won over a pending trailing exit)
    if (pos && !blocked && pos.pending && pos.pendingBar < i) { const why = pos.pending, re = pos.pendingReentry || 0; close(i, exitPx(pos.dir, i), why); blockUntil = i + re; }
    // ---- scale-in (Buy = sigScaleIn while long / Short = sigScaleIn while short): the executed add is recorded on the position; the portfolio sizes and funds it
    if (pos && i > pos.ei && pos.adds && (pos.dir > 0 ? (longOK && isAdd(sig.buy, i - dB)) : (shortOK && isAdd(sig.short, i - dSh)))) pos.adds.push({ i, price: pos.dir > 0 ? buyPx(i) : shortPx(i), sigBar: Math.max(0, i - (pos.dir > 0 ? dB : dSh)) });
    // ---- entries
    if (!pos && i >= blockUntil) {
      // AmiBroker: while a position is open, a same-direction entry signal is redundant. So when the position was closed by its exit signal
      // on this very bar, the entry signal on this bar is dropped (no instant re-entry) unless the user switched ReenterSameBar on.
      const noLong = !opt.reenterSameBar && sigExitBar === i && sigExitDir > 0, noShort = !opt.reenterSameBar && sigExitBar === i && sigExitDir < 0;
      const lg = longOK && !noLong && sg(sig.buy, i - dB), sh = shortOK && !noShort && sg(sig.short, i - dSh);
      const d = lg ? 1 : sh ? -1 : 0;
      if (d) {
        const p = d > 0 ? buyPx(i) : shortPx(i); open(d, i, p);
        if (opt.allowSameBarExit && (d > 0 ? sg(sig.sell, i - dS) : sg(sig.cover, i - dC))) close(i, exitPx(d, i), 'signal');
        if (pos && opt.activateStopsImmediately && holdBars <= 0) runStops(i);
      }
    }
  }
  if (pos) trades.push({ dir: pos.dir, ei: pos.ei, xi: n - 1, ep: pos.ep, xp: bars.c[n - 1], reason: 'open', open: true, hi: pos.hi, lo: pos.lo, sigBar: pos.sigBar, adds: pos.adds, outs: pos.outs });
  return trades;
}

/** Single-security equity curve (AFL Equity(1)): all-in, long or short, compounding. */
export function singleEquity(bars, sig, opt = DEFAULT_OPTIONS) {
  const n = bars.t.length, eq = new Float64Array(n);
  let cash = opt.initialEquity; const tr = rawTrades(bars, sig, opt);
  let k = 0, cur = null;
  for (let i = 0; i < n; i++) {
    while (k < tr.length && tr[k].ei === i && !cur) {
      if (tr[k].xi === i) { cash += tr[k].dir * (cash / tr[k].ep) * (tr[k].xp - tr[k].ep); k++; continue; }
      cur = { ...tr[k], sh: cash / tr[k].ep }; k++;
    }
    if (cur && cur.xi === i) { cash += cur.dir * cur.sh * (cur.xp - cur.ep); cur = null; }
    eq[i] = cash + (cur ? cur.dir * cur.sh * (bars.c[i] - cur.ep) : 0);
  }
  return { equity: eq, trades: tr };
}

/** Commission: mode 1 % of trade, 2 per trade, 3 per share, 0 = the commission table (tiers) when one is defined. */
export function commissionFor(opt, value, shares) {
  const a = opt.commissionAmount || 0, v = Math.abs(value);
  if (opt.commissionMode === 1) return v * a / 100;
  if (opt.commissionMode === 2) return a;
  if (opt.commissionMode === 3) return Math.abs(shares) * a;
  const t = opt.commissionTable;
  if (opt.commissionMode === 0 && t) {
    const tiers = [...(t.tiers || [])].filter((x) => x && ((x.min || 0) > 0 || (x.max || 0) > 0));
    const basis = (x) => (x.basis === 'shares' ? Math.abs(shares) : v);
    const tier = tiers.find((x) => basis(x) >= (x.min || 0) && ((x.max || 0) === 0 || basis(x) <= x.max)) || t.default;
    if (tier && tier.type === undefined) {   // AmiBroker's table row: per share + per trade + % of value together, then min / max (amount or % of value)
      const cm = (tier.perShare || 0) * Math.abs(shares) + (tier.perTrade || 0) + (tier.pct || 0) * v / 100;
      let c = cm;
      if (tier.minAmt > 0) c = Math.max(c, tier.minAmt); if (tier.minPct > 0) c = Math.max(c, tier.minPct * v / 100);
      if (tier.maxAmt > 0) c = Math.min(c, tier.maxAmt); if (tier.maxPct > 0) c = Math.min(c, tier.maxPct * v / 100);
      return c;
    }
    if (tier) {
      let c = tier.type === 'share' ? Math.abs(shares) * (tier.amount || 0) : tier.type === 'pct' ? v * (tier.amount || 0) / 100 : (tier.amount || 0);
      if (tier.minComm > 0) c = Math.max(c, tier.minComm); if (tier.maxComm > 0) c = Math.min(c, tier.maxComm);
      return c;
    }
  }
  return 0;
}

// AmiBroker RoundLotSize: 1 = whole shares (default), 5 = multiples of 5, 0 = fractional shares allowed. The formula's own value wins over the setting.
const lotOf = (u, opt) => (Number.isFinite(u.roundLot) ? u.roundLot : Number.isFinite(opt.roundLotSize) ? opt.roundLotSize : 1);
const roundShares = (sh, lot) => (lot > 0 ? Math.floor(sh / lot + 1e-9) * lot : lot === 0 ? sh : Math.floor(sh + 1e-9));

/**
 * Pass 2. universe: [{ symbol, bars, trades, score(arr|undefined), size(arr|undefined), pointValue, marginDeposit, roundLot }]
 * Returns { trades, equityCurve:[{t,equity,cash,exposure,open,events}], stats }.
 */
export function portfolio(universe, opt = DEFAULT_OPTIONS) {
  const dates = [...new Set(universe.flatMap((u) => u.bars.t))].sort();
  const idxMap = universe.map((u) => new Map(u.bars.t.map((d, i) => [d, i])));
  const dIdx = new Map(dates.map((d, i) => [d, i]));   // the portfolio calendar (union of every symbol's bar dates): AmiBroker counts bars on it
  const fut = !!opt.futuresMode;
  let cash = opt.initialEquity, prevEq = cash, prevDate = null;
  const open = [], done = [], curve = [];
  const entriesByDate = new Map();
  universe.forEach((u, ui) => {
    for (const tr of u.trades) {
      const d = u.bars.t[tr.ei]; if (!entriesByDate.has(d)) entriesByDate.set(d, []);
      entriesByDate.get(d).push({ ui, tr, score: (() => { const v = at(u.score, tr.sigBar, 0); return Number.isNaN(v) ? 1 : v; /* AmiBroker ranks an empty (warm-up) PositionScore as 1 */ })() });
    }
  });
  const entered = new Set();   // trades that were actually opened
  const attempted = new Set();   // trades whose entry was tried and refused (funds): a later scale-in signal does not revive them
  const addsByDate = new Map();   // scale-ins (Buy = sigScaleIn): executed on the position's bar, sized like an entry, funded from cash, otherwise ignored (AmiBroker 'Ignored Scale-In ... insufficient funds')
  universe.forEach((u, ui) => { for (const tr of u.trades) for (const a of (tr.adds || [])) { const d = u.bars.t[a.i]; if (!addsByDate.has(d)) addsByDate.set(d, []); addsByDate.get(d).push({ ui, tr, a }); } });
  const outsByDate = new Map();   // scale-outs (Sell / Cover = sigScaleOut with a size in shares or % of position): part of the position is sold, the rest stays open
  universe.forEach((u, ui) => { for (const tr of u.trades) for (const o of (tr.outs || [])) { const d = u.bars.t[o.i]; if (!outsByDate.has(d)) outsByDate.set(d, []); outsByDate.get(d).push({ ui, tr, o }); } });
  const lastPx = (p, d) => { const i = idxMap[p.ui].get(d); if (i !== undefined) p.last = universe[p.ui].bars.c[i]; return p.last; };
  const valueOf = (p, price) => (fut ? p.margin * p.sh + p.dir * p.sh * p.pv * (price - p.ep) : p.dir * p.sh * price);
  const notional = (p, price) => (fut ? p.margin * p.sh : p.sh * price);
  // AmiBroker values an open position net of the commission its exit will cost, so equity (and the position size taken from it) is lower than cash + market price value.
  const mark = (p, price) => valueOf(p, price) - (opt.equityNetOfExitCost && !fut ? commissionFor(opt, notional(p, price), p.sh) : 0);

  for (const d of dates) {
    const events = [];
    // interest on uninvested cash (annual rate, per calendar day)
    if (opt.interestRate && prevDate && cash > 0) cash += cash * opt.interestRate / 100 * Math.max(0, dayNum(d) - dayNum(prevDate)) / 365;
    prevDate = d;
    // exits that happen on this date. With ActivateStopsImmediately AmiBroker triggers the stops AFTER the regular signals, so a position closed by a
    // stop frees its cash only after this bar's entries were taken (AmiBroker log: "Enter Long ..." lines come before the stop "Exit Long" lines).
    const isStopExit = (p) => !!opt.activateStopsImmediately && ['loss', 'profit', 'trail', 'nbar'].includes(p.tr.reason);   // boolean, never 0 (the option arrives as 0/1)
    const doExits = (late) => {
      for (let k = open.length - 1; k >= 0; k--) {
        const p = open[k], xd = universe[p.ui].bars.t[p.tr.xi];
        if (xd === d && !p.tr.open && isStopExit(p) === late) exitPos(p, k);
      }
    };
    const exitPos = (p, k) => {
      const val = notional(p, p.tr.xp);
      const c = commissionFor(opt, val, p.sh);
      cash += valueOf(p, p.tr.xp) - c - earlyFee(p.tr, universe[p.ui].bars.t, opt, val, c, dIdx);
      done.push(finish(p, universe, p.tr.xp, p.tr.xi, c)); events.push(`${p.dir > 0 ? 'Sell' : 'Cover'} ${universe[p.ui].symbol} @ ${p.tr.xp.toFixed(2)} x ${p.sh}`);
      open.splice(k, 1);
    };
    // AmiBroker log order on a bar: scale-ins FIRST (cash not yet freed by this bar's exits), then the exits, then the new entries
    const scaleIn = (ad) => {
      const p = open.find((q) => q.tr === ad.tr);
      if (!p) return;   // AmiBroker: a scale-in of a raw trade that was never entered (not funded / not selected) is simply ignored; a scale-in signal while the symbol's own signal state is FLAT is an ordinary Buy and is handled in rawTrades
      const u = universe[ad.ui], price = ad.a.price;
      let eq = cash, eqNet = cash; for (const q of open) { const px = lastPx(q, d) ?? q.ep; eq += valueOf(q, px); eqNet += mark(q, px); }
      const sizeEq = opt.usePrevBarEquity ? prevEq : eqNet;
      const sz = at(u.size, ad.a.i, NaN), ps = opt.positionSize || { size: 100, type: 2 };
      const value = Number.isFinite(sz) && sz !== 0 ? (sz > 0 ? sz : -sz / 100 * sizeEq) : (ps.type === 1 ? ps.size : ps.size / 100 * sizeEq);
      const lot = lotOf(u, opt); let n = ps.type === 4 && !Number.isFinite(sz) ? ps.size : roundShares(value / price, lot);
      const bp = eq * 100 / (opt.accountMargin || 100) - open.reduce((s, q) => s + (q.dir < 0 ? q.sh * (2 * q.ep - (q.last ?? q.ep)) : q.sh * (q.last ?? q.ep)), 0);
      let c = commissionFor(opt, n * price, n);
      /* AmiBroker: a scale-in is never trimmed to fit (501 of 501 executed scale-ins are exactly floor(5% of prev equity / price)); if it does not fit it is ignored */
      if (!(n >= Math.max(lot > 0 ? lot : 1, opt.minShares || 1)) || n * price + c > bp + 1e-9) { events.push(`Ignored scale-in ${u.symbol}: insufficient funds`); return; }
      p.ep = (p.sh * p.ep + n * price) / (p.sh + n); p.sh += n; p.entryCommission += c; p.scaleIns = (p.scaleIns || 0) + 1;
      cash -= p.dir * n * price + c; events.push(`Scale-in ${u.symbol} @ ${price.toFixed(2)} x ${n}`);
    };
    // AmiBroker walks the open positions in the order they were opened; each one is either exited (cash freed at once) or scaled in, so a scale-in can use the cash of an exit that came earlier in that order (T11 6/8/2001: BIRLACORPN's exit funded COROMANDEL's scale-in, which left SCHAEFFLER unfunded)
    // scale-outs: shares to sell = the size of the formula on that bar (spsShares) or a % of the shares still held (spsPercentOfPosition); never more than the position
    const scaleOut = (p, out) => {
      const u = universe[p.ui], price = out.price;
      const sz = at(u.size, out.i, NaN), ps = opt.positionSize || { size: 100, type: 2 }, ty = Number.isFinite(sz) && sz !== 0 ? (u.sizeType || ps.type) : ps.type, val = Number.isFinite(sz) && sz !== 0 ? sz : ps.size;
      let n = ty === 4 ? Math.floor(val) : ty === 3 ? Math.floor(p.sh * val / 100) : p.sh;
      if (!(n >= 1)) return;
      if (n >= p.sh) { p.tr.xi = out.i; p.tr.xp = price; exitPos(p, open.indexOf(p)); return; }
      const frac = n / p.sh, c = commissionFor(opt, notional({ ...p, sh: n }, price), n), q = { ...p, sh: n, entryCommission: (p.entryCommission || 0) * frac, tr: { ...p.tr, reason: 'scale-out', open: false } };
      cash += valueOf({ ...p, sh: n }, price) - c;
      done.push(finish(q, universe, price, out.i, c)); events.push(`Scale-out ${u.symbol} @ ${price.toFixed(2)} x ${n}`);
      p.entryCommission = (p.entryCommission || 0) - q.entryCommission; p.sh -= n;
    };
    for (const so of (outsByDate.get(d) || [])) { const p = open.find((q) => q.tr === so.tr); if (p) scaleOut(p, so.o); }
    const addMap = new Map((addsByDate.get(d) || []).map((ad) => [ad.tr, ad]));
    for (const p of open.slice()) {
      const xd = universe[p.ui].bars.t[p.tr.xi];
      if (xd === d && !p.tr.open && !isStopExit(p)) { exitPos(p, open.indexOf(p)); continue; }
      const ad = addMap.get(p.tr); if (ad) scaleIn(ad);
    }
    doExits(false);
    // entries on this date, best score first
    let cands = (entriesByDate.get(d) || []);
    const byScore = (a, b) => Math.abs(b.score) - Math.abs(a.score);
    if (opt.separateLongShortRank) {
      const L = cands.filter((c) => c.tr.dir > 0).sort(byScore), Sh = cands.filter((c) => c.tr.dir < 0).sort(byScore), mix = [];
      for (let k = 0; k < Math.max(L.length, Sh.length); k++) { if (L[k]) mix.push(L[k]); if (Sh[k]) mix.push(Sh[k]); }
      cands = mix;
    } else cands = [...cands].sort(byScore);
    for (const cd of cands) {
      if (open.length >= opt.maxOpenPositions) break;
      const u = universe[cd.ui], tr = cd.tr;
      if (tr.dir > 0 && opt.maxOpenLong > 0 && open.filter((p) => p.dir > 0).length >= opt.maxOpenLong) continue;
      if (tr.dir < 0 && opt.maxOpenShort > 0 && open.filter((p) => p.dir < 0).length >= opt.maxOpenShort) continue;
      let eq = cash, eqNet = cash; for (const p of open) { const px = lastPx(p, d) ?? p.ep; eq += valueOf(p, px); eqNet += mark(p, px); }
      const sizeEq = opt.usePrevBarEquity ? prevEq : eqNet;
      const pv = u.pointValue > 0 ? u.pointValue : 1;
      let margin = 0; if (fut) { const md = u.marginDeposit || 0; margin = md > 0 ? md : md < 0 ? -md / 100 * tr.ep * pv : tr.ep * pv; }
      let value, shares = 0;
      const sz = at(u.size, tr.ei, NaN);   /* AmiBroker reads PositionSize on the bar the trade is executed (entry bar); the score is read on the signal bar */
      if (Number.isFinite(sz) && sz > 0 && u.sizeType === 4) { shares = Math.floor(sz); value = shares * tr.ep; }   // SetPositionSize( array, spsShares ): the array holds the shares of the entry bar
      else if (Number.isFinite(sz) && sz !== 0) value = sz > 0 ? sz : -sz / 100 * sizeEq;
      else {
        const ps = opt.positionSize || { size: 100, type: 2 };
        value = ps.type === 1 ? ps.size : ps.type === 2 || ps.type === 3 ? ps.size / 100 * sizeEq : NaN;
        if (ps.type === 4) shares = ps.size;
      }
      const lot = lotOf(u, opt);
      if (opt.maxPosValue > 0 && Number.isFinite(value) && value > opt.maxPosValue) value = opt.maxPosValue;   // AmiBroker "Max. pos. value" (0 = no maximum)
      if (!shares) shares = roundShares(value / (fut ? margin : tr.ep), lot);
      else if (opt.maxPosValue > 0 && !fut && shares * tr.ep > opt.maxPosValue) shares = roundShares(opt.maxPosValue / tr.ep, lot);
      const minSh = Math.max(lot > 0 ? lot : 1, opt.minShares || 1), failStop = opt.stopEntriesOnFailure;   // AmiBroker: the first entry that cannot be filled ends the entries of this bar
      if (shares < minSh && failStop) { attempted.add(tr); events.push(`Not entered ${u.symbol}: position value ${Number.isFinite(value) ? value.toFixed(2) : value} buys fewer than ${minSh} share(s) at ${tr.ep.toFixed(2)}`); break; }
      if (opt.limitVolPct > 0) { const vol = u.bars.v ? u.bars.v[tr.ei] : 0; if (vol > 0 || !opt.noVolLimitIfZero) shares = Math.min(shares, roundShares(vol * opt.limitVolPct / 100, lot)); }
      if (shares < Math.max(lot > 0 ? lot : 1, opt.minShares || 1)) continue;
      const cost = (n) => (fut ? margin * n : n * tr.ep);
      const bp = eq * 100 / (opt.accountMargin || 100) - open.reduce((s, p) => s + (p.dir < 0 && !fut ? p.sh * (2 * p.ep - (p.last ?? p.ep)) : notional(p, p.last ?? p.ep)), 0);   /* AmiBroker: a short ties up its ENTRY value in cash (cash = equity - market value, with a short's market value sh*(2*entry-price)) */
      if (cost(shares) + commissionFor(opt, cost(shares), shares) > bp + 1e-9) {
        if (!opt.allowPositionShrinking && !(Number.isFinite(value) && value <= bp + 1e-9 && opt.shrinkForCommission !== 0)   /* AmiBroker: a request whose VALUE fits the cash is trimmed to leave room for commission; a request bigger than the cash is skipped */) { if (failStop) { attempted.add(tr); events.push(`Not entered ${u.symbol}: insufficient funds`); break; } continue; }
        let f = Number.isFinite(value) && !fut ? value / tr.ep : shares, n2 = shares; const maxSteps = opt.allowPositionShrinking ? Infinity : 1; let steps = 0; while (n2 > 0 && steps < maxSteps && cost(n2) + commissionFor(opt, cost(n2), n2) > bp) { steps++; f *= 0.9995; const nx = roundShares(f, lot); n2 = (nx < n2 || maxSteps === 1) ? nx : roundShares(n2 - (lot > 0 ? lot : 1), lot); }   // capped mode (no shrinking): ONE 0.05% trim of the unrounded size, nothing more (BATAINDIA 348.78 -> 348 shares does not fit, so AmiBroker refuses the trade)
        if (cost(n2) + commissionFor(opt, cost(n2), n2) > bp + 1e-9) { if (failStop) { attempted.add(tr); events.push(`Not entered ${u.symbol}: insufficient funds`); break; } continue; }   // AmiBroker (no shrinking): only a 0.05% trim is tried (CUB 74,734 -> 74,697 entered; CEMPRO needing 0.7% was refused)
        shares = n2; if (shares < Math.max(lot > 0 ? lot : 1, opt.minShares || 1)) continue;
      }
      if (opt.minPosValue > 0 && shares * tr.ep < opt.minPosValue) { if (failStop) { attempted.add(tr); events.push(`Not entered ${u.symbol}: position value below MinPosValue`); break; } continue; }   /* AmiBroker: like any entry that cannot be filled, it ends the entries of this bar */
      const c = commissionFor(opt, cost(shares), shares);
      const p = { ui: cd.ui, tr, dir: tr.dir, sh: shares, ep: tr.ep, ed: d, entryCommission: c, last: tr.ep, pv, margin, fut };
      cash -= (fut ? margin * shares : tr.dir * shares * tr.ep) + c;
      entered.add(tr); open.push(p); events.push(`${tr.dir > 0 ? 'Buy' : 'Short'} ${u.symbol} @ ${tr.ep.toFixed(2)} x ${shares}`);
      if (tr.xi === tr.ei && !tr.open && !isStopExit(p)) {   /* a stop that fired on the entry bar (ActivateStopsImmediately) is carried out after the entries: the cash stays tied up until then */                                // exited on the same bar (a position merely still open on the last bar is NOT an exit: it keeps its cash)
        open.pop(); const val = notional(p, tr.xp); const c2 = commissionFor(opt, val, p.sh);
        cash += valueOf(p, tr.xp) - c2 - earlyFee(tr, u.bars.t, opt, val, c2, dIdx); done.push(finish(p, universe, tr.xp, tr.xi, c2)); events.push(`${tr.dir > 0 ? 'Sell' : 'Cover'} ${u.symbol} @ ${tr.xp.toFixed(2)} x ${shares}`);
      }
    }
    doExits(true);
    let eqv = cash, invested = 0;
    for (const p of open) { const l = lastPx(p, d) || p.ep; eqv += mark(p, l); invested += notional(p, l); }
    curve.push({ t: d, equity: eqv, cash, exposure: eqv > 0 ? 100 * invested / eqv : 0, open: open.length, events });
    prevEq = eqv;
  }
  // positions still open at the end are marked at the last close
  for (const p of open) { const lp = p.last ?? p.ep; done.push(finish(p, universe, lp, p.tr.xi, opt.equityNetOfExitCost === 0 ? 0 : commissionFor(opt, notional(p, lp), p.sh), true)); }   // AmiBroker's trade list charges an open trade its exit commission too
  done.sort((a, b) => (a.entryDate < b.entryDate ? -1 : a.entryDate > b.entryDate ? 1 : 0));
  return { trades: done, equityCurve: curve, stats: computeStats(done, curve, opt) };
}

/** Early-exit fee (EarlyExitBars / EarlyExitDays with EarlyExitFee %). Verified against AmiBroker 6.93 detailed logs (T10, T10b):
 *  - bars are counted on the PORTFOLIO calendar (union of all symbols' bar dates), not on the symbol's own bars;
 *  - the fee is % of (exit value - exit commission) and is taken from cash/equity only -- the trade list's commission and profit do not show it. */
function earlyFee(tr, t, opt, value, commission, dIdx) {
  if (!(opt.earlyExitFee > 0)) return 0;
  const bars = dIdx.get(t[tr.xi]) - dIdx.get(t[tr.ei]), days = dayNum(t[tr.xi]) - dayNum(t[tr.ei]);
  const early = (opt.earlyExitBars > 0 && bars < opt.earlyExitBars) || (opt.earlyExitDays > 0 && days < opt.earlyExitDays);
  return early ? (value - commission) * opt.earlyExitFee / 100 : 0;
}

/** % Profit as AmiBroker shows it: net profit (after commission) over the entry position value. Falls back to the price change. */
function pctNet(p, net, dir, xp) {
  const base = p.margin > 0 && p.pv > 0 && p.sh > 0 && p.fut ? p.margin * p.sh : p.sh * p.ep;
  return base > 0 ? net / base * 100 : dir * (xp / p.ep - 1) * 100;
}

function finish(p, universe, xp, xi, exitCommission, still = false) {
  const u = universe[p.ui], dir = p.dir, tr = p.tr, pv = p.pv || 1;
  const gross = dir * p.sh * pv * (xp - p.ep), cost = (p.entryCommission || 0) + (exitCommission || 0);
  const mae = dir > 0 ? (tr.lo - p.ep) / p.ep * 100 : (p.ep - tr.hi) / p.ep * 100;
  const mfe = dir > 0 ? (tr.hi - p.ep) / p.ep * 100 : (p.ep - tr.lo) / p.ep * 100;
  return {
    symbol: u.symbol, trade: dir > 0 ? 'Long' : 'Short', entryDate: u.bars.t[tr.ei], entryPrice: p.ep, exitDate: u.bars.t[Math.min(xi, u.bars.t.length - 1)],
    exitPrice: xp, shares: p.sh, profit: gross - cost, pctProfit: pctNet(p, gross - cost, dir, xp), bars: Math.max(0, xi - tr.ei), reason: tr.reason,
    mae, mfe, commission: cost, open: !!still,
  };
}

/** Individual backtest: each symbol trades with its own account (AmiBroker "Individual Backtest"). */
export function individual(universe, opt = DEFAULT_OPTIONS) {
  const per = universe.map((u) => ({ symbol: u.symbol, ...portfolio([u], opt) }));
  const trades = per.flatMap((p) => p.trades).sort((a, b) => (a.entryDate < b.entryDate ? -1 : 1));
  // combined curve: sum of the accounts day by day (carry the last value forward)
  const dates = [...new Set(per.flatMap((p) => p.equityCurve.map((c) => c.t)))].sort();
  const last = per.map(() => null), pos = per.map(() => 0), curve = [];
  for (const d of dates) {
    let eq = 0, exp = 0;
    per.forEach((p, k) => { while (pos[k] < p.equityCurve.length && p.equityCurve[pos[k]].t <= d) { last[k] = p.equityCurve[pos[k]]; pos[k]++; } eq += last[k] ? last[k].equity : opt.initialEquity; exp += last[k] ? last[k].exposure : 0; });
    curve.push({ t: d, equity: eq, exposure: per.length ? exp / per.length : 0, open: 0, events: [] });
  }
  const o2 = { ...opt, initialEquity: opt.initialEquity * per.length };
  return { trades, equityCurve: curve, perSymbol: per, stats: computeStats(trades, curve, o2) };
}

/** Rotational mode: every bar rank the symbols by PositionScore, hold the best MaxOpenPositions. */
export function rotational(universe, opt = DEFAULT_OPTIONS) {
  const dates = [...new Set(universe.flatMap((u) => u.bars.t))].sort();
  const idxMap = universe.map((u) => new Map(u.bars.t.map((d, i) => [d, i])));
  const delay = (opt.tradeDelays || [0])[0] || 0;
  let cash = opt.initialEquity, prevEq = cash; const open = [], done = [], curve = [];
  const maxPos = Math.max(1, opt.maxOpenPositions), worst = opt.worstRankHeld > 0 ? opt.worstRankHeld : maxPos;
  const priceOf = (ui, d) => { const i = idxMap[ui].get(d); return i === undefined ? undefined : i; };
  const tp = { ...DEFAULT_OPTIONS.tradePrices, ...(opt.tradePrices || {}) };
  for (let di = 0; di < dates.length; di++) {
    const d = dates[di];
    const ranked = [];
    universe.forEach((u, ui) => {
      const i = priceOf(ui, d); if (i === undefined) return;
      const s = at(u.score, Math.max(0, i - delay), NaN);
      if (Number.isFinite(s) && s !== 0) ranked.push({ ui, s, a: Math.abs(s), dir: s > 0 ? 1 : -1, i });   /* AmiBroker: rank by |score|, sign gives direction */
    });
    ranked.sort((a, b) => b.a - a.a || a.ui - b.ui);
    const rankOf = new Map(ranked.map((r, k) => [r.ui, k + 1]));
    for (let k = open.length - 1; k >= 0; k--) {
      const p = open[k], r = rankOf.get(p.ui), i = priceOf(p.ui, d);
      if (i === undefined) continue;
      if (r === undefined || r > worst) {
        const u = universe[p.ui], xp = at(u.sellPrice, i, priceAt(u.bars, tp.sell, i)) ?? u.bars.c[i], c = commissionFor(opt, p.sh * xp, p.sh);
        cash += p.sh * p.ep + p.dir * p.sh * (xp - p.ep) - c;
        done.push(finish({ ...p, tr: { ...p.tr, xi: i } }, universe, xp, i, c));
        open.splice(k, 1);
      }
    }
    for (const r of ranked) {
      if (open.length >= maxPos) break;
      if (open.some((p) => p.ui === r.ui)) continue;
      const u = universe[r.ui], ep = at(u.buyPrice, r.i, priceAt(u.bars, tp.buy, r.i)) ?? u.bars.c[r.i];
      let eq = cash; for (const p of open) { const i = priceOf(p.ui, d); eq += p.sh * p.ep + p.dir * p.sh * ((i === undefined ? p.last : universe[p.ui].bars.c[i]) - p.ep); }
      if (opt.usePrevBarEquity) eq = prevEq;   /* AmiBroker T03b: positions are sized on the previous bar's closing equity (10% of 100000 = 10000 for every entry of the first bar) */
      const ps = opt.positionSize && opt.positionSize.size ? opt.positionSize : { size: 100 / maxPos, type: 2 };
      const size = opt.positionSize === DEFAULT_OPTIONS.positionSize || (opt.positionSize.size === 100 && opt.positionSize.type === 2) ? { size: 100 / maxPos, type: 2 } : ps;
      const sz = at(u.size, r.i, NaN);
      const value = Number.isFinite(sz) && sz !== 0 ? (sz > 0 ? sz : -sz / 100 * eq) : (size.type === 1 ? size.size : size.size / 100 * eq);
      let shares = size.type === 4 && !Number.isFinite(sz) ? size.size : roundShares(value / ep, lotOf(u, opt));
      if (shares < 1) continue;
      let c = commissionFor(opt, shares * ep, shares);
      if (shares * ep + c > cash) { if (!opt.allowPositionShrinking) break;   /* AmiBroker: a candidate that cannot be funded ends the bar's entries (HINDZINC 'not entered because of insufficient funds') */ shares = Math.floor((cash - c) / ep); if (shares < 1) continue; c = commissionFor(opt, shares * ep, shares); }
      cash -= shares * ep + c;
      open.push({ ui: r.ui, dir: r.dir, sh: shares, ep, ed: d, entryCommission: c, last: ep, pv: 1, tr: { dir: r.dir, ei: r.i, xi: r.i, ep, lo: ep, hi: ep, reason: 'rank' } });
    }
    let posVal = 0;
    for (const p of open) { const i = priceOf(p.ui, d); if (i !== undefined) { p.last = universe[p.ui].bars.c[i]; p.tr.hi = Math.max(p.tr.hi, universe[p.ui].bars.h[i]); p.tr.lo = Math.min(p.tr.lo, universe[p.ui].bars.l[i]); } posVal += p.sh * p.ep + p.dir * p.sh * (p.last - p.ep) - (opt.equityNetOfExitCost === 0 ? 0 : commissionFor(opt, p.sh * p.last, p.sh)); }   /* AmiBroker values an open position net of the commission its exit would cost (T03b: market value 85,192.78 = 86,053.32 x 0.99) */
    const eqv = cash + posVal; prevEq = eqv;
    curve.push({ t: d, equity: eqv, cash, exposure: eqv > 0 ? 100 * posVal / eqv : 0, open: open.length, events: [] });
  }
  for (const p of open) done.push(finish({ ...p, tr: { ...p.tr, xi: universe[p.ui].bars.t.length - 1, open: true } }, universe, p.last, universe[p.ui].bars.t.length - 1, 0, true));
  return { trades: done, equityCurve: curve, stats: computeStats(done, curve, opt) };
}
