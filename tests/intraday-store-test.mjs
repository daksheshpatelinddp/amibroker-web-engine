// The browser keeps downloaded intraday bars: no new download while no new bar can exist, every download is merged into the store, offline fallback.
import { fetchFrame, setIntradayStore, mergeBars, lastSessionEnd, inSession, clearIntradayCache } from '../js/intraday.js';
let pass = 0, fail = 0; const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };
const ist = (d, hm) => Date.parse(`${d}T${hm}:00+05:30`);
const mem = new Map(); setIntradayStore({ get: async (k) => mem.get(k) || null, put: async (k, v) => { mem.set(k, v); }, clear: async () => mem.clear() });
const barsOf = (day, n, base = 100) => Array.from({ length: n }, (_, i) => ({ t: ist(day, '09:15') / 1000 + i * 300, o: base + i, h: base + i + 1, l: base + i - 1, c: base + i, v: 10 }));
let calls = 0, data = barsOf('2026-12-07', 3), down = false;
const fx = async () => { calls++; if (down) throw new Error('offline'); return { ok: true, json: async () => ({ bars: data }) }; };
const cfg = { url: 'http://x' };
// 2026-12-07 is a Monday. After the close the day is final: a second call hours later does not download again
let r = await fetchFrame('AAA', 5, cfg, { fetchImpl: fx, now: ist('2026-12-07', '16:30') });
ok(r.length === 3 && calls === 1, 'first call downloads');
clearIntradayCache();
r = await fetchFrame('AAA', 5, cfg, { fetchImpl: fx, now: ist('2026-12-07', '19:00') }); ok(calls === 1, 'after the close: from the store, no download');
clearIntradayCache();
r = await fetchFrame('AAA', 5, cfg, { fetchImpl: fx, now: ist('2026-12-08', '08:00') }); ok(calls === 1, 'next morning before the open: still the store');
// the new session: downloads, merged with the old day (history grows)
clearIntradayCache(); data = barsOf('2026-12-08', 2, 200);
r = await fetchFrame('AAA', 5, cfg, { fetchImpl: fx, now: ist('2026-12-08', '10:30') });
ok(calls === 2 && r.length === 5 && r[0].date.startsWith('2026-12-07') && r[4].date.startsWith('2026-12-08'), 'download during the session merges with the stored day: ' + r.length);
// during the session: younger than maxAge = store, older = download (same timestamp replaced)
clearIntradayCache(); r = await fetchFrame('AAA', 5, cfg, { fetchImpl: fx, now: ist('2026-12-08', '10:35'), maxAge: 600000 }); ok(calls === 2, 'inside maxAge: store');
clearIntradayCache(); data = barsOf('2026-12-08', 3, 300);
r = await fetchFrame('AAA', 5, cfg, { fetchImpl: fx, now: ist('2026-12-08', '10:50'), maxAge: 600000 }); ok(calls === 3 && r.length === 6 && r[3].close === 300, 'older than maxAge: new download replaces the same bars');
// force always downloads; offline falls back to the store
clearIntradayCache(); await fetchFrame('AAA', 5, cfg, { fetchImpl: fx, now: ist('2026-12-08', '16:30'), force: true }); ok(calls === 4, 'force downloads');
clearIntradayCache(); down = true;
r = await fetchFrame('AAA', 5, cfg, { fetchImpl: fx, now: ist('2026-12-09', '11:00') }); ok(r.length === 6, 'server unreachable: stored bars');
clearIntradayCache(); let threw = false; try { await fetchFrame('NEW', 5, cfg, { fetchImpl: fx, now: ist('2026-12-09', '11:00') }); } catch (e) { threw = /Cannot reach/.test(e.message); } ok(threw, 'nothing stored + server down: error');
// helpers
ok(inSession(ist('2026-12-07', '10:00')) && !inSession(ist('2026-12-07', '16:00')) && !inSession(ist('2026-12-06', '11:00')), 'inSession');
ok(lastSessionEnd(ist('2026-12-07', '10:00')) === ist('2026-12-04', '15:50'), 'lastSessionEnd Monday morning = Friday close');
ok(mergeBars(barsOf('2026-12-07', 5), barsOf('2026-12-07', 2, 500), 4).length === 4, 'keep cap');
console.log(`${pass} passed, ${fail} failed`);
