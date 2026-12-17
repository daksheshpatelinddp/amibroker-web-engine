// AFL (AmiBroker Formula Language) interpreter.
//   tokenize -> parse -> run. No DOM. Arrays are Float64Array (NaN = Null), scalars are numbers.
//   aflEngine.run(code, bars, { symbol, params }) returns plots, shapes, Buy/Sell/Filter/columns, errors...
import * as L from './afl-lib.js';
import { checkCall } from './afl-signatures.js';
import { addTimeFrame, IN as TF_IN, MODES as TF_MODES } from './afl-timeframe.js';
import { isArr, newArr, toArr } from './afl-lib.js';
import { addExtras } from './afl-extra.js';

export class AFLError extends Error {
  constructor(msg, line) { super(line ? `Line ${line}: ${msg}` : msg); this.line = line || 0; this.plain = msg; }
}

// ======================================================================= lexer
const TWO = ['++', '--', '+=', '-=', '*=', '/=', '%=', '|=', '&=', '==', '!=', '<=', '>=', '&&', '||'];
const ONE = '+-*/%^<>=!&|?:,;(){}[]';

export function tokenize(src) {
  const toks = []; let i = 0, line = 1; const n = src.length;
  const num = /(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/y;
  const idr = /[A-Za-z_][A-Za-z0-9_]*/y;
  while (i < n) {
    const ch = src[i];
    if (ch === '\n') { line++; i++; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === ' ' || ch === '﻿') { i++; continue; }
    if (ch === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { if (src[i] === '\n') line++; i++; }
      i += 2; continue;
    }
    if (ch === '#') { while (i < n && src[i] !== '\n') i++; continue; } // #include / #pragma are ignored
    if ((ch >= '0' && ch <= '9') || (ch === '.' && src[i + 1] >= '0' && src[i + 1] <= '9')) {
      num.lastIndex = i; const m = num.exec(src);
      toks.push({ t: 'num', v: parseFloat(m[0]), line, pos: i, end: i + m[0].length }); i += m[0].length; continue;
    }
    if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_') {
      idr.lastIndex = i; const m = idr.exec(src);
      toks.push({ t: 'id', v: m[0], line, pos: i, end: i + m[0].length }); i += m[0].length; continue;
    }
    if (ch === '"' || ch === "'") {
      let s = '', j = i + 1, closed = false;
      while (j < n) {
        const c = src[j];
        if (c === '\\' && j + 1 < n) { const e = src[j + 1]; s += e === 'n' ? '\n' : e === 't' ? '\t' : e; j += 2; continue; }
        if (c === ch) { closed = true; break; }
        if (c === '\n') line++;
        s += c; j++;
      }
      if (!closed) throw new AFLError('Error 30. Syntax error (unterminated string)', line);
      toks.push({ t: 'str', v: s, line, pos: i, end: j + 1 }); i = j + 1; continue;
    }
    const two = src.substr(i, 2);
    if (TWO.includes(two)) { toks.push({ t: 'op', v: two, line, pos: i, end: i + 2 }); i += 2; continue; }
    if (ONE.includes(ch)) { toks.push({ t: 'op', v: ch, line, pos: i, end: i + 1 }); i++; continue; }
    throw new AFLError(`Error 30. Syntax error (unexpected character '${ch}')`, line);
  }
  toks.push({ t: 'eof', v: '', line });
  return toks;
}

// ======================================================================= parser
const ASSIGN = ['=', '+=', '-=', '*=', '/=', '%=', '|=', '&='];

class Parser {
  constructor(toks) { this.toks = toks; this.p = 0; }
  peek(o = 0) { return this.toks[Math.min(this.p + o, this.toks.length - 1)]; }
  next() { return this.toks[this.p++]; }
  isOp(v, o = 0) { const t = this.peek(o); return t.t === 'op' && t.v === v; }
  isKw(v) { const t = this.peek(); return t.t === 'id' && t.v.toLowerCase() === v; }
  err(msg, tok = this.peek()) { return new AFLError(msg, tok.line); }
  expectOp(v) {
    if (!this.isOp(v)) { const t = this.peek(); throw this.err(`Error 30. Syntax error, expected '${v}' but found ${t.t === 'eof' ? 'end of formula' : `'${t.v}'`}`); }
    return this.next();
  }
  semi() {
    if (this.isOp(';')) { this.next(); return; }
    if (this.isOp('}') || this.peek().t === 'eof') return;
    const t = this.peek(); throw this.err(`Error 32. Syntax error, probably missing semicolon at the end of the previous line (before '${t.v}')`, this.toks[Math.max(0, this.p - 1)]);
  }

  program() { const out = []; while (this.peek().t !== 'eof') out.push(this.statement()); return out; }

  block() {
    this.expectOp('{'); const body = [];
    while (!this.isOp('}')) { if (this.peek().t === 'eof') throw this.err("Error 30. Syntax error, missing '}'"); body.push(this.statement()); }
    this.next(); return { type: 'block', body };
  }

  statement() {
    const t = this.peek();
    if (this.isOp('{')) return this.block();
    if (this.isOp(';')) { this.next(); return { type: 'noop' }; }
    if (t.t === 'id') {
      const kw = t.v.toLowerCase();
      if (kw === 'if') {
        this.next(); this.expectOp('('); const cond = this.expr(); this.expectOp(')');
        const then = this.statement(); let els = null;
        if (this.isKw('else')) { this.next(); els = this.statement(); }
        return { type: 'if', cond, then, els, line: t.line };
      }
      if (kw === 'while') {
        this.next(); this.expectOp('('); const cond = this.expr(); this.expectOp(')');
        return { type: 'while', cond, body: this.statement(), line: t.line };
      }
      if (kw === 'do') {
        this.next(); const body = this.statement();
        if (!this.isKw('while')) throw this.err("Error 30. Syntax error, expected 'while' after do-block");
        this.next(); this.expectOp('('); const cond = this.expr(); this.expectOp(')'); this.semi();
        return { type: 'dowhile', cond, body, line: t.line };
      }
      if (kw === 'for') {
        this.next(); this.expectOp('(');
        const list = (end) => { const xs = []; if (!this.isOp(end)) { xs.push(this.expr()); while (this.isOp(',')) { this.next(); xs.push(this.expr()); } } return xs; };
        const init = list(';'); this.expectOp(';');
        const cond = this.isOp(';') ? null : this.expr(); this.expectOp(';');
        const step = list(')'); this.expectOp(')');
        return { type: 'for', init, cond, step, body: this.statement(), line: t.line };
      }
      if (kw === 'switch') {
        this.next(); this.expectOp('('); const e = this.expr(); this.expectOp(')'); this.expectOp('{');
        const cases = [];
        while (!this.isOp('}')) {
          let test = null;
          if (this.isKw('case')) { this.next(); test = this.or(); }
          else if (this.isKw('default')) this.next();
          else throw this.err("Error 30. Syntax error, expected 'case' or 'default' inside switch");
          this.expectOp(':');
          const body = [];
          while (!this.isOp('}') && !this.isKw('case') && !this.isKw('default')) {
            if (this.peek().t === 'eof') throw this.err("Error 30. Syntax error, missing '}'");
            body.push(this.statement());
          }
          cases.push({ test, body });
        }
        this.next();
        return { type: 'switch', e, cases, line: t.line };
      }
      if (kw === 'break') { this.next(); this.semi(); return { type: 'break' }; }
      if (kw === 'continue') { this.next(); this.semi(); return { type: 'continue' }; }
      if (kw === 'return') {
        this.next(); const e = (this.isOp(';') || this.isOp('}')) ? null : this.expr(); this.semi();
        return { type: 'return', e, line: t.line };
      }
      if (kw === 'function' || kw === 'procedure') {
        this.next(); const nameTok = this.next();
        if (nameTok.t !== 'id') throw this.err('Error 30. Syntax error, function name expected', nameTok);
        this.expectOp('('); const params = [];
        while (!this.isOp(')')) {
          const pt = this.next(); if (pt.t !== 'id') throw this.err('Error 30. Syntax error, parameter name expected', pt);
          params.push(pt.v.toLowerCase()); if (this.isOp(',')) this.next();
        }
        this.next();
        return { type: 'funcdef', name: nameTok.v.toLowerCase(), params, body: this.block(), line: t.line };
      }
      if (kw === 'global' || kw === 'static') { while (!this.isOp(';') && this.peek().t !== 'eof') this.next(); this.semi(); return { type: 'noop' }; }
    }
    const e = this.expr(); this.semi();
    return { type: 'expr', e, line: t.line };
  }

