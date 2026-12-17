// Analysis engine: Scan, Exploration, Backtest (portfolio / individual), Optimization (exhaustive / smart), Walk-Forward, Monte Carlo. No DOM.
//   loadBars(symbol) -> Promise<{t,o,h,l,c,v,dq,delpct}|null>
import { aflEngine } from './afl-engine.js';
import { periodKey } from './timeframe.js';
import { isIntraday } from './intraday.js';
import { rawTrades, portfolio, rotational, individual, optionsFromResult } from './bt-core.js';
import { computeStats } from './bt-report.js';
import { settingsToOptions, defaultSettings } from './analysis-settings.js';
import { colorToHex } from './afl-engine.js';

// Optimization targets: AmiBroker's list (same names, same order) first, then the ones only this app has. [label, direction (1 = higher is better, -1 = lower is better)]
export const METRICS = {
  losers: ['# of losers', -1], winners: ['# of winners', 1], trades: ['# trades', 1], lossPct: ['% of losers', -1], winPct: ['% of winners', 1],
  avgProfitPct: ['Average % Profit/Loss', 1], avgBars: ['Average Bar Held', 1], avgProfit: ['Average Profit/Loss', 1], cagr: ['CAR', 1], carMdd: ['CAR/MDD', 1],
  exposure: ['Exposure %', 1], kRatio: ['K-Ratio', 1], avgLossPct: ['L. Avg. % Loss', 1], avgBarsLoss: ['L. Avg. Bar Held', -1], avgLoss: ['L. Avg. loss', 1], grossLoss: ['L.tot. Loss', 1],
  maxDrawdownPct: ['Max. Sys % Drawdown', -1], maxDrawdown: ['Max. sys Drawdown', -1], maxTradeDrawdownPct: ['Max. Trade % Drawdown', -1], maxTradeDrawdown: ['Max. Trade Drawdown', -1],
  netProfitPct: ['Net % profit', 1], netProfit: ['Net Profit', 1], payoffRatio: ['Payoff Ratio', 1], profitFactor: ['Profit Factor', 1], riskAdjReturn: ['RAR', 1], rarMdd: ['RAR/MDD', 1],
  recoveryFactor: ['Recovery Factor', 1], riskRewardRatio: ['RRR', 1], sharpeTrades: ['Sharpe Ratio', 1], stdError: ['Standard Error', -1], ulcerIndex: ['Ulcer Index', -1],
  ulcerPerformance: ['Ulcer Perf. Index', 1], avgWinPct: ['W. Avg % Profit', 1], avgBarsWin: ['W. Avg. Bar Held', 1], avgWin: ['W. Avg. Profit', 1], grossProfit: ['W. Tot. Profit', 1],
  sharpe: ['Sharpe ratio (daily returns)', 1], sortino: ['Sortino ratio', 1],
};

// ------------------------------------------------------------------ time frames
/** Arrays of a longer time frame built from daily arrays (same rules as the chart: first open, max high, min low, last close, sum volume). */
export function resampleArrays(b, tf) {
  if (!tf || tf === 'D') return b;
  const out = { t: [], o: [], h: [], l: [], c: [], v: [], dq: [], delpct: [] };
  let key = null, i0 = -1;
  const push = (i) => {
    out.t.push(b.t[i]); out.c.push(b.c[i]);
    out.o.push(out._o); out.h.push(out._h); out.l.push(out._l); out.v.push(out._v); out.dq.push(b.dq ? b.dq[i] : NaN);
    out.delpct.push(b.delpct ? b.delpct[i] : NaN);
  };
  for (let i = 0; i < b.t.length; i++) {
    const k = periodKey(b.t[i], tf);
    if (k !== key) {
      if (i0 >= 0) push(i - 1);
      key = k; i0 = i; out._o = b.o[i]; out._h = b.h[i]; out._l = b.l[i]; out._v = Number.isFinite(b.v[i]) ? b.v[i] : 0;
    } else {
      if (b.h[i] > out._h || (Number.isNaN(out._h) && !Number.isNaN(b.h[i]))) out._h = b.h[i];   // empty (padded, not yet listed) bars are skipped
      if (b.l[i] < out._l || (Number.isNaN(out._l) && !Number.isNaN(b.l[i]))) out._l = b.l[i];
      if (Number.isNaN(out._o) && !Number.isNaN(b.o[i])) out._o = b.o[i];
      out._v += Number.isFinite(b.v[i]) ? b.v[i] : 0;
    }
  }
  if (i0 >= 0) push(b.t.length - 1);
  delete out._o; delete out._h; delete out._l; delete out._v;
  return out;
}

const sliceArr = (a, from, to) => (a && typeof a === 'object' && a.length !== undefined ? Float64Array.from(a.subarray ? a.subarray(from, to + 1) : a.slice(from, to + 1)) : a);
const sliceBars = (b, from, to) => ({ t: b.t.slice(from, to + 1), o: b.o.slice(from, to + 1), h: b.h.slice(from, to + 1), l: b.l.slice(from, to + 1), c: b.c.slice(from, to + 1), v: b.v.slice(from, to + 1) });
const lowerBound = (t, d) => { let lo = 0, hi = t.length; while (lo < hi) { const m = (lo + hi) >> 1; if (t[m] < d) lo = m + 1; else hi = m; } return lo; };
const dayNum = (d) => Date.parse(String(d).slice(0, 10)) / 86400000;   // intraday labels 'YYYY-MM-DD HH:MM' count as their day

/**
 * Range, like AmiBroker's Range box: {mode:'all'} | {mode:'bars', n} (N recent bars) | {mode:'days', n} (N recent days) | {mode:'dates', from, to}
 * Old callers pass from / to instead.
 */
export function normRange(range, from, to) {
  if (range && range.mode) return range;
  if (from || to) return { mode: 'dates', from: from || null, to: to || null };
  return { mode: 'all' };
}
export function rangeOf(b, range, from, to) {
  const r = normRange(range, from, to), last = b.t.length - 1;
  if (last < 0) return [0, -1];
  if (r.mode === 'bars') return [Math.max(0, last - Math.max(1, r.n | 0) + 1), last];
  if (r.mode === 'days') { const cut = new Date(dayNum(b.t[last]) * 86400000 - (Math.max(1, r.n | 0) - 1) * 86400000).toISOString().slice(0, 10); return [lowerBound(b.t, cut), last]; }
  const a = r.from ? lowerBound(b.t, r.from) : 0;
  let z = r.to ? lowerBound(b.t, r.to + '\uffff') - 1 : last;
  return [a, Math.min(z, last)];
}

