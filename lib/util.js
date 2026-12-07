'use strict';
const crypto = require('crypto');
const net = require('net');

const rid = (n = 6) => crypto.randomBytes(n).toString('hex');

const slugify = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);

/** In-memory ring buffer of log lines with a monotonically increasing sequence. */
class Ring {
  constructor(max = 3000) {
    this.max = max;
    this.items = [];
    this.seq = 0;
  }
  push(stream, text, t = Date.now()) {
    const e = { n: ++this.seq, t, s: stream, m: text };
    this.items.push(e);
    if (this.items.length > this.max) this.items.splice(0, this.items.length - this.max);
    return e;
  }
  since(n = 0, limit = 1500) {
    const out = this.items.filter((e) => e.n > n);
    return out.length > limit ? out.slice(out.length - limit) : out;
  }
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.once('listening', () => s.close(() => resolve(true)));
    s.listen(port, '127.0.0.1');
  });
}

async function findPort(lo, hi, taken = new Set()) {
  for (let i = 0; i < 300; i++) {
    const p = lo + Math.floor(Math.random() * (hi - lo));
    if (taken.has(p)) continue;
    if (await isPortFree(p)) return p;
  }
  throw new Error('No free port available');
}

/* ---------- minimal 5-field cron ---------- */
function parseField(f, min, max) {
  const out = new Set();
  for (const part of f.split(',')) {
    const [range, stepRaw] = part.split('/');
    const step = stepRaw ? parseInt(stepRaw, 10) : 1;
    let a, b;
    if (range === '*') { a = min; b = max; }
    else if (range.includes('-')) { [a, b] = range.split('-').map(Number); }
    else { a = Number(range); b = stepRaw ? max : a; }
    if ([a, b, step].some(Number.isNaN) || step < 1 || a < min || b > max || a > b) {
      throw new Error('Invalid cron field: ' + f);
    }
    for (let i = a; i <= b; i += step) out.add(i);
  }
  return out;
}

function parseCron(expr) {
  const p = String(expr || '').trim().split(/\s+/);
  if (p.length !== 5) throw new Error('Cron needs 5 fields: minute hour day-of-month month day-of-week');
  const dow = parseField(p[4], 0, 7);
  if (dow.has(7)) dow.add(0);
  return {
    m: parseField(p[0], 0, 59),
    h: parseField(p[1], 0, 23),
    dom: parseField(p[2], 1, 31),
    mon: parseField(p[3], 1, 12),
    dow,
    domAny: p[2] === '*',
    dowAny: p[4] === '*',
  };
}

function cronMatches(c, d) {
  if (!c.m.has(d.getMinutes()) || !c.h.has(d.getHours()) || !c.mon.has(d.getMonth() + 1)) return false;
  const domOk = c.dom.has(d.getDate());
  const dowOk = c.dow.has(d.getDay());
  if (c.domAny && c.dowAny) return true;
  if (c.domAny) return dowOk;
  if (c.dowAny) return domOk;
  return domOk || dowOk;
}

function fmtBytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1048576).toFixed(1) + ' MB';
}

module.exports = { rid, slugify, Ring, isPortFree, findPort, parseCron, cronMatches, fmtBytes };