  expr() { return this.assign(); }
  assign() {
    const left = this.ternary();
    const t = this.peek();
    if (t.t === 'op' && ASSIGN.includes(t.v)) {
      if (left.type !== 'id' && left.type !== 'idx') throw this.err('Error 30. Syntax error, left side of assignment must be a variable', t);
      this.next();
      return { type: 'assign', op: t.v, target: left, value: this.assign(), line: t.line };
    }
    return left;
  }
  ternary() {
    const c = this.or();
    if (this.isOp('?')) {
      const t = this.next(); const a = this.assign(); this.expectOp(':'); const b = this.assign();
      return { type: 'tern', c, a, b, line: t.line };
    }
    return c;
  }
  bin(sub, ops, kws = []) {
    let left = sub.call(this);
    for (;;) {
      const t = this.peek();
      const hit = (t.t === 'op' && ops.includes(t.v)) || (t.t === 'id' && kws.includes(t.v.toLowerCase()));
      if (!hit) return left;
      this.next();
      const op = t.t === 'id' ? t.v.toLowerCase() : (t.v === '&&' ? 'and' : t.v === '||' ? 'or' : t.v);
      left = { type: 'bin', op, l: left, r: sub.call(this), line: t.line };
    }
  }
  or() { return this.bin(this.and, ['|', '||'], ['or']); }
  and() { return this.bin(this.eq, ['&', '&&'], ['and']); }
  eq() { return this.bin(this.rel, ['==', '!=']); }
  rel() { return this.bin(this.add, ['<', '>', '<=', '>=']); }
  add() { return this.bin(this.mul, ['+', '-']); }
  mul() { return this.bin(this.unary, ['*', '/', '%']); }
  unary() {
    const t = this.peek();
    if (t.t === 'op' && (t.v === '-' || t.v === '+' || t.v === '!')) { this.next(); return { type: 'un', op: t.v, e: this.unary(), line: t.line }; }
    if (t.t === 'id' && t.v.toLowerCase() === 'not') { this.next(); return { type: 'un', op: '!', e: this.unary(), line: t.line }; }
    return this.pow();
  }
  pow() {
    const base = this.postfix();
    if (this.isOp('^')) { const t = this.next(); return { type: 'bin', op: '^', l: base, r: this.unary(), line: t.line }; }
    return base;
  }
  postfix() {
    let e = this.primary();
    for (;;) {
      const t = this.peek();
      if (t.t === 'op' && t.v === '[') {
        this.next(); const i = this.expr(); this.expectOp(']');
        e = { type: 'idx', base: e, index: i, line: t.line };
      } else if (t.t === 'op' && t.v === '(' && e.type === 'id') {
        this.next(); const args = [];
        while (!this.isOp(')')) {
          if (this.peek().t === 'eof') throw this.err("Error 30. Syntax error, missing ')'");
          args.push(this.assign()); if (this.isOp(',')) this.next(); else if (!this.isOp(')')) throw this.err(this.peek().t === 'eof' ? "Error 30. Syntax error, missing ')'" : `Error 46. Missing comma (found '${this.peek().v}')`);
        }
        this.next(); e = { type: 'call', name: e.name, raw: e.raw, args, line: t.line };
      } else if (t.t === 'op' && (t.v === '++' || t.v === '--') && (e.type === 'id' || e.type === 'idx')) {
        this.next(); e = { type: 'postinc', target: e, d: t.v === '++' ? 1 : -1, line: t.line };
      } else return e;
    }
  }
  primary() {
    const t = this.next();
    if (t.t === 'num') return { type: 'num', v: t.v };
    if (t.t === 'str') return { type: 'str', v: t.v };
    if (t.t === 'id') return { type: 'id', name: t.v.toLowerCase(), raw: t.v, line: t.line };
    if (t.t === 'op' && t.v === '(') { const e = this.expr(); this.expectOp(')'); return e; }
    throw this.err(t.t === 'eof' ? 'Error 30. Syntax error, unexpected end of formula' : `Error 30. Syntax error, unexpected '${t.v}'`, t);
  }
}

export function parse(code) { return new Parser(tokenize(code)).program(); }

// ======================================================================= colors / constants
// AmiBroker palette indexes (0..55) -> hex. Values >= 256 are RGB(r,g,b) = r + g*256 + b*65536.
const PALETTE = {
  0: '#000000', 1: '#993300', 2: '#333300', 3: '#003300', 4: '#003366', 5: '#000080', 6: '#333399', 7: '#333333',
  8: '#800000', 9: '#ff6600', 10: '#808000', 11: '#008000', 12: '#008080', 13: '#0000ff', 14: '#666699', 15: '#808080',
  32: '#ff0000', 33: '#ff9900', 34: '#99cc00', 35: '#339966', 36: '#33cccc', 37: '#3366ff', 38: '#800080', 39: '#969696',
  40: '#ff00ff', 41: '#ffcc00', 42: '#ffff00', 43: '#00ff00', 44: '#00ffff', 45: '#00ccff', 46: '#993366', 47: '#c0c0c0',
  48: '#ff99cc', 49: '#ffcc99', 50: '#ffff99', 51: '#ccffcc', 52: '#ccffff', 53: '#99ccff', 54: '#cc99ff', 55: '#ffffff',
};
const COLOR_NAMES = {
  Black: 0, Brown: 1, DarkOliveGreen: 2, DarkGreen: 3, DarkTeal: 4, DarkBlue: 5, Indigo: 6, DarkGrey: 7, DarkRed: 8, Orange: 9,
  DarkYellow: 10, Green: 11, Teal: 12, Blue: 13, BlueGrey: 14, Grey40: 15, Red: 32, LightOrange: 33, Lime: 34, SeaGreen: 35,
  Aqua: 36, LightBlue: 37, Violet: 38, Grey50: 39, Pink: 40, Gold: 41, Yellow: 42, BrightGreen: 43, Turquoise: 44, SkyblueDup: 45,
  Skyblue: 45, Plum: 46, LightGrey: 47, Rose: 48, Tan: 49, LightYellow: 50, PaleGreen: 51, PaleTurquoise: 52, PaleBlue: 53,
  Lavender: 54, White: 55, Default: -1, Custom1: 0x000000,
};
export function colorToHex(c) {
  if (typeof c !== 'number' || Number.isNaN(c)) return null;
  if (c < 0) return null;                              // colorDefault: the chart picks
  if (c < 256) { return c === 0 ? '#e2e8f0' : (PALETTE[c] || '#94a3b8'); } // black is unreadable on the dark chart, so it is drawn light
  const v = Math.floor(c);
  const h = (x) => x.toString(16).padStart(2, '0');
  return `#${h(v & 255)}${h((v >> 8) & 255)}${h((v >> 16) & 255)}`;
}
export function hexToColor(hex) {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex));
  if (!m) return -1;
  return parseInt(m[1], 16) + parseInt(m[2], 16) * 256 + parseInt(m[3], 16) * 65536;
}

export const STYLE = {
  Line: 1, Histogram: 2, Thick: 4, Dots: 8, NoLine: 16, Dashed: 32, Candle: 64, Bar: 128, NoDraw: 256, Staircase: 512,
  SwingDots: 1024, NoRescale: 2048, NoLabel: 4096, PointAndFigure: 8192, Area: 16384, OwnScale: 32768, LeftAxisScale: 65536,
  NoTitle: 131072, ClipMinMax: 262144, Cloud: 524288, Gradient: 1048576, Default: 1,
};
export const SHAPE = {
  None: 0, UpArrow: 1, DownArrow: 2, HollowUpArrow: 3, HollowDownArrow: 4, SmallUpTriangle: 5, SmallDownTriangle: 6,
  HollowSmallUpTriangle: 7, HollowSmallDownTriangle: 8, UpTriangle: 9, DownTriangle: 10, HollowUpTriangle: 11,
  HollowDownTriangle: 12, Circle: 13, HollowCircle: 14, SmallCircle: 15, Square: 16, HollowSquare: 17, SmallSquare: 18,
  Star: 19, HollowStar: 20, Cross: 21,
};
const DOWN_SHAPES = new Set([2, 4, 6, 8, 10, 12]);