// ------------------------------------------------------------------ choosing symbols (Apply to / Filter)
const wildcard = (p) => new RegExp('^' + p.trim().replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
/**
 * apply: 'current' | 'all' | 'filter'.  filter = {include:[keys], exclude:[keys], names:'RELI*, TCS', typed:'A, B', limit:N}
 * keys are "type|name" from CategoryStore.options(). Empty include = every symbol.
 */
/** Index symbols (^NIFTY50, ^NIFTYBANK ...) share the data files with the stocks but are left out of 'all stocks' runs. */
export const isIndexSym = (s) => String(s).startsWith('^');

export function resolveSymbols({ apply = 'all', current = '', all = [], filter = {}, store = null, maxSymbols = 0 }) {
  let list;
  if (apply === 'current') list = current ? [current] : [];
  else if (apply === 'filter') {
    const f = filter || {}, up = (s) => String(s).toUpperCase();
    const inc = (f.include || []).length ? new Set((f.include || []).flatMap((k) => (store ? store.resolve(k, all) : []).map(up))) : null;
    const exc = new Set((f.exclude || []).flatMap((k) => (store ? store.resolve(k, all) : []).map(up)));
    const rawPats = String(f.names || '').split(/[,\s]+/).filter(Boolean), pats = rawPats.map(wildcard);
    const wantIdx = rawPats.some((x) => x.startsWith('^'));            // indices (^NIFTY50 ...) only when asked for by a pattern starting with ^ (or typed / in a chosen list)
    list = all.filter((s) => (!isIndexSym(s) || wantIdx || (inc && inc.has(up(s)))) && (!inc || inc.has(up(s))) && !exc.has(up(s)) && (!pats.length || pats.some((p) => p.test(s))));
    const typed = String(f.typed || '').split(/[,\s]+/).map((x) => x.trim().toUpperCase()).filter(Boolean);
    for (const t of typed) if (!list.some((s) => up(s) === t) && !exc.has(t)) list.push(all.find((s) => up(s) === t) || t);
    if (f.limit > 0) list = list.slice(0, f.limit);
  } else list = all.filter((x) => !isIndexSym(x));        // 'all' = stocks only; indices are not part of a scan unless named
  let capped = false;
  if (maxSymbols > 0 && list.length > maxSymbols && apply !== 'current') { list = list.slice(0, maxSymbols); capped = true; }
  return { symbols: list, capped };
}

// ------------------------------------------------------------------ session
/** AmiBroker keeps every price as a 32-bit float; the same rounding here makes prices, profits and indicator ties come out as in AmiBroker (e.g. a 71402.56 price is really 71402.5625). Volume is left alone. */
const toFloat32Prices = (b) => {
  const f = (a) => (a && a.length !== undefined ? Array.from(a, Math.fround) : a);
  return { ...b, o: f(b.o), h: f(b.h), l: f(b.l), c: f(b.c) };
};
/** Shared loader with a cache; foreign symbols asked for by a formula are fetched and the formula is run again. */
/** AmiBroker "Pad and align all data to reference symbol": every symbol gets exactly the reference symbol's dates. A date the symbol does not have is filled
 *  with a copy of the previous bar (volume 0); dates before its first bar stay empty (NaN); dates that are not in the reference are dropped. */
export function padToReference(b, ref) {
  const n = ref.t.length, out = { ...b }, keys = Object.keys(b).filter((k) => b[k] && b[k].length === b.t.length && k !== 't');
  const pos = new Map(); b.t.forEach((d, i) => pos.set(d, i));
  out.t = ref.t.slice();
  for (const k of keys) out[k] = new Array(n);
  let last = -1;
  for (let j = 0; j < n; j++) {
    const i = pos.get(ref.t[j]);
    if (i !== undefined) { last = i; for (const k of keys) out[k][j] = b[k][i]; continue; }
    // not traded on this date. Any bars of the symbol between the previous and this reference date are lost, as in AmiBroker
    for (const k of keys) {
      if (last < 0) out[k][j] = (k === 'o' || k === 'h' || k === 'l' || k === 'c') ? NaN : 0;
      else if (k === 'o' || k === 'h' || k === 'l' || k === 'c') out[k][j] = b[k][last];   // AmiBroker copies the previous bar (SHRIRAMFIN 2000-11-10: weekly open 3.70 = open of the previous bar, not its close 4.86)
      else out[k][j] = 0;
    }
  }
  return out;
}
export function makeSession(loadBars, interval = 'D', padRef = () => '') {
  const cache = new Map(), foreign = {}, session = { report: null };
  let refBars; const refSym = padRef ? String(padRef() || '').trim() : '';
  const getRef = async () => { if (!refSym) return null; if (refBars === undefined) { try { const r = await loadBars(refSym, interval); refBars = r && r.t && r.t.length ? r : null; } catch (e) { refBars = null; } } return refBars; };
  const get = async (sym) => {
    if (cache.has(sym)) return cache.get(sym);
    let b = null; try { b = await loadBars(sym, interval); } catch (e) { b = null; }
    if (b && b.t && b.t.length) {
      b = toFloat32Prices(b);
      const ref = await getRef();   // padding is done on the base bars, before they are compressed to weekly / monthly, as AmiBroker does. Intraday bars are padded the same way (bar time stamps are the dates)
      if (ref) b = padToReference(b, toFloat32Prices(ref));
      b = isIntraday(interval) ? b : resampleArrays(b, interval);
    } else b = null;   // intraday bars are already built
    cache.set(sym, b); return b;
  };
  const runOn = async (sym, bars, code, opts) => {
    let res = aflEngine.run(code, bars, { interval, ...opts, symbol: sym, foreign });
    for (let tries = 0; tries < 2 && res.needSymbols && res.needSymbols.length; tries++) {
      const missing = res.needSymbols.filter((x) => !foreign[x]);
      await loadMany(missing);
      if (!missing.some((x) => foreign[x])) break;
      res = aflEngine.run(code, bars, { interval, ...opts, symbol: sym, foreign });
    }
    return res;
  };
  // a formula that reads other symbols (Foreign) gets the whole universe up front: no throw-away first run just to find out which symbols it asks for
  // loads many symbols at once (a few at a time: intraday bars come from the intraday server / Yahoo, one request per symbol) and reports "Loading data" to the progress bar
  const loadMany = async (syms, cancel, conc = 4) => {
    const todo = syms.filter((x) => !foreign[x]); let next = 0, done = 0;
    const worker = async () => {
      while (next < todo.length && !(cancel && cancel.stop)) {
        const sym = todo[next++]; const fb = await get(sym); if (fb) foreign[sym] = fb;
        done++; if (session.report && todo.length > 1) session.report(done, todo.length, 'Loading data ' + sym);
      }
    };
    await Promise.all(Array.from({ length: Math.min(conc, todo.length) }, worker));
    return todo.length;
  };
  const prefetch = (syms, cancel) => loadMany(syms, cancel);
  Object.assign(session, { get, runOn, cache, foreign, prefetch, loadMany });
  return session;
}

// Gives the page a moment to paint / react. A message is not slowed down in a background tab (a timer is: Chrome lets it run about once a minute),
// so a long analysis keeps its speed while you use another tab or app.
export const yieldNow = (() => {
  if (typeof MessageChannel === 'undefined' || typeof window === 'undefined') return () => new Promise((r) => setTimeout(r, 0));
  const ch = new MessageChannel(), q = [];
  ch.port1.onmessage = () => { const f = q.shift(); if (f) f(); };
  return () => new Promise((r) => { q.push(r); ch.port2.postMessage(0); });
})();
const tick = yieldNow;
async function eachSymbol(symbols, onProgress, cancel, fn) {
  for (let i = 0; i < symbols.length; i++) {
    if (cancel && cancel.stop) break;
    if (onProgress && i % 3 === 0) { onProgress(i, symbols.length, symbols[i]); await tick(); }
    await fn(symbols[i], i);
  }
  if (onProgress) onProgress(symbols.length, symbols.length, '');
}
const flag = (arr, k) => !!(arr && arr[k] && arr[k] === arr[k]);
const excluded = (res, z) => { const e = res.vars && res.vars.exclude; return e !== undefined && (typeof e === 'object' ? flag(e, z) : !!e); };

// ------------------------------------------------------------------ Scan
export async function scan({ code, symbols, session, range, from, to, lastBars = 1, params, onProgress, cancel }) {
  const rows = [], errors = [];
  session.report = onProgress;
  if (session.prefetch && /\bForeign\s*\(/i.test(code)) await session.prefetch(symbols, cancel);
  await eachSymbol(symbols, onProgress, cancel, async (sym, i) => {
    const b = await session.get(sym); if (!b) return;
    const [a, z] = rangeOf(b, range, from, to); if (z < a) return;
    const res = await session.runOn(sym, b, code, { action: 3, stockNum: i, rangeFrom: a, rangeTo: z, params });
    if (res.errors.length) { errors.push(`${sym}: ${res.errors[0]}`); return; }
    if (!res.usesSignals || excluded(res, z)) return;
    const pr = { buy: 'buyprice', sell: 'sellprice', short: 'shortprice', cover: 'coverprice' };
    const names = { buy: 'Buy', sell: 'Sell', short: 'Short', cover: 'Cover' };
    for (let k = z; k > z - lastBars && k >= a; k--) {
      const hit = ['buy', 'sell', 'short', 'cover'].filter((nm) => flag(res[nm], k));
      if (hit.length) {
        const pa = res.vars[pr[hit[0]]]; const price = pa !== undefined ? (typeof pa === 'object' ? pa[k] : pa) : b.c[k];
        rows.push({ symbol: sym, date: b.t[k], signal: hit.map((x) => names[x]).join('+'), close: b.c[k], price: Number.isFinite(price) ? price : b.c[k] });
      }
    }
  });
  return { rows, errors };
}

/** Every Buy / Sell / Short / Cover of the formula on one symbol (all bars): [{ symbol, date, kind, price }]. Used to draw the arrows of a scan result. */
export async function signalEvents({ code, symbol, session, params }) {
  const b = await session.get(symbol); if (!b || !b.t.length) return [];
  const z = b.t.length - 1;
  const res = await session.runOn(symbol, b, code, { action: 3, stockNum: 0, rangeFrom: 0, rangeTo: z, params });
  if (res.errors.length || !res.usesSignals) return [];
  const pr = { buy: 'buyprice', sell: 'sellprice', short: 'shortprice', cover: 'coverprice' }, out = [];
  for (let k = 0; k <= z; k++) for (const kind of ['buy', 'sell', 'short', 'cover']) {
    if (!flag(res[kind], k)) continue;
    const pa = res.vars[pr[kind]], price = pa !== undefined ? (typeof pa === 'object' ? pa[k] : pa) : b.c[k];
    out.push({ symbol, date: b.t[k], kind, price: Number.isFinite(price) ? price : b.c[k] });
  }
  return out;
}

// ------------------------------------------------------------------ Exploration
const decimals = (f) => Math.max(0, Math.min(8, Math.round((f - Math.trunc(f)) * 10)));
function cellOf(col, k) {
  if (col.kind === 'text') return { v: col.data, text: col.data };
  if (col.kind === 'rank') return { v: NaN, text: '' };
  const v = col.data[k];
  if (col.texts) return { v: col.kind === 'multi' ? col.texts[k] : v, text: col.texts[k] };
  return { v, text: Number.isFinite(v) ? v.toFixed(decimals(col.format)) : '-' };
}
const colorAt = (c, k) => { const x = c === undefined ? undefined : (typeof c === 'object' ? c[k] : c); return x === undefined ? null : colorToHex(x); };

/**
 * Rows of the exploration, ready to show: table = { head:[names], cols:[{name,kind}], rows:[[{v,text,fg,bg}]], summary:[[...]] }
 * Also keeps the older fields: rows[].values, columns (names), xy.
 */
export async function explore(args) { return exploreFinish(await exploreCollect(args)); }

/** The first half of explore(): the raw rows of the symbols given (no sorting / ranking / summary yet). A GitHub machine runs this on its share
 *  of the symbols; exploreFinish() then joins the shares. */
export async function exploreCollect({ code, symbols, session, range, from, to, params, maxRows = 1000000, onProgress, cancel }) {
  const rows = [], errors = [], xy = {}, colNames = []; let meta = null, noDefault = false, sortCols = [], summary = null;
  session.report = onProgress;
  if (session.prefetch && /\bForeign\s*\(/i.test(code)) await session.prefetch(symbols, cancel);
  await eachSymbol(symbols, onProgress, cancel, async (sym, i) => {
    const b = await session.get(sym); if (!b) return;
    const [a, z] = rangeOf(b, range, from, to); if (z < a) return;
    const res = await session.runOn(sym, b, code, { action: 4, stockNum: i, rangeFrom: a, rangeTo: z, params });
    if (res.errors.length) { errors.push(`${sym}: ${res.errors[0]}`); return; }
    for (const [name, c] of Object.entries(res.xy || {})) {
      const t = (xy[name] = xy[name] || { points: [], xLabel: c.xLabel, yLabel: c.yLabel });
      t.xLabel = c.xLabel; t.yLabel = c.yLabel; t.points.push(...c.points.map((p) => ({ ...p, label: p.label || sym })));
    }
    if (!res.filter || excluded(res, z)) return;
    noDefault = !!res.options.nodefaultcolumns; sortCols = res.sortColumns || sortCols; summary = res.summary || summary;
    if (!meta) meta = res.columns.map((c) => ({ name: c.name, kind: c.kind || (c.text ? 'text' : 'num'), format: c.format, sort: c.sort }));
    for (const c of res.columns) if (!colNames.includes(c.name)) colNames.push(c.name);
    for (let k = a; k <= z && rows.length < maxRows; k++) {
      if (!flag(res.filter, k)) continue;
      const row = { symbol: sym, date: b.t[k], values: {}, cells: [] };
      for (const c of res.columns) { const cell = cellOf(c, k); cell.fg = colorAt(c.fg, k); cell.bg = colorAt(c.bg, k); row.cells.push(cell); row.values[c.name] = c.text ? c.data : cell.v; }
      rows.push(row);
    }
  });
  return { rows, errors, xy, colNames, meta, noDefault, sortCols, summary };
}

/** The second half of explore(): sort, rank and summarise the collected rows into the result the Analysis window shows. */
export function exploreFinish({ rows, errors, xy, colNames, meta, noDefault, sortCols, summary }) {
  const table = buildTable(rows, meta || [], { noDefault, sortCols, summary });
  return { rows: table.rowsSorted, columns: colNames, xy, errors, table };
}

/** Sort, rank and summarise exploration rows. Column numbers of SetSortColumns count Ticker (1) and Date (2) unless NoDefaultColumns. */
export function buildTable(rows, meta, { noDefault = false, sortCols = [], summary = null } = {}) {
  const lead = noDefault ? 0 : 2;
  const cmp = (cols) => (x, y) => {
    for (const sc of cols) {
      const ci = Math.abs(sc) - 1, asc = sc > 0; let a, b;
      if (ci < lead) { a = ci === 0 ? x.symbol : x.date; b = ci === 0 ? y.symbol : y.date; } else { a = x.cells[ci - lead] && x.cells[ci - lead].v; b = y.cells[ci - lead] && y.cells[ci - lead].v; }
      if (a === b || (Number.isNaN(a) && Number.isNaN(b))) continue;
      const na = typeof a === 'number' && !Number.isNaN(a), nb = typeof b === 'number' && !Number.isNaN(b);
      let r; if (na && nb) r = a - b; else if (na) r = -1; else if (nb) r = 1; else r = String(a).localeCompare(String(b));
      if (r) return asc ? r : -r;
    }
    return 0;
  };
  const sorted = sortCols.length ? [...rows].sort(cmp(sortCols)) : [...rows];
  meta.forEach((m, ci) => {
    if (m.kind !== 'rank') return;
    const order = m.sort && m.sort.length ? [...rows].sort(cmp(m.sort)) : rows, pos = new Map(order.map((r, k) => [r, k + 1]));
    rows.forEach((r) => { const v = pos.get(r); r.cells[ci] = { v, text: v.toFixed(decimals(m.format || 1)) }; r.values[m.name] = v; });
  });
  const head = [...(noDefault ? [] : ['Ticker', 'Date']), ...meta.map((m) => m.name)];
  const body = sorted.map((r) => [...(noDefault ? [] : [{ v: r.symbol, text: r.symbol }, { v: r.date, text: r.date }]), ...r.cells]);
  const out = { head, cols: head.map((h, k) => ({ name: h, kind: k < lead ? 'text' : (meta[k - lead] || {}).kind })), rows: body, rowsSorted: sorted, summary: [] };
  if (summary && summary.mask) {
    const fmt = summary.format || 1.2, d = decimals(fmt);
    const kinds = [[1, 'Total', (v) => v.reduce((s, x) => s + x, 0)], [2, 'Min', (v) => Math.min(...v)], [4, 'Max', (v) => Math.max(...v)], [8, 'Average', (v) => v.reduce((s, x) => s + x, 0) / v.length], [16, 'Count', (v) => v.length]];
    for (const [bit, label, fn] of kinds) if (summary.mask & bit) {
      out.summary.push(head.map((h, k) => {
        if (k === 0) return label; if (k < lead) return '';
        const m = meta[k - lead]; if (!m || m.kind !== 'num') return '';
        const vals = body.map((r) => r[k].v).filter(Number.isFinite); return vals.length ? (bit === 16 ? String(vals.length) : fn(vals).toFixed(d)) : '';
      }));
    }
  }
  return out;
}

// ------------------------------------------------------------------ Backtest
function varScalar(res, k) { const v = res.vars[k]; return typeof v === 'number' && Number.isFinite(v) ? v : undefined; }
function buildUniverseEntry(sym, b, res, opt, a, z) {
  const bars = sliceBars(b, a, z);
  const v = (k) => (res.vars[k] !== undefined ? res.vars[k] : undefined);
  const sl = (x) => (x === undefined ? undefined : sliceArr(x, a, z));
  const cl = (arr) => (arr ? sliceArr(arr, a, z) : null);
  const stops = (res.stops || []).map((s) => ({ ...s, amountArr: s.amountArr ? sliceArr(s.amountArr, a, z) : null }));
  const sig = { buy: cl(res.buy), sell: cl(res.sell), short: cl(res.short), cover: cl(res.cover),
    buyPrice: sl(v('buyprice')), sellPrice: sl(v('sellprice')), shortPrice: sl(v('shortprice')), coverPrice: sl(v('coverprice')), stops };
  const psa = res.options && res.options.positionsizearr;   // SetPositionSize( array, type ): per-bar size of the formula
  sig.sizeType = psa ? psa.type : (res.options && res.options.positionsizeset ? res.options.positionsizeset.type : 0);
  sig.scaleOutPartial = sig.sizeType === 3 || sig.sizeType === 4;   // a sigScaleOut sells part of the position only when the size is in shares or % of position
  const tickSym = varScalar(res, 'ticksize'), o2 = tickSym !== undefined ? { ...opt, tickSize: tickSym } : opt;
  const u = { symbol: sym, bars, score: sl(v('positionscore')), size: psa ? sl(psa.arr) : sl(v('positionsize')), sizeType: psa ? psa.type : 0, buyPrice: sig.buyPrice, sellPrice: sig.sellPrice,
    pointValue: varScalar(res, 'pointvalue') || 1, marginDeposit: varScalar(res, 'margindeposit') || 0, roundLot: varScalar(res, 'roundlotsize') };
  u.trades = opt.mode !== 1 ? rawTrades(bars, sig, o2) : [];
  return u;
}

/** Runs the formula on every symbol (full history). Result entries are reused by optimization and walk-forward. */
export async function runAll({ code, symbols, session, params, optValues, action = 5, onProgress, cancel, errors = [] }) {
  const runs = [];
  session.report = onProgress;
  const cross = /\bForeign\s*\(/i.test(code);
  if (session.prefetch && cross) await session.prefetch(symbols, cancel);
  // a formula that reads other symbols prepares them all while the FIRST symbol runs: say so, the page does not repaint during that step
  const prog = onProgress && cross && symbols.length > 1 ? (i, n, m) => onProgress(i, n, i === 0 && m ? `${m} - preparing all symbols, this can take a minute or two (the page may not respond)` : m) : onProgress;
  const tFirst = Date.now();
  await eachSymbol(symbols, prog, cancel, async (sym, i) => {
    const b = await session.get(sym); if (!b) return;
    const res = await session.runOn(sym, b, code, { action, stockNum: i, rangeFrom: 0, rangeTo: b.t.length - 1, params, optValues });
    if (i === 0 && cross && typeof console !== 'undefined') console.info(`[analysis] first symbol (all symbols prepared) took ${((Date.now() - tFirst) / 1000).toFixed(1)} s`);
    if (res.errors.length) { errors.push(`${sym}: ${res.errors[0]}`); return; }
    if (excluded(res, b.t.length - 1)) return;
    runs.push({ sym, b, res });
  });
  return runs;
}

/** Portfolio / individual / rotational simulation on already computed runs, for a range. */
export function simulate(runs, { range, from, to, overrides = {}, settings = null, mode = 'portfolio' } = {}) {
  if (!runs.length) return null;
  const base = settingsToOptions(settings || defaultSettings());
  const opt = optionsFromResult(runs[0].res, overrides, base);
  const universe = [];
  for (const r of runs) { const [a, z] = rangeOf(r.b, range, from, to); if (z < a) continue; universe.push(buildUniverseEntry(r.sym, r.b, r.res, opt, a, z)); }
  if (!universe.length) return null;
  const out = opt.mode === 1 ? rotational(universe, opt) : mode === 'individual' ? individual(universe, opt) : portfolio(universe, opt);
  return { ...out, options: opt, universe: universe.length };
}

export async function backtest({ code, symbols, session, range, from, to, params, optValues, overrides = {}, settings = null, mode = 'portfolio', onProgress, cancel, prepared = null }) {
  const errors = [], t0 = Date.now();
  const runs = prepared || await runAll({ code, symbols, session, params, optValues, onProgress, cancel, errors });
  if (!runs.length) return { trades: [], equityCurve: [], stats: null, errors: errors.length ? errors : ['No symbol produced data'], runs };
  const sim = simulate(runs, { range, from, to, overrides, settings, mode });
  if (!sim) return { trades: [], equityCurve: [], stats: null, errors: errors.length ? errors : ['No data in the chosen range'], runs };
  return { ...sim, errors, runs, optParams: runs[0].res.optParams, info: { symbols: runs.length, requested: symbols.length, seconds: (Date.now() - t0) / 1000, bars: runs.reduce((s, r) => s + r.b.t.length, 0) } };
}

// ------------------------------------------------------------------ Optimization
export function paramGrid(optParams) {
  const lists = optParams.map((p) => { const v = []; for (let x = p.min; x <= p.max + 1e-9; x += p.step) v.push(Math.round(x * 1e8) / 1e8); return v.length ? v : [p.def]; });
  let combos = [{}];
  optParams.forEach((p, k) => { const next = []; for (const c of combos) for (const v of lists[k]) next.push({ ...c, [p.name]: v }); combos = next; });
  return combos;
}
/** The grid of Optimize() values without building it: total number of combinations and the values of combination i (the last parameter changes fastest). */
export function gridInfo(optParams) {
  const lists = optParams.map((p) => { const v = []; if (p.step > 0) for (let x = p.min; x <= p.max + 1e-9; x += p.step) v.push(Math.round(x * 1e8) / 1e8); return v.length ? v : [p.def]; });
  const total = lists.reduce((t, l) => t * l.length, 1);
  return { lists, total, at(i) { const vals = new Array(lists.length); for (let k = lists.length - 1; k >= 0; k--) { const L = lists[k]; vals[k] = L[i % L.length]; i = Math.floor(i / L.length); } const o = {}; optParams.forEach((p, k) => { o[p.name] = vals[k]; }); return o; } };
}
/** The few numbers of a result that the optimization table, the map and the targets need (a million combinations stay small). */
export const ROW_STATS = ['netProfit', 'netProfitPct', 'cagr', 'maxDrawdownPct', 'trades', 'profitFactor', 'exposure', 'riskAdjReturn', 'carMdd', 'winPct', 'sharpe', 'ulcer', 'expectancy', 'maxDrawdown', 'recoveryFactor', 'avgProfitPct', 'endingCapital'];
export const pickStats = (st, metric) => { const o = {}; for (const k of [...ROW_STATS, metric]) if (k && st[k] !== undefined) o[k] = st[k]; return o; };

/** Loads the data of all symbols first (a few at a time), so the first combination is not mistaken for "stuck". */
export async function preloadSession({ symbols, session, onProgress, cancel, concurrency = 3 }) {
  let next = 0, done = 0; const n = symbols.length;
  const lane = async () => {
    while (next < n && !(cancel && cancel.stop)) {
      const sym = symbols[next++]; await session.get(sym); done++;
      if (onProgress) onProgress(done, n, sym, 'load');
      if (done % 4 === 0) await yieldNow();
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, n)) }, lane));
}
const gridSizes = (optParams) => optParams.map((p) => Math.max(1, Math.floor((p.max - p.min) / p.step + 1e-9) + 1));
const valueAt = (p, i) => Math.round((p.min + i * p.step) * 1e8) / 1e8;

/** Particle-swarm search over the grid of Optimize() values. evalFn(values) -> Promise<number|null> (bigger is better). */
export async function smartSearch(optParams, evalFn, { maxEval = 500, runs = 3, seed = 7, cancel, onProgress } = {}) {
  let a = seed >>> 0; const rnd = () => { a += 0x6D2B79F5; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const sizes = gridSizes(optParams), D = sizes.length, seen = new Map(); let evals = 0;
  const key = (idx) => idx.join(',');
  const score = async (idx) => {
    const k = key(idx); if (seen.has(k)) return seen.get(k).score;
    const values = {}; optParams.forEach((p, d) => { values[p.name] = valueAt(p, idx[d]); });
    const s = await evalFn(values); evals++; if (onProgress) onProgress(evals, maxEval * runs, JSON.stringify(values));
    seen.set(k, { idx: [...idx], values, score: s === null || !Number.isFinite(s) ? -Infinity : s }); return seen.get(k).score;
  };
  const total = sizes.reduce((x, y) => x * y, 1);
  for (let run = 0; run < runs && seen.size < total; run++) {
    const S = Math.min(total, Math.max(6, 6 + 2 * D)), P = [];
    for (let i = 0; i < S; i++) P.push({ x: sizes.map((n) => rnd() * (n - 1)), v: sizes.map((n) => (rnd() - 0.5) * (n - 1) * 0.3), best: null, bs: -Infinity });
    let gBest = null, gs = -Infinity, used = 0;
    while (used < maxEval && seen.size < total) {
      for (const p of P) {
        if (cancel && cancel.stop) return [...seen.values()];
        const idx = p.x.map((x, d) => Math.max(0, Math.min(sizes[d] - 1, Math.round(x)))), before = seen.size, s = await score(idx);
        if (seen.size > before) used++;
        if (s > p.bs) { p.bs = s; p.best = [...p.x]; } if (s > gs) { gs = s; gBest = [...p.x]; }
        if (used >= maxEval) break;
      }
      for (const p of P) for (let d = 0; d < D; d++) {
        p.v[d] = 0.72 * p.v[d] + 1.49 * rnd() * ((p.best ? p.best[d] : p.x[d]) - p.x[d]) + 1.49 * rnd() * ((gBest ? gBest[d] : p.x[d]) - p.x[d]);
        p.x[d] = Math.max(0, Math.min(sizes[d] - 1, p.x[d] + p.v[d]));
        if (rnd() < 0.05) p.x[d] = rnd() * (sizes[d] - 1);                      // a little random restart keeps the swarm from stalling
      }
    }
  }
  return [...seen.values()];
}

/**
 * Optimization. engine: 'exhaustive' (every combination, up to maxCombos) or 'smart' (particle swarm, maxEval tests per run).
 * A formula can choose with OptimizerSetEngine("spso"|"trib"|"cmae") and OptimizerSetOption("MaxEval"|"Runs", n).
 */
export async function optimize({ code, symbols, session, range, from, to, params, overrides, settings = null, metric = 'carMdd', engine = 'exhaustive', maxEval = 500, runs: nRuns = 3, maxCombos = Infinity, keep = 100000, resume = null, onCheckpoint = null, checkpointEvery = 45000, shard = null, seed = 7, onProgress, cancel }) {
  const sh = shard || { index: 0, count: 1 };   // shard i of n: combinations i, i+n, i+2n ... (used to share one optimization between several machines)
  const probeRuns = await runAll({ code, symbols: symbols.slice(0, 1), session, params });
  const optParams = probeRuns[0] ? probeRuns[0].res.optParams : [];
  if (!optParams.length) return { rows: [], optParams, errors: ['This formula has no Optimize() calls. Use Optimize("name", default, min, max, step) in place of a fixed number.'] };
  const fo = probeRuns[0].res.options;
  if (fo.optimizerengine) engine = ['spso', 'trib', 'cmae'].includes(fo.optimizerengine) ? 'smart' : 'exhaustive';
  if (Number.isFinite(fo.optimizer_maxeval) && fo.optimizer_maxeval > 0) maxEval = fo.optimizer_maxeval;
  if (Number.isFinite(fo.optimizer_runs) && fo.optimizer_runs > 0) nRuns = fo.optimizer_runs;
  const dir = (METRICS[metric] || METRICS.carMdd)[1], rows = resume && Array.isArray(resume.rows) ? resume.rows.slice() : [];
  const trim = (force = false) => { if (keep > 0 && rows.length > (force ? keep : keep * 1.5)) { rows.sort((x, y) => dir * (y.stats[metric] - x.stats[metric])); rows.length = keep; } };
  const grid = gridInfo(optParams);
  if (engine !== 'smart' && grid.total > maxCombos) return { rows: [], optParams, errors: [`${grid.total} combinations is more than the limit of ${maxCombos}. Narrow the min/max, enlarge the step, or use the smart search (OptimizerSetEngine("spso")).`] };
  await preloadSession({ symbols, session, onProgress, cancel });
  let sub = null;
  const evalCombo = async (vals) => {
    const r = await backtest({ code, symbols, session, range, from, to, params, optValues: vals, overrides, settings, onProgress: sub });
    if (!r.stats) return null;
    rows.push({ values: vals, stats: pickStats(r.stats, metric) }); return dir * r.stats[metric];
  };
  const shardTotal = Math.max(0, Math.ceil((grid.total - sh.index) / sh.count));
  let next = 0, total = shardTotal;
  if (engine === 'smart') {
    total = maxEval * nRuns;
    await smartSearch(optParams, async (vals) => { sub = null; const v = await evalCombo(vals); trim(); return v; }, { maxEval, runs: nRuns, cancel, onProgress, seed: seed + sh.index * 101 });
    next = total;
  } else {
    let lastCp = Date.now(); next = resume && resume.next > 0 ? Math.min(resume.next, shardTotal) : 0;
    for (; next < shardTotal; next++) {
      if (cancel && cancel.stop) break;
      const vals = grid.at(sh.index + next * sh.count), label = JSON.stringify(vals), at = next;
      if (onProgress) onProgress(at, shardTotal, label, 'run');
      sub = onProgress ? (si, sn) => onProgress(at + (sn ? si / sn : 0), shardTotal, label, 'run') : null;
      await evalCombo(vals); trim();
      await tick();
      if (onCheckpoint && Date.now() - lastCp > checkpointEvery) { lastCp = Date.now(); await onCheckpoint({ next: next + 1, rows }); }
    }
    if (onProgress && !(cancel && cancel.stop)) onProgress(shardTotal, shardTotal, '', 'run');
  }
  trim(true); rows.sort((x, y) => dir * (y.stats[metric] - x.stats[metric]));
  const completed = !(cancel && cancel.stop);
  return { rows, optParams, errors: rows.length ? [] : ['No combination produced trades'], engine, tested: rows.length, combinations: total, gridTotal: grid.total, next, completed, metric };
}

// ------------------------------------------------------------------ Walk-Forward
const addSpan = (d, n, unit) => { const t = new Date(d + 'T00:00:00Z'); if (unit === 'years') t.setUTCFullYear(t.getUTCFullYear() + n); else if (unit === 'months') t.setUTCMonth(t.getUTCMonth() + n); else t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const prevDay = (d) => addSpan(d, -1, 'days');

/** The in-sample / out-of-sample periods of a walk-forward test (AmiBroker "easy mode": OOS follows IS, step = OOS length). */
export function walkSegments({ start, last, isLength, isUnit, oosLength, oosUnit, anchored, stepLength, stepUnit }) {
  const sLen = stepLength > 0 ? stepLength : oosLength, sUnit = stepLength > 0 ? stepUnit || oosUnit : oosUnit;   // Advanced mode: its own step; Easy mode: the step is the out-of-sample length
  const segs = []; let isStart = start, isEnd = prevDay(addSpan(start, isLength, isUnit));
  for (let guard = 0; guard < 500; guard++) {
    const oosStart = addSpan(isEnd, 1, 'days'); if (oosStart > last) break;
    let oosEnd = prevDay(addSpan(oosStart, oosLength, oosUnit)); if (oosEnd > last) oosEnd = last;
    segs.push({ isFrom: isStart, isTo: isEnd, oosFrom: oosStart, oosTo: oosEnd });
    if (oosEnd >= last) break;
    isEnd = prevDay(addSpan(addSpan(isEnd, 1, 'days'), sLen, sUnit)); if (!anchored) isStart = addSpan(isStart, sLen, sUnit);
  }
  return segs;
}

/**
 * Walk-forward: optimise on each in-sample period, then test the best values on the following out-of-sample period.
 * Every OOS period starts with the equity the previous one ended with. Returns the steps and the combined OOS result.
 */
export async function walkForward({ code, symbols, session, params, overrides = {}, settings = null, wf, metric = 'carMdd', engine = 'exhaustive', maxEval = 300, maxCombos = Infinity, resume = null, onCheckpoint = null, checkpointEvery = 45000, shard = null, searchOnly = false, bestIn = null, onProgress, cancel }) {
  const sh = shard || { index: 0, count: 1 };   // see optimize(): the combinations (or, for the smart search, the periods) of this shard
  const errors = [];
  let minD = '9999', maxD = '0000';
  for (const s of symbols) { const b = await session.get(s); if (b) { if (b.t[0] < minD) minD = b.t[0]; if (b.t[b.t.length - 1] > maxD) maxD = b.t[b.t.length - 1]; } }
  if (minD === '9999') return { steps: [], errors: ['No data'] };
  const segs = walkSegments({ start: wf.start || minD, last: wf.last || maxD, isLength: wf.isLength, isUnit: wf.isUnit, oosLength: wf.oosLength, oosUnit: wf.oosUnit, anchored: wf.anchored, stepLength: wf.mode === 'advanced' ? wf.stepLength : 0, stepUnit: wf.stepUnit });
  if (!segs.length) return { steps: [], errors: ['The in-sample period is longer than the data. Shorten it or check the dates.'] };
  const probe = await runAll({ code, symbols: symbols.slice(0, 1), session, params });
  const optParams = probe[0] ? probe[0].res.optParams : [];
  if (!optParams.length) return { steps: [], errors: ['This formula has no Optimize() calls, so there is nothing to walk forward.'] };
  const dir = (METRICS[metric] || METRICS.carMdd)[1];
  const grid = engine === 'smart' ? null : gridInfo(optParams);
  if (grid && grid.total > maxCombos) return { steps: [], errors: [`${grid.total} combinations x ${segs.length} periods is too many. Narrow the ranges (limit ${maxCombos} combinations) or use the smart search.`] };
  await preloadSession({ symbols, session, onProgress, cancel });
  const rng = (s) => ({ range: { mode: 'dates', from: s.isFrom, to: s.isTo } });
  const shardTotal = grid ? Math.max(0, Math.ceil((grid.total - sh.index) / sh.count)) : 0;
  const best = bestIn ? bestIn.map((b) => ({ ...b, score: b.score === null ? -Infinity : b.score })) : resume && Array.isArray(resume.best) && resume.best.length === segs.length ? resume.best.map((b) => ({ ...b, score: b.score === null ? -Infinity : b.score })) : segs.map(() => ({ score: -Infinity, values: null, stats: null }));
  const consider = (k, vals, stats) => { const sc = dir * stats[metric]; if (Number.isFinite(sc) && sc > best[k].score) best[k] = { score: sc, values: vals, stats }; };
  let next = resume && resume.next > 0 ? resume.next : 0, completedSearch = true;
  if (bestIn) { /* the search was done elsewhere (several shards): only the out-of-sample runs are left */ }
  else if (grid) {
    // every combination is run once on the full history; each in-sample period then only slices it
    let lastCp = Date.now();
    next = Math.min(next, shardTotal);
    for (; next < shardTotal; next++) {
      if (cancel && cancel.stop) { completedSearch = false; break; }
      const vals = grid.at(sh.index + next * sh.count), label = JSON.stringify(vals), at = next;
      if (onProgress) onProgress(at, shardTotal, label, 'run');
      const runs = await runAll({ code, symbols, session, params, optValues: vals, errors, onProgress: onProgress ? (si, sn) => onProgress(at + (sn ? si / sn : 0), shardTotal, label, 'run') : null });
      if (runs.length) segs.forEach((sg, k) => { const sim = simulate(runs, { ...rng(sg), overrides, settings }); if (sim && sim.stats) consider(k, vals, sim.stats); });
      await tick();
      if (onCheckpoint && Date.now() - lastCp > checkpointEvery) { lastCp = Date.now(); await onCheckpoint({ next: next + 1, best: best.map((b) => ({ ...b, score: Number.isFinite(b.score) ? b.score : null })) }); }
    }
    if (onProgress && completedSearch) onProgress(shardTotal, shardTotal, '', 'run');
  } else {
    for (let k = 0; k < segs.length; k++) {
      if (cancel && cancel.stop) break;
      if (k % sh.count !== sh.index) continue;
      await smartSearch(optParams, async (vals) => { const b = await backtest({ code, symbols, session, ...rng(segs[k]), params, optValues: vals, overrides, settings }); if (!b.stats) return null; consider(k, vals, b.stats); return dir * b.stats[metric]; },
        { maxEval, runs: 1, cancel, onProgress: (i, n, s) => onProgress && onProgress(k * maxEval + i, segs.length * maxEval, `period ${k + 1}: ${s}`) });
    }
  }
  if (searchOnly) return { searchDone: true, optParams, errors, metric, segments: segs.length, total: shardTotal, gridTotal: grid ? grid.total : 0, next, completed: completedSearch && !(cancel && cancel.stop), best: best.map((b) => ({ ...b, score: Number.isFinite(b.score) ? b.score : null })) };
  // out-of-sample runs, chained
  const steps = [], allTrades = [], curve = []; let equity = (overrides.initialEquity !== undefined ? overrides.initialEquity : (settings ? settings.general.initialEquity : 100000)), firstEq = equity;
  for (let k = 0; k < segs.length; k++) {
    if (cancel && cancel.stop) break;
    const b = best[k]; if (!b.values) { steps.push({ ...segs[k], values: null, error: 'no trades in the in-sample period' }); continue; }
    const oos = await backtest({ code, symbols, session, range: { mode: 'dates', from: segs[k].oosFrom, to: segs[k].oosTo }, params, optValues: b.values, overrides: { ...overrides, initialEquity: equity }, settings });
    if (!oos.stats) { steps.push({ ...segs[k], values: b.values, isStats: b.stats, error: 'no data in the out-of-sample period' }); continue; }
    steps.push({ step: k + 1, ...segs[k], values: b.values, isStats: b.stats, oosStats: oos.stats, startEquity: equity, endEquity: oos.stats.endingCapital });
    allTrades.push(...oos.trades); curve.push(...oos.equityCurve); equity = oos.stats.endingCapital;
  }
  const opt = optionsFromResult(probe[0].res, { ...overrides, initialEquity: firstEq }, settingsToOptions(settings || defaultSettings()));
  const stats = curve.length ? computeStats(allTrades, curve, opt) : null;
  return { steps, optParams, trades: allTrades, equityCurve: curve, stats, errors, metric, segments: segs.length, completed: completedSearch && !(cancel && cancel.stop), next,
    resumeState: grid && !completedSearch ? { next, best: best.map((b) => ({ ...b, score: Number.isFinite(b.score) ? b.score : null })) } : null };
}

// ------------------------------------------------------------------ market breadth (advancing / declining issues per day)
export async function buildBreadth({ symbols, session, onProgress, cancel }) {
  const days = new Map();
  await eachSymbol(symbols, onProgress, cancel, async (sym) => {
    const b = await session.get(sym); if (!b) return;
    for (let i = 1; i < b.t.length; i++) {
      const d = b.t[i]; let r = days.get(d); if (!r) { r = { adv: 0, dec: 0, unch: 0, advV: 0, decV: 0 }; days.set(d, r); }
      const diff = b.c[i] - b.c[i - 1], v = Number.isFinite(b.v[i]) ? b.v[i] : 0;
      if (diff > 0) { r.adv++; r.advV += v; } else if (diff < 0) { r.dec++; r.decV += v; } else r.unch++;
    }
  });
  const dates = [...days.keys()].sort();
  return { dates, adv: dates.map((d) => days.get(d).adv), dec: dates.map((d) => days.get(d).dec), unch: dates.map((d) => days.get(d).unch),
    advV: dates.map((d) => days.get(d).advV), decV: dates.map((d) => days.get(d).decV) };
}

export const toCSV = (cols, rows) => {
  const q = (x) => { const s = x === undefined || x === null ? '' : String(x); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return [cols.map(q).join(','), ...rows.map((r) => r.map(q).join(','))].join('\n');
};
