'use strict';
const crypto = require('crypto');
const { rid } = require('./util');

const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
const SESSION_MS = 30 * 24 * 3600 * 1000;

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(pw, salt, 64);
  return salt.toString('hex') + ':' + h.toString('hex');
}
function verifyPassword(pw, stored) {
  try {
    const [s, h] = stored.split(':');
    const hh = crypto.scryptSync(pw, Buffer.from(s, 'hex'), 64);
    return crypto.timingSafeEqual(hh, Buffer.from(h, 'hex'));
  } catch (_) { return false; }
}

class Auth {
  constructor(db) {
    this.db = db;
    this.fails = new Map(); // ip -> {count, first}
    this.purge();
    setInterval(() => this.purge(), 3600 * 1000).unref();
  }
  purge() {
    const now = Date.now();
    for (const [k, v] of Object.entries(this.db.data.sessions)) if (v.exp < now) delete this.db.data.sessions[k];
    this.db.save();
  }
  hasUsers() { return this.db.data.users.length > 0; }

  createUser(username, password) {
    username = String(username || '').trim();
    if (!/^[A-Za-z0-9_.@-]{3,40}$/.test(username)) throw new Error('Username must be 3-40 characters (letters, numbers, . _ - @)');
    if (String(password || '').length < 8) throw new Error('Password must be at least 8 characters');
    if (this.db.data.users.some((u) => u.username.toLowerCase() === username.toLowerCase())) throw new Error('User already exists');
    this.db.data.users.push({ id: rid(6), username, hash: hashPassword(password), createdAt: Date.now() });
    this.db.saveNow();
  }

  blocked(ip) {
    const f = this.fails.get(ip);
    if (!f) return false;
    if (Date.now() - f.first > 10 * 60 * 1000) { this.fails.delete(ip); return false; }
    return f.count >= 10;
  }
  noteFail(ip) {
    const f = this.fails.get(ip);
    if (!f || Date.now() - f.first > 10 * 60 * 1000) this.fails.set(ip, { count: 1, first: Date.now() });
    else f.count++;
  }

  login(username, password, ip) {
    if (this.blocked(ip)) { const e = new Error('Too many failed attempts. Try again in a few minutes.'); e.status = 429; throw e; }
    const u = this.db.data.users.find((x) => x.username.toLowerCase() === String(username || '').toLowerCase());
    if (!u || !verifyPassword(String(password || ''), u.hash)) {
      this.noteFail(ip);
      const e = new Error('Wrong username or password'); e.status = 401; throw e;
    }
    this.fails.delete(ip);
    const token = crypto.randomBytes(32).toString('hex');
    this.db.data.sessions[sha(token)] = { user: u.id, exp: Date.now() + SESSION_MS };
    this.db.save();
    return token;
  }
  logout(token) { if (token) { delete this.db.data.sessions[sha(token)]; this.db.save(); } }

  changePassword(userId, oldPw, newPw) {
    const u = this.db.data.users.find((x) => x.id === userId);
    if (!u || !verifyPassword(String(oldPw || ''), u.hash)) throw new Error('Current password is incorrect');
    if (String(newPw || '').length < 8) throw new Error('New password must be at least 8 characters');
    u.hash = hashPassword(newPw);
    this.db.saveNow();
  }

  sessionUser(token) {
    if (!token) return null;
    const s = this.db.data.sessions[sha(token)];
    if (!s || s.exp < Date.now()) return null;
    return this.db.data.users.find((u) => u.id === s.user) || null;
  }

  createApiToken(name) {
    const token = 'hp_' + crypto.randomBytes(24).toString('hex');
    const t = { id: rid(4), name: String(name || 'token').slice(0, 60), hash: sha(token), createdAt: Date.now() };
    this.db.data.tokens.push(t);
    this.db.saveNow();
    return { id: t.id, name: t.name, token };
  }
  verifyBearer(token) {
    if (!token) return false;
    const h = sha(token);
    return this.db.data.tokens.some((t) => t.hash === h);
  }
  listTokens() { return this.db.data.tokens.map((t) => ({ id: t.id, name: t.name, createdAt: t.createdAt })); }
  deleteToken(id) { this.db.data.tokens = this.db.data.tokens.filter((t) => t.id !== id); this.db.saveNow(); }

  static cookies(req) {
    const out = {};
    for (const part of String(req.headers.cookie || '').split(';')) {
      const i = part.indexOf('=');
      if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    }
    return out;
  }
}

module.exports = { Auth };