// ======================================================================= helpers
const truthy = (x) => x !== 0 && !Number.isNaN(x);
const f32 = Math.fround;
const NUM = {
  '+': (a, b) => a + b, '-': (a, b) => a - b, '*': (a, b) => a * b,
  '/': (a, b) => { const r = a / b; return Number.isFinite(r) ? r : NaN; },
  '%': (a, b) => a % b, '^': (a, b) => Math.pow(a, b),
  // AmiBroker keeps arrays as 32-bit floats, so two values that differ only in the 8th digit ARE equal there (a 50-bar average of a flat series equals the series).
  // Comparisons therefore look at the 32-bit value of both sides; this also keeps  NC > MA(NC,50)  false when both are the same number.
  // a comparison with a Null (undefined) value is Null in AmiBroker, not False
  '<': (a, b) => (Number.isNaN(a) || Number.isNaN(b) ? NaN : f32(a) < f32(b) ? 1 : 0), '>': (a, b) => (Number.isNaN(a) || Number.isNaN(b) ? NaN : f32(a) > f32(b) ? 1 : 0),
  '<=': (a, b) => (Number.isNaN(a) || Number.isNaN(b) ? NaN : f32(a) <= f32(b) ? 1 : 0), '>=': (a, b) => (Number.isNaN(a) || Number.isNaN(b) ? NaN : f32(a) >= f32(b) ? 1 : 0),
  '==': (a, b) => (f32(a) === f32(b) ? 1 : 0), '!=': (a, b) => (f32(a) !== f32(b) && !(Number.isNaN(a) && Number.isNaN(b)) ? 1 : 0),
  // & and | are bitwise (styleLine | styleThick), AND / OR / && / || are logical
  '&': (a, b) => (Number.isNaN(a) || Number.isNaN(b) ? 0 : (Math.trunc(a) & Math.trunc(b))),
  '|': (a, b) => (Number.isNaN(a) || Number.isNaN(b) ? 0 : (Math.trunc(a) | Math.trunc(b))),
  and: (a, b) => (truthy(a) && truthy(b) ? 1 : 0), or: (a, b) => (truthy(a) || truthy(b) ? 1 : 0),
};

// Hot operators get their own loops (one function per operator and operand shape) so the engine can inline them instead of calling NUM[op] for every element.
// The expressions are the same as in NUM above.
const FAST_EXPR = {
  '+': 'x + y', '-': 'x - y', '*': 'x * y', '/': 'fin(x / y)',
  '<': '(x !== x || y !== y ? NaN : fr(x) < fr(y) ? 1 : 0)', '>': '(x !== x || y !== y ? NaN : fr(x) > fr(y) ? 1 : 0)',
  '<=': '(x !== x || y !== y ? NaN : fr(x) <= fr(y) ? 1 : 0)', '>=': '(x !== x || y !== y ? NaN : fr(x) >= fr(y) ? 1 : 0)',
  '==': '(fr(x) === fr(y) ? 1 : 0)', '!=': '(fr(x) !== fr(y) && !(x !== x && y !== y) ? 1 : 0)',
  and: '((x !== 0 && x === x) && (y !== 0 && y === y) ? 1 : 0)', or: '((x !== 0 && x === x) || (y !== 0 && y === y) ? 1 : 0)',
};
const FIN = (v) => (v - v === 0 ? v : NaN);   // a division by zero / overflow gives Null (NaN), like NUM['/']
const FAST = {};
for (const [op, ex] of Object.entries(FAST_EXPR)) {
  FAST[op] = [
    new Function('fr', 'fin', 'a', 'b', 'n', 'out', `for (let i = 0; i < n; i++) { const x = a[i], y = b[i]; out[i] = ${ex}; }`),
    new Function('fr', 'fin', 'a', 'y', 'n', 'out', `for (let i = 0; i < n; i++) { const x = a[i]; out[i] = ${ex}; }`),
    new Function('fr', 'fin', 'x', 'b', 'n', 'out', `for (let i = 0; i < n; i++) { const y = b[i]; out[i] = ${ex}; }`),
  ].map((f) => f.bind(null, Math.fround, FIN));
}

// Fusion: a chain of element-wise operators (ot > me AND ot > 0 AND ot < MaxPct) is compiled into ONE loop over the bars instead of one loop and one temporary array per operator.
const FUSE_OPS = new Set(Object.keys(FAST_EXPR));
function fuseAnalyse(e) {
  const leaves = []; let ops = 0;
  const walk = (n) => {
    if (n.type === 'bin' && FUSE_OPS.has(n.op)) { ops++; const l = walk(n.l), r = walk(n.r); return { op: n.op, l, r, line: n.line }; }
    leaves.push(n); return { leaf: leaves.length - 1 };
  };
  const tree = walk(e);
  return ops >= 2 && leaves.length <= 30 ? { tree, leaves, fns: new Map() } : null;
}
function fuseCompile(tree, mask) {
  const decl = [], load = [], lines = []; let tmp = 0;
  const gen = (t) => {
    if (t.leaf !== undefined) { const i = t.leaf; if ((mask >> i) & 1) { decl.push(`const a${i} = vals[${i}];`); load.push(`const x${i} = a${i}[i];`); return `x${i}`; } decl.push(`const s${i} = vals[${i}];`); return `s${i}`; }
    const l = gen(t.l), r = gen(t.r), name = `t${tmp++}`;
    lines.push(`const ${name} = ${FAST_EXPR[t.op].replace(/\bx\b/g, l).replace(/\by\b/g, r)};`);
    return name;
  };
  const res = gen(tree);
  return new Function('fr', 'fin', 'vals', 'n', `const out = new Float64Array(n); ${decl.join(' ')} for (let i = 0; i < n; i++) { ${load.join(' ')} ${lines.join(' ')} out[i] = ${res}; } return out;`);
}
const fmtNum = (x, decimals) => (Number.isNaN(x) ? '-' : Number(x).toFixed(Math.max(0, Math.min(8, decimals))));
const decimalsOf = (fmt) => { const f = Number(fmt); return Number.isFinite(f) ? Math.round((f % 1) * 10 + 1e-9) : 2; };

function toStr(v) {
  if (typeof v === 'string') return v;
  if (isArr(v)) return fmtNum(v[v.length - 1], 2);
  return Number.isNaN(v) ? '-' : String(Math.round(v * 1e6) / 1e6);
}

function strFormat(fmt, args) {
  let k = 0;
  return String(fmt).replace(/%(-?\d*)(?:\.(\d+))?([dfgsiex%])/g, (m, w, p, c) => {
    if (c === '%') return '%';
    const a = args[k++];
    const val = isArr(a) ? a[a.length - 1] : a;
    if (c === 's') return String(typeof val === 'string' ? val : toStr(val));
    const x = Number(val);
    if (c === 'd' || c === 'i') return Number.isNaN(x) ? '-' : String(Math.round(x));
    if (c === 'f') return fmtNum(x, p === undefined ? 6 : Number(p));
    if (c === 'e') return x.toExponential(p === undefined ? 6 : Number(p));
    return Number.isNaN(x) ? '-' : String(p === undefined ? Math.round(x * 1e6) / 1e6 : Number(x.toPrecision(Number(p) || 1)));
  });
}

// ======================================================================= interpreter
const MAX_STEPS = 30_000_000;
const SPECIAL = ['buy', 'sell', 'short', 'cover', 'filter', 'title', 'buyprice', 'sellprice', 'shortprice', 'coverprice',
  'positionsize', 'positionscore', 'graphxspace', 'maxgraphsize', 'graphzorder', 'maxgraph', 'mingraph'];

class Interp {
  constructor(bars, opts, res) {
    this.bars = bars; this.bars0 = bars; this.opts = opts || {}; this.res = res;   // bars0 = the base time frame; this.bars changes between TimeFrameSet / TimeFrameRestore
    this.tfSaved = null; this.tfIv = null;
    this.n = bars.t.length;
    this.globals = new Map();
    this.funcs = new Map();
    this.steps = 0;
    this.owned = new WeakSet();
    this.retVal = 0;
    this.depth = 0;
    this.line = 0;
    this.guiState = JSON.parse(JSON.stringify(opts && opts.guiState ? opts.guiState : {}));   // user-made changes to on-chart controls
    this.buildConsts();
    this.lib = buildFunctions(this);
  }

  buildConsts() {
    const b = this.bars, n = this.n, c = new Map();
    const arr = (a) => Float64Array.from(a);
    const O = arr(b.o), H = arr(b.h), Lo = arr(b.l), C = arr(b.c), V = arr(b.v);
    this.O = O; this.H = H; this.Lw = Lo; this.C = C; this.V = V;
    const put = (names, v) => names.forEach((x) => c.set(x, v));
    put(['open', 'o'], O); put(['high', 'h'], H); put(['low', 'l'], Lo); put(['close', 'c'], C); put(['volume', 'v'], V);
    put(['oi'], newArr(n, 0));
    c.set('avg', Float64Array.from(H, (x, i) => (x + Lo[i]) / 2));
    c.set('delivery', arr(b.dq || newArr(n))); c.set('delpct', arr(b.delpct || newArr(n)));
    c.set('barcount', n); c.set('true', 1); c.set('false', 0); c.set('null', NaN); c.set('pi', Math.PI);
    for (const [k, v] of Object.entries(COLOR_NAMES)) c.set('color' + k.toLowerCase(), v);
    for (const [k, v] of Object.entries(STYLE)) c.set('style' + k.toLowerCase(), v);
    for (const [k, v] of Object.entries(SHAPE)) c.set('shape' + k.toLowerCase(), v);
    for (let d = 0; d <= 9; d++) c.set('shapedigit' + d, 100 + d);
    c.set('colorcycle', -2);
    Object.entries({ notifyClicked: 1, notifySetFocus: 2, notifyKillFocus: 4, notifyHitReturn: 8, notifyEditChange: 16,
      notifyMouseEnter: 32, notifyMouseLeave: 64, guiNew: 1, guiExisting: 2 }).forEach(([k, v]) => c.set(k.toLowerCase(), v));
    Object.entries({ stopTypeLoss: 0, stopTypeProfit: 1, stopTypeTrailing: 2, stopTypeNBar: 3, stopModeDisable: 0, stopModePercent: 1,
      stopModeBars: 1, stopModePoint: 2, stopModeRisk: 3, spsNoChange: 0, spsValue: 1, spsPercentOfEquity: 2, spsPercentOfPosition: 3,
      spsShares: 4, sbrAll: -1, sbrDefault: -2, sbrNone: 0, sigScaleIn: 2, sigScaleOut: 3, maskDefault: 0, maskAll: 0xffffff, maskPrice: 1, maskHistogram: 2, maskNone: 0,
      formatChar: -9001, formatDateTime: -9002, categoryMarket: 0, categoryGroup: 1, categorySector: 2, categoryIndustry: 3, categoryWatchlist: 4, categoryFavorite: 5, categoryIndex: 6, categoryAll: 7,
      actionIndicator: 1, actionCommentary: 2, actionScan: 3, actionExplore: 4, actionBacktest: 5, actionOptimize: 6, actionPortfolio: 7,
      backtestRegular: 0, backtestRotational: 1, backtestRegularRaw: 2, backtestRegularRawMulti: 3,
      chartShowArrows: 1, chartShowDates: 2, chartLogarithmic: 4, chartGrid30: 1, chartGrid50: 2, chartGrid70: 4, chartGridMiddle: 8,
      chartGridPercent: 16, chartWrapTitle: 16, chartNoGaps: 8, chartHideQuoteMarker: 32,
      xshift: 0, enableTextOutput: 0 }).forEach(([k, v]) => c.set(k.toLowerCase(), v));
    for (const [k, v] of Object.entries({ ...TF_IN, ...TF_MODES })) c.set(k.toLowerCase(), v);      // inDaily, inWeekly ... expandFirst, compressHigh ...
    for (const k of ['buyprice', 'sellprice', 'shortprice', 'coverprice']) c.set(k, C);   // default trade prices = Close
    c.set('openint', newArr(n, 0)); c.set('openinterest', newArr(n, 0));
    for (const nm of ['xshift', 'enabletextoutput']) c.delete(nm);
    this.consts = c;
  }

  /** At the end of the formula: back to the base time frame (like AmiBroker), then check nothing from another time frame leaks into the results. */
  finishRun() {
    if (this.tfSaved && this.lib.timeframerestore) this.lib.timeframerestore();
    const n = this.n, g = this.globals;
    const chk = (what, v) => { if (isArr(v) && v.length !== n) this.fail(`${what} has ${v.length} bars but the chart has ${n}: it was calculated in another time frame. Use TimeFrameExpand(${what.startsWith('Plot') ? 'array' : 'array'}, interval) after TimeFrameRestore() to bring it back.`); };
    for (const k of ['buy', 'sell', 'short', 'cover', 'filter', 'buyprice', 'sellprice', 'shortprice', 'coverprice', 'positionsize', 'positionscore']) if (g.has(k)) chk(k === 'buy' ? 'Buy' : k === 'sell' ? 'Sell' : k === 'short' ? 'Short' : k === 'cover' ? 'Cover' : k, g.get(k));
    this.res.plots.forEach((pl, i) => { if (pl && pl.data) chk(`Plot #${i + 1}${pl.name ? ' "' + pl.name + '"' : ''}`, pl.data); });
    this.res.columns.forEach((cl) => { if (cl && !cl.text) chk(`Column "${cl.name}"`, cl.data); });
  }

  tick() {
    if (++this.steps > MAX_STEPS) throw new AFLError('Error 13. Endless loop detected (execution limit exceeded)', this.line);
    if (this.opts.deadline && (this.steps & 1023) === 0 && Date.now() > this.opts.deadline) throw new AFLError('Check stopped: the formula takes too long to run here (it probably loops over many symbols). Use Tools > Analysis to run it on the whole watchlist.', this.line);
  }
  fail(msg, line) { throw new AFLError(msg, line || this.line); }

  // ---- values
  A(v) { return toArr(v, this.n); }
  badLength(l1, l2) {
    this.fail(`Arrays of different time frames are mixed (${l1} bars and ${l2} bars). An array made after TimeFrameSet()/TimeFrameCompress() must be brought back with TimeFrameExpand(array, interval) before it is combined with arrays of the chart's time frame.`);
  }
  scalar(v) { return isArr(v) ? v[v.length - 1] : (typeof v === 'number' ? v : NaN); }
  cond(v) {
    if (isArr(v)) this.fail('Error 6. Condition in IF, WHILE, FOR statements has to be Numeric or Boolean type. You can not use array here', this.line);
    if (typeof v === 'string') this.fail('Error 7. Condition in IF, WHILE, FOR statements has to be Numeric or Boolean type. You can not use STRING here', this.line);
    return truthy(v);
  }

  /** a fused chain of operators (see fuseAnalyse): the operands are evaluated in the usual order, then ONE loop gives the result. Text operands / all-scalar chains take the plain path. */
  evalFused(e) {
    const fz = e.fz, vals = fz.leaves.map((l) => this.ev(l));
    let n = -1, mask = 0, plain = false;
    for (let k = 0; k < vals.length; k++) {
      const v = vals[k];
      if (typeof v === 'string') plain = true;
      else if (isArr(v)) { mask |= 1 << k; if (n < 0) n = v.length; else if (v.length !== n) this.badLength(n, v.length); }
    }
    if (plain || n < 0) { const fold = (t) => (t.leaf !== undefined ? vals[t.leaf] : this.binary(t.op, fold(t.l), fold(t.r), t.line)); return fold(fz.tree); }
    let fn = fz.fns.get(mask); if (!fn) { fn = fuseCompile(fz.tree, mask); fz.fns.set(mask, fn); }
    return fn(Math.fround, FIN, vals, n);
  }

  binary(op, a, b, line) {
    if (typeof a === 'string' || typeof b === 'string') {
      if (op === '+') return toStr(a) + toStr(b);
      if (op === '==') return a === b ? 1 : 0;
      if (op === '!=') return a !== b ? 1 : 0;
      this.fail(`Error 1. Operation not allowed. Operator/operand type mismatch ('${op}' cannot be used with text)`, line);
    }
    const f = NUM[op], aa = isArr(a), ba = isArr(b);
    if (!aa && !ba) return f(a, b);
    if (aa && ba && a.length !== b.length) this.badLength(a.length, b.length);
    const n = aa ? a.length : b.length, out = new Float64Array(n);     // arrays of a compressed time frame keep their own length
    const fl = FAST[op];
    if (fl) { if (aa && ba) fl[0](a, b, n, out); else if (aa) fl[1](a, b, n, out); else fl[2](a, b, n, out); return out; }
    if (aa && ba) for (let i = 0; i < n; i++) out[i] = f(a[i], b[i]);
    else if (aa) for (let i = 0; i < n; i++) out[i] = f(a[i], b);
    else for (let i = 0; i < n; i++) out[i] = f(a, b[i]);
    return out;
  }

  // ---- variables
  lookup(name, raw, line) {
    if (this.scope.has(name)) return this.scope.get(name);
    if (this.scope !== this.globals && this.globals.has(name)) return this.globals.get(name);   // functions can read global variables
    if ((name === 'openint' || name === 'openinterest') && this.globals.has('oi')) return this.globals.get('oi');   // OI = ... redefines open interest
    if (this.consts.has(name)) return this.consts.get(name);
    this.fail(`Error 29. Variable used without having been initialized: '${raw}'`, line);
  }

  setIndexed(target, value, line) {
    const name = target.base.name;
    if (target.base.type !== 'id') this.fail('Invalid assignment target', line);
    const idx = this.scalar(this.ev(target.index));
    let arr = this.scope.has(name) ? this.scope.get(name) : null;
    if (arr === null) arr = newArr(this.n);
    if (!isArr(arr)) arr = newArr(this.n, typeof arr === 'number' ? arr : NaN);
    if (!this.owned.has(arr)) { arr = Float64Array.from(arr); this.owned.add(arr); } // copy on first write: Close etc. stay intact
    const i = Math.trunc(idx);
    if (!(i >= 0 && i < this.n)) this.fail(`Error 10. Subscript out of range. You must not access array elements outside 0..(BarCount-1) range (index ${idx})`, line);
    arr[i] = this.scalar(value);
    this.scope.set(name, arr);
  }

  assignTo(target, value, line) {
    if (target.type === 'id') {
      // an array we edit element-by-element must never be shared with a second variable
      if (isArr(value) && this.owned.has(value)) value = Float64Array.from(value);
      this.scope.set(target.name, value); return;
    }
    this.setIndexed(target, value, line);
  }

  // ---- expressions
  ev(e) {
    switch (e.type) {
      case 'num': return e.v;
      case 'str': return e.v;
      case 'id': return this.lookup(e.name, e.raw, e.line);
      case 'idx': {
        const base = this.ev(e.base), i = this.ev(e.index);
        if (typeof base === 'string') return base[Math.trunc(i)] || '';
        const k = Math.trunc(this.scalar(i));
        if (!isArr(base)) return base;
        return k >= 0 && k < base.length ? base[k] : NaN;
      }
      case 'call': return this.call(e);
      case 'un': {
        const v = this.ev(e.e);
        if (typeof v === 'string') this.fail('Error 2. Incorrect type of argument. Expecting number or array here.', e.line);
        if (e.op === '+') return v;
        if (e.op === '-') return isArr(v) ? v.map((x) => -x) : -v;
        return isArr(v) ? v.map((x) => (truthy(x) ? 0 : 1)) : (truthy(v) ? 0 : 1);
      }
      case 'bin': {
        if (e.fz === undefined) e.fz = fuseAnalyse(e);
        if (e.fz) return this.evalFused(e);
        // AND / OR are element-wise (not short-circuit), like in AmiBroker
        return this.binary(e.op, this.ev(e.l), this.ev(e.r), e.line);
      }
      case 'tern': {
        const c = this.ev(e.c);
        if (isArr(c)) return this.lib.iif([c, this.ev(e.a), this.ev(e.b)]);
        return truthy(c) ? this.ev(e.a) : this.ev(e.b);
      }
      case 'assign': {
        let v = this.ev(e.value);
        if (e.op !== '=') {
          const cur = e.target.type === 'id' ? this.lookup(e.target.name, e.target.raw, e.line) : this.ev(e.target);
          v = this.binary(e.op.slice(0, -1), cur, v, e.line);
        }
        this.assignTo(e.target, v, e.line);
        return v;
      }
      case 'postinc': {
        const old = this.ev(e.target);
        this.assignTo(e.target, this.binary('+', old, e.d, e.line), e.line);
        return old;
      }
      default: this.fail('Unsupported expression', e.line);
    }
  }

  call(e) {
    this.line = e.line;
    const args = e.args.map((a) => this.ev(a));
    const uf = this.funcs.get(e.name);
    if (uf) { if (args.length > uf.params.length) this.fail(`Error 16. Too many arguments in ${e.name}() (it takes ${uf.params.length}, found ${args.length})`, e.line); return this.callUser(uf, args, e.line); }
    const f = this.lib[e.name];
    if (!f) this.fail(`Error 30. Syntax error, identifier '${e.raw || e.name}' is unidentified (not a known function)`, e.line);
    const bad = checkCall(e.name, args); if (bad) this.fail(bad, e.line);
    return f(args, e);
  }

  callUser(def, args, line) {
    if (++this.depth > 200) this.fail('Function calls nested too deeply', line);
    const saved = this.scope, local = new Map();
    def.params.forEach((p, i) => {
      let v = i < args.length ? args[i] : NaN;
      if (isArr(v) && this.owned.has(v)) v = Float64Array.from(v);
      local.set(p, v);
    });
    this.scope = local; this.retVal = 0;
    this.tick();
    try { this.execList(def.body.body); } finally { this.scope = saved; this.depth--; }
    const r = this.retVal; this.retVal = 0; return r;
  }

  // ---- statements. return codes: 0 normal, 1 break, 2 continue, 3 return
  execList(list) { for (const s of list) { const r = this.exec(s); if (r) return r; } return 0; }
  exec(s) {
    switch (s.type) {
      case 'expr': this.line = s.line; this.ev(s.e); return 0;
      case 'block': return this.execList(s.body);
      case 'noop': case 'funcdef': return 0;
      case 'if': this.line = s.line;
        if (this.cond(this.ev(s.cond))) return this.exec(s.then);
        return s.els ? this.exec(s.els) : 0;
      case 'for': {
        this.line = s.line; s.init.forEach((x) => this.ev(x));
        while (!s.cond || this.cond(this.ev(s.cond))) {
          this.tick();
          const r = this.exec(s.body);
          if (r === 1) break; if (r === 3) return 3;
          s.step.forEach((x) => this.ev(x));
        }
        return 0;
      }
      case 'while': this.line = s.line;
        while (this.cond(this.ev(s.cond))) { this.tick(); const r = this.exec(s.body); if (r === 1) break; if (r === 3) return 3; }
        return 0;
      case 'dowhile': this.line = s.line;
        do { this.tick(); const r = this.exec(s.body); if (r === 1) break; if (r === 3) return 3; } while (this.cond(this.ev(s.cond)));
        return 0;
      case 'switch': {
        this.line = s.line;
        const same = (a, b) => { a = isArr(a) ? a[a.length - 1] : a; b = isArr(b) ? b[b.length - 1] : b; return a === b; };
        const v = this.ev(s.e);
        let start = s.cases.findIndex((c) => c.test !== null && same(v, this.ev(c.test)));
        if (start < 0) start = s.cases.findIndex((c) => c.test === null);
        if (start < 0) return 0;
        for (let i = start; i < s.cases.length; i++) {       // falls through until break, like C
          const r = this.execList(s.cases[i].body);
          if (r === 1) return 0;
          if (r) return r;
        }
        return 0;
      }
      case 'break': return 1;
      case 'continue': return 2;
      case 'return': this.retVal = s.e ? this.ev(s.e) : 0; return 3;
      default: this.fail('Unsupported statement', s.line);
    }
  }

  runProgram(ast) {
    this.scope = this.globals;
    for (const s of ast) if (s.type === 'funcdef') this.funcs.set(s.name, s);
    this.execList(ast.filter((s) => s.type !== 'funcdef'));
  }
}

// ======================================================================= built-in functions
function buildFunctions(E) {
  const F = {};
  const n = () => E.n;
  const A = (v) => E.A(v);
  const S = (v, d = NaN) => (v === undefined ? d : E.scalar(v));
  const col = (name) => E.consts.get(name);

  // --- generic: moving type functions (array, periods)
  const arrPer = (fn) => (a) => fn(A(a[0]), S(a[1]));
  Object.assign(F, {
    ma: arrPer(L.ma), ema: arrPer(L.ema), wma: arrPer(L.wma), dema: arrPer(L.dema), tema: arrPer(L.tema),
    wilders: arrPer(L.wilders), sum: arrPer(L.sum), hhv: arrPer(L.hhv), llv: arrPer(L.llv),
    hhvbars: arrPer(L.hhvBars), llvbars: arrPer(L.llvBars), roc: arrPer(L.roc), stdev: arrPer(L.stdev),
    linregslope: arrPer(L.linRegSlope), linregintercept: arrPer(L.linRegIntercept), tsf: arrPer(L.tsf),
    rsia: arrPer(L.rsiA),
  });
  F.highest = (a) => (a.length < 2 ? L.cumExtreme(A(a[0]), true) : L.hhv(A(a[0]), S(a[1])));
  F.lowest = (a) => (a.length < 2 ? L.cumExtreme(A(a[0]), false) : L.llv(A(a[0]), S(a[1])));
  F.cum = (a) => L.cum(A(a[0]));
  F.ref = (a) => L.ref(A(a[0]), S(a[1]));
  F.correlation = (a) => L.correlation(A(a[0]), A(a[1]), S(a[2]));

  // --- indicators on price
  F.rsi = (a) => L.rsiA(E.C, S(a[0], 14));
  F.macd = (a) => L.macdLine(E.C, S(a[0], 12), S(a[1], 26));
  F.signal = (a) => L.signalLine(E.C, S(a[0], 12), S(a[1], 26), S(a[2], 9));
  F.atr = (a) => L.atr(E.H, E.Lw, E.C, S(a[0], 14));
  F.adx = (a) => L.adx(E.H, E.Lw, E.C, S(a[0], 14));
  F.pdi = (a) => L.pdi(E.H, E.Lw, E.C, S(a[0], 14));
  F.mdi = (a) => L.mdi(E.H, E.Lw, E.C, S(a[0], 14));
  F.cci = (a) => L.cci(E.H, E.Lw, E.C, S(a[0], 20));
  F.stochk = (a) => L.stochK(E.H, E.Lw, E.C, S(a[0], 14), S(a[1], 3));
  F.stochd = (a) => L.stochD(E.H, E.Lw, E.C, S(a[0], 14), S(a[1], 3), S(a[2], 3));
  F.mfi = (a) => L.mfi(E.H, E.Lw, E.C, E.V, S(a[0], 14));
  F.obv = () => L.obv(E.C, E.V);
  F.sar = (a) => L.psar(E.H, E.Lw, S(a[0], 0.02), S(a[1], 0.2));
  F.psar = F.sar;
  F.bbandtop = (a) => { const x = A(a[0]), p = S(a[1], 20), w = S(a[2], 2); const m = L.ma(x, p), d = L.stdev(x, p); return m.map((v, i) => v + w * d[i]); };
  F.bbandbot = (a) => { const x = A(a[0]), p = S(a[1], 20), w = S(a[2], 2); const m = L.ma(x, p), d = L.stdev(x, p); return m.map((v, i) => v - w * d[i]); };
  F.truerange = () => L.trueRange(E.H, E.Lw, E.C);

  // --- zig-zag family (percent change)
  F.zig = (a) => L.zig(A(a[0]), S(a[1]));
  F.peak = (a) => L.swingSeries(A(a[0]), S(a[1]), S(a[2], 1), true, false);
  F.trough = (a) => L.swingSeries(A(a[0]), S(a[1]), S(a[2], 1), false, false);
  F.peakbars = (a) => L.swingSeries(A(a[0]), S(a[1]), S(a[2], 1), true, true);
  F.troughbars = (a) => L.swingSeries(A(a[0]), S(a[1]), S(a[2], 1), false, true);

  // --- logic / series
  F.cross = (a) => L.cross(A(a[0]), A(a[1]));
  F.flip = (a) => L.flip(A(a[0]), A(a[1]));
  F.barssince = (a) => L.barsSince(A(a[0]));
  F.valuewhen = (a) => L.valueWhen(A(a[0]), A(a[1]), S(a[2], 1));
  F.highestsince = (a) => L.sinceExtreme(A(a[0]), A(a[1]), S(a[2], 1), true);
  F.lowestsince = (a) => L.sinceExtreme(A(a[0]), A(a[1]), S(a[2], 1), false);
  F.iif = (a) => {
    const c = a[0], x = a[1], y = a[2];
    if (!isArr(c)) return truthy(c) ? x : y;
    const out = new Float64Array(c.length), xa = isArr(x), ya = isArr(y);
    for (let i = 0; i < out.length; i++) out[i] = Number.isNaN(c[i]) ? NaN : truthy(c[i]) ? (xa ? x[i] : x) : (ya ? y[i] : y);
    return out;
  };
  const map1 = (f) => (a) => (isArr(a[0]) ? a[0].map(f) : f(a[0]));
  Object.assign(F, {
    abs: map1(Math.abs), sqrt: map1((x) => (x < 0 ? NaN : Math.sqrt(x))), log: map1((x) => (x > 0 ? Math.log(x) : NaN)),
    log10: map1((x) => (x > 0 ? Math.log10(x) : NaN)), exp: map1(Math.exp), int: map1(Math.trunc), floor: map1(Math.floor),
    ceil: map1(Math.ceil), sign: map1(Math.sign), sin: map1(Math.sin), cos: map1(Math.cos), tan: map1(Math.tan), atan: map1(Math.atan),
    nz: map1((x) => (Number.isNaN(x) ? 0 : x)), isnull: map1((x) => (Number.isNaN(x) ? 1 : 0)),
  });
  F.round = (a) => { const d = Math.pow(10, S(a[1], 0)); return map1((x) => Math.round(x * d) / d)([a[0]]); };
  F.max = (a) => E.binary2(a[0], a[1], (x, y) => (Number.isNaN(x) || Number.isNaN(y) ? NaN : Math.max(x, y)));
  F.min = (a) => E.binary2(a[0], a[1], (x, y) => (Number.isNaN(x) || Number.isNaN(y) ? NaN : Math.min(x, y)));
  F.mod = (a) => E.binary2(a[0], a[1], (x, y) => x % y);
  F.lastvalue = (a) => S(a[0]);
  F.selectedvalue = F.lastvalue;
  F.beginvalue = (a) => (isArr(a[0]) ? a[0][0] : a[0]);
  F.endvalue = F.lastvalue;
  F.barindex = () => Float64Array.from({ length: n() }, (_, i) => i);

  // --- date / symbol
  const dateParts = () => E.bars.t.map((t) => { const p = String(t).slice(0, 10).split('-').map(Number); return { y: p[0], m: p[1], d: p[2] }; });
  F.datenum = () => Float64Array.from(dateParts(), (p) => (p.y - 1900) * 10000 + p.m * 100 + p.d);
  F.day = () => Float64Array.from(dateParts(), (p) => p.d);
  F.month = () => Float64Array.from(dateParts(), (p) => p.m);
  F.year = () => Float64Array.from(dateParts(), (p) => p.y);
  F.dayofweek = () => Float64Array.from(dateParts(), (p) => new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay());
  F.name = () => String(E.opts.symbol || '');
  F.fullname = F.name;
  // F.interval is defined in afl-timeframe.js (it follows TimeFrameSet)
  F.version = () => 6;

  // --- text
  F.numtostr = (a) => fmtNum(S(a[0]), decimalsOf(a[1] === undefined ? 1.2 : a[1]));
  F.writeval = F.numtostr;
  F.strformat = (a) => strFormat(a[0], a.slice(1));
  F.strlen = (a) => String(a[0]).length;
  F.encodecolor = () => '';
  F._n = (a) => a[0];
  F._section_begin = (a) => String(a[0] || '');
  F._section_end = () => 0;

  // --- trade / chart options: recorded for the Backtester (the chart itself ignores them)
  const OPTION_DEFAULTS = { initialequity: 100000, maxopenpositions: 10, commissionmode: 0, commissionamount: 0, allowsamebarexit: 1,
    allowpositionshrinking: 0, activatestopsimmediately: 0, pricebounds: 1, extraspace: 0, usepreviousclose: 0, minshares: 1,
    roundlotsize: 1, tickssize: 0, marginrequirement: 100, interestrate: 0, accountmargin: 100, reverseentrysignalforce: 0,
    holdminbars: 0, maxopenlong: 0, maxopenshort: 0, futuresmode: 0, worstrankheld: 0, allowexposure: 0 };
  F.setoption = (a) => { E.res.options[String(a[0]).toLowerCase()] = a[1]; return 0; };
  F.getoption = (a) => {
    const k = String(a[0]).toLowerCase();
    return k in E.res.options ? E.res.options[k] : (k in OPTION_DEFAULTS ? OPTION_DEFAULTS[k] : NaN);
  };
  F.settradedelays = (a) => { E.res.options.tradedelays = a.map((x) => S(x, 0)); return 0; };
  F.setpositionsize = (a) => {
    // SetPositionSize( array, type ): the size is read bar by bar (the entry bar, the scale-in / scale-out bar); the fixed fallback is 0 then
    if (a[0] && typeof a[0] === 'object') { E.res.options.positionsizeset = { size: 0, type: S(a[1], 2) }; E.res.options.positionsizearr = { arr: a[0], type: S(a[1], 2) }; return 0; }
    E.res.options.positionsizeset = { size: S(a[0], 0), type: S(a[1], 2) }; return 0;
  };
  F.applystop = (a) => { E.res.stops.push({ type: S(a[0]), mode: S(a[1]), amount: S(a[2]), exitAtStop: S(a[3], 0), volatile: S(a[4], 0), reentry: S(a[5], 0) }); return 0; };
  F.setchartoptions = (a) => { E.res.options.chartoptions = a.map((x) => (isArr(x) ? 0 : x)); return 0; };
  for (const nm of ['setbarsrequired', 'setformulaname', 'addtocomposite', 'requesttimedrefresh', 'addsummaryrows', 'staticvarset']) F[nm] = () => 0;

  // --- on-chart GUI controls. The chart draws them over the pane; user actions come back through GuiGetEvent().
  const GUI = E.res.gui;
  const gKnown = new Set([...(E.opts.guiKnown || []).map(Number), ...Object.keys(E.guiState).map(Number)]);
  const gFind = (id) => GUI.find((c) => c.id === id);
  const gSt = (id) => (E.guiState[id] = E.guiState[id] || {});
  const TEXTUAL = new Set(['button', 'checkbox', 'radio']);
  const mkGui = (type) => (a) => {
    let k = 0;
    const text = TEXTUAL.has(type) ? String(a[k++] === undefined ? '' : a[k - 1]) : '';
    const id = S(a[k++]);
    if (!(Number.isInteger(id) && id > 0)) E.fail('GUI control id must be an integer greater than zero');
    const def = { type, text, id, x: S(a[k++], 0), y: S(a[k++], 0), w: S(a[k++], 90), h: S(a[k++], 22), flags: S(a[k++], 0), enabled: true };
    if (type === 'slider') Object.assign(def, { min: 0, max: 100, step: 1 });
    const prev = GUI[GUI.length - 1];
    if (type === 'radio') def.group = prev && prev.type === 'radio' ? prev.group : id;
    const at = GUI.findIndex((c) => c.id === id);
    if (at >= 0) GUI[at] = def; else GUI.push(def);
    return gKnown.has(id) ? 2 : 1;                       // guiExisting : guiNew
  };
  Object.assign(F, {
    guibutton: mkGui('button'), guicheckbox: mkGui('checkbox'), guiradio: mkGui('radio'),
    guislider: mkGui('slider'), guiedit: mkGui('edit'), guidatetime: mkGui('datetime'),
  });
  F.guigetevent = (a) => {
    const ev = (E.opts.guiEvents || [])[S(a[0], 0)], what = S(a[1], 0);
    if (!ev) return what === 2 ? '' : 0;
    return what === 0 ? ev.id : what === 1 ? ev.code : `${ev.id}:${ev.code}`;
  };
  F.guigetcheck = (a) => ((E.guiState[S(a[0])] || {}).checked ? 1 : 0);
  F.guisetcheck = (a) => { gSt(S(a[0])).checked = truthy(S(a[1], 1)) ? 1 : 0; return 0; };
  F.guisetrange = (a) => {
    const d = gFind(S(a[0]));
    if (d && d.type === 'slider') { d.min = S(a[1], 0); d.max = S(a[2], 100); d.step = S(a[3], 1) || 1; d.tic = S(a[4], 0); }
    return 0;
  };
  const clampTo = (d, v) => (d && d.type === 'slider' ? Math.min(d.max, Math.max(d.min, v)) : v);
  F.guisetvalue = (a) => {
    const id = S(a[0]), d = gFind(id);
    if (!d) return 0;
    const v = clampTo(d, S(a[1], 0));
    gSt(id).value = v; if (d.type === 'edit') gSt(id).text = String(v);
    return 1;
  };
  F.guigetvalue = (a) => {
    const id = S(a[0]), d = gFind(id), st = E.guiState[id] || {};
    if (d && d.type === 'slider') return clampTo(d, st.value !== undefined ? st.value : d.min);
    if (d && d.type === 'datetime') {
      const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(st.text || E.bars.t[E.bars.t.length - 1] || '');
      return m ? (+m[1] - 1900) * 10000 + +m[2] * 100 + +m[3] : 0;
    }
    const v = Number(st.text); return Number.isFinite(v) ? v : (st.value !== undefined ? st.value : 0);
  };
  F.guigettext = (a) => {
    const id = S(a[0]), d = gFind(id), st = E.guiState[id] || {};
    if (d && TEXTUAL.has(d.type)) return d.text;
    if (d && d.type === 'slider') return String(F.guigetvalue([id]));
    if (d && d.type === 'datetime') return st.text || E.bars.t[E.bars.t.length - 1] || '';
    return st.text === undefined ? '' : String(st.text);
  };
  F.guisettext = (a) => {                                // note the order: GuiSetText("text", id)
    const id = S(a[1]), d = gFind(id);
    if (!d) return 0;
    if (TEXTUAL.has(d.type)) d.text = String(a[0]); else gSt(id).text = String(a[0]);
    return 1;
  };
  F.guienable = (a) => { const d = gFind(S(a[0])); if (d) d.enabled = truthy(S(a[1], 1)); return d ? 1 : 0; };
  F.guidestroy = (a) => {
    if (!a.length) GUI.length = 0;
    else { const at = GUI.findIndex((c) => c.id === S(a[0])); if (at >= 0) GUI.splice(at, 1); }
    return 0;
  };

  // --- parameters (appear in the Parameters dialog; the user's value replaces the default)
  // a parameter is identified by section + name, so every _SECTION_BEGIN block can have its own "Periods", "Color"...
  const keyOf = (name) => (E.section ? `${E.section} · ${name}` : name);
  const paramVal = (name, def) => {
    const v = E.opts.params && E.opts.params[keyOf(name)];
    return v === undefined || v === null || v === '' ? def : v;
  };
  const register = (prm) => {
    prm.key = keyOf(prm.name); prm.section = E.section || '';
    const old = E.res.params.find((x) => x.key === prm.key);
    if (old) { Object.assign(old, { items: prm.items || old.items }); return old; }
    E.res.params.push(prm); return prm;
  };
  const withValue = (prm, v) => { prm.value = v; return v; };
  const pad2 = (n) => String(n).padStart(2, '0');
  const parseTime = (s) => {
    const m = /^\s*(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(String(s));
    return m ? { h: Math.min(23, +m[1]), m: Math.min(59, +m[2]), s: Math.min(59, +(m[3] || 0)) } : { h: 0, m: 0, s: 0 };
  };
  const parseDate = (s) => {
    s = String(s).trim();
    let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(s);
    if (m) return { y: +m[1], m: +m[2], d: +m[3] };
    m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/.exec(s);
    if (m) { let y = +m[3]; if (y < 100) y += y < 50 ? 2000 : 1900; const x = +m[1], z = +m[2]; return x > 12 ? { y, m: z, d: x } : { y, m: x, d: z }; }
    return { y: 2000, m: 1, d: 1 };
  };
  F.param = (a) => {
    const name = String(a[0]), def = S(a[1], 0), min = S(a[2], 0), max = S(a[3], 100), step = S(a[4], 1), sincr = S(a[5], 0);
    const prm = register({ name, type: 'number', def, min, max, step, sincr });
    const v = Number(paramVal(name, def));
    return withValue(prm, Number.isFinite(v) ? v : def);
  };
  const splitItems = (x) => { const t = String(x === undefined ? '' : x); return t.includes('|') ? t.split('|') : t.split(','); };
  F.paramtoggle = (a) => {
    const name = String(a[0]), items = splitItems(a[1] === undefined ? 'No|Yes' : a[1]), def = S(a[2], 0);
    const prm = register({ name, type: 'list', items, def });
    const v = Number(paramVal(name, def));
    return withValue(prm, Number.isFinite(v) ? v : def);
  };
  F.paramlist = (a) => {
    const name = String(a[0]), items = splitItems(a[1]); let def = a[2];
    if (typeof def !== 'string') def = items[Math.max(0, Math.min(items.length - 1, S(def, 0)))];
    const prm = register({ name, type: 'text', items, def });
    const v = String(paramVal(name, def));
    return withValue(prm, items.includes(v) ? v : def);
  };
  let cycle = 0;
  F.paramcolor = (a) => {
    const name = String(a[0]);
    let def = S(a[1], 55);
    if (def === -2) def = [9, 13, 11, 44, 41, 38, 43, 10][cycle++ % 8];   // colorCycle: orange, blue, green, turquoise, gold, violet, bright green, dark yellow
    const prm = register({ name, type: 'color', def });
    const v = Number(paramVal(name, def));
    return withValue(prm, Number.isFinite(v) ? v : def);
  };
  F.paramstyle = (a) => {
    const name = String(a[0]), def = S(a[1], 1), mask = S(a[2], 0);
    const prm = register({ name, type: 'style', def, mask });
    const v = Number(paramVal(name, def)); return withValue(prm, Number.isFinite(v) ? v : def);
  };
  // ParamField: 0 Open, 1 High, 2 Low, 3 Close, 4 Volume, 5 Open Interest, 6 Average, 7.. = the arrays plotted so far by this formula
  // (that is how AmiBroker's "Price with Moving Averages" reads its own MA lines), 100/101 = Delivery qty / %. -1 = default (Close).
  F.paramfield = (a) => {
    const name = String(a[0]), def = a[1] === undefined ? -1 : S(a[1], -1);
    const items = ['Open', 'High', 'Low', 'Close', 'Volume', 'Open Interest', 'Average'], codes = [0, 1, 2, 3, 4, 5, 6];
    E.res.plots.forEach((pl, k) => { if (pl.data && pl.kind !== 'cloud') { items.push(`#${k + 1} ${pl.name || 'plot'}`); codes.push(7 + k); } });
    items.push('Delivery qty', 'Delivery %'); codes.push(100, 101);
    const prm = register({ name, type: 'field', def: def < 0 ? 3 : def, items, codes });
    prm.items = items; prm.codes = codes;
    let f = Number(paramVal(name, def)); if (!Number.isFinite(f) || f < 0) f = 3;
    withValue(prm, Math.trunc(f));
    switch (Math.trunc(f)) {
      case 0: return E.O; case 1: return E.H; case 2: return E.Lw; case 4: return E.V; case 5: return newArr(n(), 0);
      case 6: return Float64Array.from(E.H, (h, i) => (h + E.Lw[i]) / 2);
      case 100: return E.consts.get('delivery'); case 101: return E.consts.get('delpct');
      default:
        if (f >= 7 && E.res.plots[f - 7] && E.res.plots[f - 7].data) return E.res.plots[f - 7].data;
        return E.C;
    }
  };
  // ParamTrigger: a button. Returns 1 only for the one redraw caused by pressing it, otherwise 0.
  F.paramtrigger = (a) => {
    const name = String(a[0]), label = a[1] === undefined ? name : String(a[1]);
    const prm = register({ name, type: 'trigger', label });
    return E.opts.triggers && E.opts.triggers[prm.key] ? 1 : 0;
  };
  F.paramstr = (a) => {
    const name = String(a[0]), def = a[1] === undefined ? '' : String(a[1]);
    const prm = register({ name, type: 'str', def });
    return withValue(prm, String(paramVal(name, def)));
  };
  F.paramtime = (a) => {
    const name = String(a[0]), def = a[1] === undefined ? '00:00:00' : String(a[1]), fmt = S(a[2], 0);
    const t = parseTime(paramVal(name, def)), d = parseTime(def);
    register({ name, type: 'time', def: `${pad2(d.h)}:${pad2(d.m)}:${pad2(d.s)}` });
    return fmt === 1 ? `${pad2(t.h)}:${pad2(t.m)}:${pad2(t.s)}` : t.h * 10000 + t.m * 100 + t.s;   // TimeNum, e.g. 133515
  };
  F.paramdate = (a) => {
    const name = String(a[0]), def = a[1] === undefined ? '2000-01-01' : String(a[1]), fmt = S(a[2], 0);
    const t = parseDate(paramVal(name, def)), d = parseDate(def);
    register({ name, type: 'date', def: `${d.y}-${pad2(d.m)}-${pad2(d.d)}` });
    const dn = (t.y - 1900) * 10000 + t.m * 100 + t.d;                          // DateNum, e.g. 990503
    return fmt === 1 ? `${t.y}-${pad2(t.m)}-${pad2(t.d)}` : fmt === 2 ? dn * 1e6 : dn;
  };
  F.colorrgb = (a) => S(a[0], 0) + S(a[1], 0) * 256 + S(a[2], 0) * 65536;
  F.rgb = F.colorrgb;

  const copy = (v) => (isArr(v) ? Float64Array.from(v) : v);
  // --- analysis columns
  F.addcolumn = (a) => {
    E.res.columns.push({ name: a[1] === undefined ? 'Column' : String(a[1]), data: copy(A(a[0])), format: S(a[2], 1.2), text: false });
    return 0;
  };
  F.addtextcolumn = (a) => {
    E.res.columns.push({ name: a[1] === undefined ? 'Text' : String(a[1]), data: String(a[0]), format: 0, text: true });
    return 0;
  };
  const FF = addExtras(F, E, { A, S, STYLE, truthy, strFormat, toStr, colorToHex });
  return addTimeFrame(FF, E, { A, S });
}

Interp.prototype.binary2 = function (a, b, f) {
  const aa = isArr(a), ba = isArr(b);
  if (!aa && !ba) return f(a, b);
  if (aa && ba && a.length !== b.length) this.badLength(a.length, b.length);
  const n = aa ? a.length : b.length, out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = f(aa ? a[i] : a, ba ? b[i] : b);
  return out;
};

// ======================================================================= public API
export class AFLEngine {
  /** All function and constant names the interpreter knows (used by the help text and tests). */
  functionNames() {
    const dummy = new Interp({ t: ['2000-01-01'], o: [1], h: [1], l: [1], c: [1], v: [1] }, {}, { params: [], plots: [], shapes: [], grids: [], columns: [], options: {}, stops: [], gui: [], guiState: null, vap: [], xy: {}, text: '', optParams: [] });
    return Object.keys(dummy.lib).filter((k) => !k.endsWith('_'));
  }

  /**
   * code: formula text. bars: { t,o,h,l,c,v,dq,delpct } arrays from barsToArrays().
   * opts: { symbol, params }.
   */
  run(code, bars, opts = {}) {
    const res = {
      plots: [], shapes: [], grids: [], columns: [], params: [], errors: [], title: '',
      buy: null, sell: null, short: null, cover: null, filter: null, vars: {}, usesSignals: false, options: {}, stops: [], gui: [], guiState: null,
      vap: [], xy: {}, text: '', optParams: [], needSymbols: [], notes: [],
      vap: [], xy: {}, text: '', optParams: [], needSymbols: [], notes: [],
    };
    if (!bars || !bars.t || bars.t.length === 0) { res.errors.push('No data loaded'); return res; }
    let ast;
    code = String(code || '').replace(/^\s*#include\s+@LastBacktestFormula.*$/mg, () => opts.lastBacktestFormula || '');
    try { ast = parse(String(code || '')); }
    catch (e) { res.errors.push(e.message); res.errorLine = e.line || 0; return res; }

    const it = new Interp(bars, opts, res);
    try { it.runProgram(ast); it.finishRun(); }
    catch (e) {
      if (e instanceof AFLError) { res.errors.push(e.message); res.errorLine = e.line || 0; }
      else { res.errors.push(`Internal error: ${e && e.message ? e.message : e}`); res.errorLine = it.line; }
    }
    res.guiState = it.guiState;
    res.needSymbols = [...(it.needSymbols || [])];
    res.gradient = it.gradient || null;
    const g = it.globals, n = it.n;
    const sig = (k) => (g.has(k) ? toArr(g.get(k), n) : null);
    res.buy = sig('buy'); res.sell = sig('sell'); res.short = sig('short'); res.cover = sig('cover');
    res.filter = g.has('filter') ? toArr(g.get('filter'), n) : null;
    res.usesSignals = !!(res.buy || res.sell || res.short || res.cover);
    for (const k of ['buyprice', 'sellprice', 'shortprice', 'coverprice', 'positionsize', 'positionscore']) if (g.has(k)) res.vars[k] = g.get(k);
    if (g.has('title')) res.title = expandTitle(String(g.get('title')), bars, opts);
    for (const [k, v] of g) if (!SPECIAL.includes(k)) res.vars[k] = v;
    return res;
  }
}

function expandTitle(s, bars, opts) {
  const i = bars.t.length - 1, f = (x) => (Number.isFinite(x) ? x.toFixed(2) : '-');
  return s.replace(/\{\{NAME\}\}/gi, opts.symbol || '').replace(/\{\{INTERVAL\}\}/gi, opts.intervalName || 'Daily')
    .replace(/\{\{DATE\}\}/gi, bars.t[i])
    .replace(/\{\{OHLCX\}\}|\{\{OHLC\}\}/gi, `O ${f(bars.o[i])} H ${f(bars.h[i])} L ${f(bars.l[i])} C ${f(bars.c[i])}`)
    .replace(/\{\{VALUES\}\}/gi, '');
}

export function shapeKind(code) {
  if (code >= 100 && code <= 109) return { text: String(code - 100), position: 'auto' };
  const down = DOWN_SHAPES.has(code);
  let shape = 'arrowUp';
  if (down) shape = 'arrowDown';
  if (code === SHAPE.Circle || code === SHAPE.HollowCircle || code === SHAPE.SmallCircle || code === SHAPE.Star || code === SHAPE.HollowStar || code === SHAPE.Cross) shape = 'circle';
  if (code === SHAPE.Square || code === SHAPE.HollowSquare || code === SHAPE.SmallSquare) shape = 'square';
  return { shape, down };
}

export const aflEngine = new AFLEngine();
