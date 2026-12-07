#!/usr/bin/env node
'use strict';
/**
 * HostPad - self-hosted Render-style platform. Zero dependencies.
 * Dashboard + API + reverse proxy + static hosting + process supervisor in one Node process.
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { DB } = require('./lib/db');
const { Auth } = require('./lib/auth');
const { Supervisor } = require('./lib/supervisor');
const { Deployer } = require('./lib/deployer');
const { TEMPLATES } = require('./lib/templates');
const { serveStatic, proxyHttp, proxyUpgrade, page } = require('./lib/serve');
const { rid, slugify, findPort, parseCron } = require('./lib/util');

/* ------------------------------ config ------------------------------ */
const PORT = Number(process.env.PORT || process.env.HOSTPAD_PORT || 8080);
const HOST = process.env.HOSTPAD_HOST || '0.0.0.0';
const BASE = String(process.env.HOSTPAD_BASE_DOMAIN || 'localhost').toLowerCase();
const SCHEME = process.env.HOSTPAD_PUBLIC_SCHEME || 'http';
const PUBLIC_PORT = process.env.HOSTPAD_PUBLIC_PORT !== undefined ? process.env.HOSTPAD_PUBLIC_PORT : (BASE === 'localhost' ? String(PORT) : '');
const MAX_UPLOAD = (Number(process.env.HOSTPAD_MAX_UPLOAD_MB) || 200) * 1024 * 1024;
const DATA = path.resolve(process.env.HOSTPAD_DATA_DIR || path.join(__dirname, 'data'));
const PUBLIC = path.join(__dirname, 'public');
const DIRS = { data: DATA, services: path.join(DATA, 'services'), logs: path.join(DATA, 'logs'), disks: path.join(DATA, 'disks') };
for (const d of Object.values(DIRS)) fs.mkdirSync(d, { recursive: true });

const RESERVED = new Set(['api', 'admin', 'app', 'dashboard', 'www', 'hook', 's']);
const TYPES = ['static', 'web', 'worker', 'cron'];

const db = new DB(path.join(DATA, 'hostpad.json'));
const auth = new Auth(db);

/* --------------------------- core wiring ---------------------------- */
const releaseDir = (svc, rel) => path.join(DIRS.services, svc.id, 'releases', String(rel.n));
const serviceUrl = (svc) => `${SCHEME}://${svc.slug}.${BASE}${PUBLIC_PORT ? ':' + PUBLIC_PORT : ''}`;

function serviceEnv(svc, dir, runtime = true, cron = false) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('HOSTPAD_') && k !== 'PORT') env[k] = v;
  Object.assign(env, svc.env || {});
  const disk = path.join(DIRS.disks, svc.id);
  fs.mkdirSync(disk, { recursive: true });
  Object.assign(env, {
    HOSTPAD: 'true', HOSTPAD_SERVICE_ID: svc.id, HOSTPAD_SERVICE_NAME: svc.name,
    HOSTPAD_DATA_DIR: disk, HOSTPAD_EXTERNAL_URL: serviceUrl(svc), PYTHONUNBUFFERED: '1',
  });
  if (runtime || cron) {
    if (!env.NODE_ENV) env.NODE_ENV = 'production';
    if (svc.type === 'web') env.PORT = String(svc.port);
  }
  const venv = path.join(dir, '.venv', 'bin');
  if (fs.existsSync(venv)) { env.PATH = venv + path.delimiter + (env.PATH || ''); env.VIRTUAL_ENV = path.join(dir, '.venv'); }
  return env;
}

const sup = new Supervisor({ db, dirs: DIRS, serviceEnv, releaseDir });
const deployer = new Deployer({ db, sup, dirs: DIRS, serviceEnv, releaseDir });

function view(svc) {
  const cur = svc.releases.find((r) => r.id === svc.currentRelease);
  return {
    ...svc,
    runtime: sup.status(svc),
    deploying: deployer.isBusy(svc.id),
    url: serviceUrl(svc),
    pathUrl: `/s/${svc.slug}/`,
    current: cur ? { id: cur.id, n: cur.n, start: cur.start, build: cur.build, publish: cur.publish, createdAt: cur.createdAt } : null,
  };
}

/* ------------------------------ helpers ----------------------------- */
const json = (res, status, obj) => {
  const b = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(b) });
  res.end(b);
};
const fail = (status, message) => Object.assign(new Error(message), { status });

function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', (c) => {
      n += c.length;
      if (n > limit) { reject(fail(413, `Upload too large (limit ${Math.round(limit / 1048576)} MB)`)); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req) {
  const b = await readRaw(req, 2 * 1024 * 1024);
  if (!b.length) return {};
  try { return JSON.parse(b.toString('utf8')); } catch (_) { throw fail(400, 'Invalid JSON body'); }
}

function cleanEnv(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw fail(400, 'env must be an object');
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw fail(400, 'Invalid variable name: ' + k);
    if (k.startsWith('HOSTPAD_')) throw fail(400, 'The HOSTPAD_ prefix is reserved');
    out[k] = String(v).slice(0, 20000);
  }
  if (Object.keys(out).length > 200) throw fail(400, 'Too many variables (max 200)');
  return out;
}
function cleanDir(d) {
  d = String(d || '').trim().replace(/^\.?[\\/]+/, '');
  if (!d || d === '.') return '';
  if (d.split(/[\\/]/).includes('..') || path.isAbsolute(d)) throw fail(400, 'Publish directory must be a relative path inside the project');
  return d;
}
function cleanDomains(list) {
  if (!Array.isArray(list)) throw fail(400, 'domains must be a list');
  const out = [];
  for (let d of list) {
    d = String(d).trim().toLowerCase();
    if (!d) continue;
    if (!/^(?=.{4,253}$)([a-z0-9-]+\.)+[a-z]{2,}$/.test(d)) throw fail(400, 'Invalid domain: ' + d);
    if (db.data.services.some((s) => s.domains && s.domains.includes(d) && !(list.__self && s.id === list.__self))) throw fail(409, d + ' is already used by another service');
    out.push(d);
  }
  return out;
}
function uniqueSlug(name) {
  let base = slugify(name) || 'service';
  if (RESERVED.has(base)) base += '-app';
  let slug = base, i = 2;
  while (db.serviceBySlug(slug)) slug = `${base}-${i++}`;
  return slug;
}
function safeIn(base, p) {
  const f = path.resolve(base, '.' + path.sep + String(p || ''));
  if (f !== base && !f.startsWith(base + path.sep)) throw fail(400, 'Invalid path');
  return f;
}
const getSvc = (id) => { const s = db.service(id); if (!s) throw fail(404, 'Service not found'); return s; };
const currentDir = (svc) => {
  const rel = svc.releases.find((r) => r.id === svc.currentRelease);
  if (!rel) throw fail(400, 'Nothing deployed yet');
  return releaseDir(svc, rel);
};

/* ------------------------------- routes ----------------------------- */
const routes = [];
const route = (method, pattern, handler, opts = {}) =>
  routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), handler, ...opts });

route('GET', '/api/state', (c) => ({
  setupNeeded: !auth.hasUsers(), authed: !!c.user, user: c.user ? c.user.username : null,
  baseDomain: BASE, publicPort: PUBLIC_PORT, scheme: SCHEME, version: '1.0.0',
  templates: Object.entries(TEMPLATES).map(([id, t]) => ({ id, title: t.title, type: t.type, desc: t.desc })),
}), { public: true });

route('POST', '/api/setup', (c) => {
  if (auth.hasUsers()) throw fail(403, 'Already set up');
  auth.createUser(c.body.username, c.body.password);
  return loginReply(c, c.body.username, c.body.password);
}, { public: true });

route('POST', '/api/login', (c) => loginReply(c, c.body.username, c.body.password), { public: true });

function loginReply(c, u, p) {
  const token = auth.login(u, p, c.ip);
  c.res.setHeader('set-cookie', `hp_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${30 * 86400}${SCHEME === 'https' ? '; Secure' : ''}`);
  return { ok: true };
}
route('POST', '/api/logout', (c) => {
  auth.logout(c.token);
  c.res.setHeader('set-cookie', 'hp_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  return { ok: true };
}, { public: true });

route('POST', '/api/password', (c) => { auth.changePassword(c.user.id, c.body.current, c.body.next); return { ok: true }; });
route('GET', '/api/tokens', () => auth.listTokens());
route('POST', '/api/tokens', (c) => auth.createApiToken(c.body.name));
route('DELETE', '/api/tokens/:id', (c) => { auth.deleteToken(c.params.id); return { ok: true }; });

route('GET', '/api/system', () => {
  const svcs = db.data.services.map((s) => sup.status(s).status);
  return {
    hostname: os.hostname(), platform: `${os.type()} ${os.release()}`, node: process.version,
    uptimeSec: Math.round(os.uptime()), hostpadUptimeSec: Math.round(process.uptime()),
    load: os.loadavg(), mem: { total: os.totalmem(), free: os.freemem() }, cpus: os.cpus().length,
    services: svcs.length, running: svcs.filter((s) => ['running', 'live', 'scheduled'].includes(s)).length,
  };
});

route('GET', '/api/services', () => db.data.services.map(view));

route('POST', '/api/services', async (c) => {
  const b = c.body;
  const name = String(b.name || '').trim();
  if (name.length < 2 || name.length > 40) throw fail(400, 'Name must be 2-40 characters');
  let type = b.type;
  const tpl = b.template ? TEMPLATES[b.template] : null;
  if (b.template && !tpl) throw fail(400, 'Unknown template');
  if (tpl) type = tpl.type;
  if (!TYPES.includes(type)) throw fail(400, 'Type must be one of: ' + TYPES.join(', '));
  const svc = {
    id: rid(5), name, slug: uniqueSlug(name), type,
    source: b.repo ? { kind: 'git', repo: String(b.repo).trim(), branch: String(b.branch || '').trim() } : { kind: 'upload' },
    buildCommand: String(b.buildCommand || '').trim(), startCommand: String(b.startCommand || '').trim(),
    publishDir: cleanDir(b.publishDir), spa: !!b.spa, env: b.env ? cleanEnv(b.env) : {},
    autoRestart: true, autoDeploy: true, domains: [], cron: type === 'cron' ? String(b.cron || '0 * * * *').trim() : '',
    timeoutSec: 3600, hookToken: rid(16), desired: 'running', createdAt: Date.now(), currentRelease: null, releases: [], releaseSeq: 0,
  };
  if (type === 'cron') { try { parseCron(svc.cron); } catch (e) { throw fail(400, e.message); } }
  if (type === 'web') {
    const taken = new Set(db.data.services.map((s) => s.port).filter(Boolean));
    svc.port = await findPort(21000, 29000, taken);
  }
  db.data.services.push(svc);
  db.saveNow();
  let release = null;
  if (tpl) release = deployer.begin(svc, { kind: 'template', name: b.template }, 'Starter template').release;
  else if (svc.source.kind === 'git') release = deployer.begin(svc, { kind: 'git', repo: svc.source.repo, branch: svc.source.branch }, 'Initial deploy').release;
  return { service: view(svc), release };
}, { status: 201 });

route('GET', '/api/services/:id', (c) => view(getSvc(c.params.id)));

route('PATCH', '/api/services/:id', async (c) => {
  const svc = getSvc(c.params.id), b = c.body;
  let restart = false;
  if (b.name !== undefined) { const n = String(b.name).trim(); if (n.length < 2 || n.length > 40) throw fail(400, 'Name must be 2-40 characters'); svc.name = n; }
  if (b.buildCommand !== undefined) svc.buildCommand = String(b.buildCommand).trim();
  if (b.startCommand !== undefined) { const v = String(b.startCommand).trim(); restart = restart || v !== svc.startCommand; svc.startCommand = v; }
  if (b.publishDir !== undefined) svc.publishDir = cleanDir(b.publishDir);
  if (b.spa !== undefined) svc.spa = !!b.spa;
  if (b.autoRestart !== undefined) svc.autoRestart = !!b.autoRestart;
  if (b.autoDeploy !== undefined) svc.autoDeploy = !!b.autoDeploy;
  if (b.timeoutSec !== undefined) svc.timeoutSec = Math.min(86400, Math.max(10, Number(b.timeoutSec) || 3600));
  if (b.cron !== undefined) { try { parseCron(b.cron); } catch (e) { throw fail(400, e.message); } svc.cron = String(b.cron).trim(); }
  if (b.domains !== undefined) { const l = b.domains.slice ? b.domains.slice() : b.domains; l.__self = svc.id; svc.domains = cleanDomains(l); }
  if (b.env !== undefined) { svc.env = cleanEnv(b.env); restart = true; }
  if (b.repo !== undefined) svc.source = b.repo ? { kind: 'git', repo: String(b.repo).trim(), branch: String(b.branch || '').trim() } : { kind: 'upload' };
  db.saveNow();
  if (restart && (svc.type === 'web' || svc.type === 'worker') && svc.desired === 'running' && svc.currentRelease) await sup.restart(svc);
  return view(svc);
});

route('DELETE', '/api/services/:id', async (c) => {
  const svc = getSvc(c.params.id);
  if (deployer.isBusy(svc.id)) throw fail(409, 'A deploy is in progress');
  await sup.stop(svc);
  db.data.services = db.data.services.filter((s) => s.id !== svc.id);
  db.saveNow();
  for (const p of [path.join(DIRS.services, svc.id), path.join(DIRS.disks, svc.id), path.join(DIRS.logs, svc.id + '.log')]) fs.rmSync(p, { recursive: true, force: true });
  sup.rings.delete(svc.id); sup.procs.delete(svc.id); sup.buffers.delete(svc.id);
  return { ok: true };
});

route('POST', '/api/services/:id/start', async (c) => { const s = getSvc(c.params.id); await sup.start(s); return view(s); });
route('POST', '/api/services/:id/stop', async (c) => { const s = getSvc(c.params.id); await sup.stop(s); return view(s); });
route('POST', '/api/services/:id/restart', async (c) => { const s = getSvc(c.params.id); await sup.restart(s); return view(s); });
route('POST', '/api/services/:id/run', async (c) => {
  const s = getSvc(c.params.id);
  if (s.type !== 'cron') throw fail(400, 'Only cron jobs can be run manually');
  await sup.runNow(s); return { ok: true };
});

route('POST', '/api/services/:id/deploy', (c) => {
  const svc = getSvc(c.params.id), b = c.body;
  if (b.repo) { svc.source = { kind: 'git', repo: String(b.repo).trim(), branch: String(b.branch || '').trim() }; db.save(); }
  const source = svc.source.kind === 'git' ? { kind: 'git', repo: svc.source.repo, branch: svc.source.branch } : { kind: 'redeploy' };
  return { release: deployer.begin(svc, source, b.note || 'Manual deploy').release };
}, { status: 202 });

route('PUT', '/api/services/:id/deploy-zip', async (c) => {
  const svc = getSvc(c.params.id);
  if (deployer.isBusy(svc.id)) throw fail(409, 'A deploy is already in progress for this service');
  const buf = await readRaw(c.req, MAX_UPLOAD);
  if (buf.length < 22) throw fail(400, 'Empty or invalid zip upload');
  svc.source = { kind: 'upload' };
  return { release: deployer.begin(svc, { kind: 'zip', buffer: buf }, c.query.get('note') || 'Zip upload').release };
}, { status: 202, raw: true });

route('POST', '/api/services/:id/rollback', async (c) => {
  const svc = getSvc(c.params.id);
  await deployer.rollback(svc, c.body.releaseId);
  return view(svc);
});

route('GET', '/api/services/:id/logs', (c) => {
  getSvc(c.params.id);
  const ring = sup.ring(c.params.id);
  return { entries: ring.since(Number(c.query.get('since')) || 0, Number(c.query.get('limit')) || 1500), last: ring.seq };
});

route('GET', '/api/services/:id/logs/stream', (c) => {
  const svc = getSvc(c.params.id), { req, res } = c;
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  const ring = sup.ring(svc.id);
  let last = Number(c.query.get('since')) || 0;
  const send = (e) => { if (e.n > last) { last = e.n; res.write(`data: ${JSON.stringify(e)}\n\n`); } };
  ring.since(last, 800).forEach(send);
  const onLog = (id, entries) => { if (id === svc.id) entries.forEach(send); };
  sup.on('log', onLog);
  const ping = setInterval(() => res.write(': ping\n\n'), 20000);
  req.on('close', () => { clearInterval(ping); sup.off('log', onLog); });
  return undefined;
}, { raw: true, stream: true });

route('GET', '/api/services/:id/metrics', (c) => sup.metrics(getSvc(c.params.id)));

/* ---- file browser / quick editor (operates on the live release) ---- */
const SKIP = new Set(['node_modules', '.git', '.venv', '__pycache__']);
route('GET', '/api/services/:id/files', (c) => {
  const base = currentDir(getSvc(c.params.id)), out = [];
  (function walk(dir, depth) {
    if (out.length > 1500 || depth > 6) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (SKIP.has(e.name)) continue;
      const full = path.join(dir, e.name), rel = path.relative(base, full).split(path.sep).join('/');
      if (e.isDirectory()) { out.push({ path: rel, dir: true }); walk(full, depth + 1); }
      else if (e.isFile()) out.push({ path: rel, size: fs.statSync(full).size });
    }
  })(base, 0);
  return out;
});
route('GET', '/api/services/:id/file', (c) => {
  const f = safeIn(currentDir(getSvc(c.params.id)), c.query.get('path'));
  const st = fs.statSync(f);
  if (!st.isFile()) throw fail(400, 'Not a file');
  if (st.size > 512 * 1024) throw fail(413, 'File too large to edit here (limit 512 KB)');
  const buf = fs.readFileSync(f);
  if (buf.includes(0)) throw fail(415, 'Binary file');
  return { path: c.query.get('path'), content: buf.toString('utf8') };
});
route('PUT', '/api/services/:id/file', (c) => {
  const f = safeIn(currentDir(getSvc(c.params.id)), c.body.path);
  if (typeof c.body.content !== 'string' || c.body.content.length > 2 * 1024 * 1024) throw fail(400, 'Invalid content');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, c.body.content);
  return { ok: true };
});

/* ---- deploy webhook (GitHub/GitLab "push" events) ---- */
route('POST', '/hook/:token', (c) => {
  const svc = db.data.services.find((s) => s.hookToken === c.params.token);
  if (!svc || svc.source.kind !== 'git' || svc.autoDeploy === false) throw fail(404, 'Unknown hook');
  return { release: deployer.begin(svc, { kind: 'git', repo: svc.source.repo, branch: svc.source.branch }, 'Webhook').release };
}, { public: true, hook: true, status: 202 });

route('GET', '/healthz', () => ({ ok: true }), { public: true });

/* ---------------------------- request flow --------------------------- */
const hostOf = (req) => String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');

function resolveService(req) {
  const host = hostOf(req);
  const byDomain = db.serviceByDomain(host);
  if (byDomain) return { svc: byDomain, prefix: '' };
  if (host.endsWith('.' + BASE)) {
    const slug = host.slice(0, -(BASE.length + 1));
    const svc = db.serviceBySlug(slug);
    return svc ? { svc, prefix: '' } : { missing: slug };
  }
  const m = /^\/s\/([a-z0-9-]+)(?=\/|\?|$)/.exec(req.url);
  if (m) { const svc = db.serviceBySlug(m[1]); if (svc) return { svc, prefix: m[0] }; }
  return null;
}

function serveService(r, req, res) {
  if (r.missing) return page(res, 404, 'No such service', `Nothing is hosted at "${r.missing}.${BASE}".`);
  const svc = r.svc;
  if (r.prefix) {
    const rest = req.url.slice(r.prefix.length);
    if (rest === '' ) { res.writeHead(301, { location: r.prefix + '/' }); return res.end(); }
    req.url = rest.startsWith('/') ? rest : '/' + rest;
  }
  if (svc.desired === 'stopped') return page(res, 503, 'Service stopped', 'This service is currently stopped.');
  const rel = svc.releases.find((x) => x.id === svc.currentRelease);
  if (!rel) return page(res, 404, 'Not deployed yet', 'This service has no successful deploy yet.');
  if (svc.type === 'static') return serveStatic(req, res, path.join(releaseDir(svc, rel), rel.publish || '.'), { spa: svc.spa });
  if (svc.type === 'web') return proxyHttp(req, res, svc.port, { publicProto: SCHEME });
  return page(res, 404, 'No public URL', 'Workers and cron jobs do not serve web traffic.');
}

const SEC_HEADERS = {
  'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin',
  'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
};

async function dashboard(req, res) {
  const url = new URL(req.url, 'http://x');
  const pathname = url.pathname;
  const ip = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  const cookies = Auth.cookies(req);
  const bearer = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  const token = cookies.hp_session;
  const user = auth.sessionUser(token);
  const apiAuthed = !!user || (bearer && auth.verifyBearer(bearer[1]));

  const isApi = pathname.startsWith('/api/') || pathname.startsWith('/hook/') || pathname === '/healthz';
  if (!isApi) {
    for (const [k, v] of Object.entries(SEC_HEADERS)) res.setHeader(k, v);
    return serveStatic(req, res, PUBLIC, { cache: 'no-cache' });
  }

  for (const r of routes) {
    if (r.method !== req.method) continue;
    const m = r.re.exec(pathname);
    if (!m) continue;
    try {
      if (!r.public && !apiAuthed) throw fail(401, 'Not signed in');
      // CSRF: cookie-authenticated writes must carry a header cross-site forms/fetches cannot set
      if (!['GET', 'HEAD'].includes(req.method) && !r.hook && !(bearer && !user) && req.headers['x-requested-with'] !== 'hostpad') throw fail(403, 'Missing X-Requested-With header');
      const c = { req, res, ip, user, token, params: m.groups || {}, query: url.searchParams, body: {} };
      if (!r.raw && !['GET', 'HEAD', 'DELETE'].includes(req.method)) c.body = await readJson(req);
      if (r.raw && !r.stream && req.method === 'POST') c.body = await readJson(req);
      const out = await r.handler(c);
      if (r.stream) return;
      return json(res, r.status || 200, out === undefined ? { ok: true } : out);
    } catch (e) {
      const status = e.status || (e.constructor === Error ? 400 : 500);
      if (status === 500) console.error('[error]', req.method, pathname, e);
      if (res.headersSent) return res.end();
      return json(res, status, { error: e.message || 'Server error' });
    }
  }
  return json(res, 404, { error: 'Not found' });
}

const server = http.createServer((req, res) => {
  try {
    const r = resolveService(req);
    if (r) return serveService(r, req, res);
    dashboard(req, res).catch((e) => { console.error(e); if (!res.headersSent) json(res, 500, { error: 'Server error' }); });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) page(res, 500, 'Server error', 'Something went wrong.');
  }
});
server.on('upgrade', (req, socket, head) => {
  const r = resolveService(req);
  if (!r || !r.svc || r.svc.type !== 'web' || r.svc.desired === 'stopped') return socket.destroy();
  if (r.prefix) req.url = req.url.slice(r.prefix.length) || '/';
  proxyUpgrade(req, socket, head, r.svc.port);
});
server.keepAliveTimeout = 65000;

/* ------------------------------ startup ------------------------------ */
async function main() {
  const u = process.env.HOSTPAD_ADMIN_USER, p = process.env.HOSTPAD_ADMIN_PASSWORD;
  if (!auth.hasUsers() && u && p) { auth.createUser(u, p); console.log(`[setup] Admin user "${u}" created from environment`); }

  // make sure every web service has a free port (ports are re-checked on boot)
  const taken = new Set();
  for (const s of db.data.services) {
    if (s.type !== 'web') continue;
    const { isPortFree } = require('./lib/util');
    if (!s.port || taken.has(s.port) || !(await isPortFree(s.port))) { s.port = await findPort(21000, 29000, taken); db.save(); }
    taken.add(s.port);
  }
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(PORT, HOST, resolve); });
  await sup.bootAll();
  console.log(`\n  HostPad is running\n  Dashboard : http://localhost:${PORT}\n  Services  : ${SCHEME}://<name>.${BASE}${PUBLIC_PORT ? ':' + PUBLIC_PORT : ''}   (or /s/<name>/)\n  Data dir  : ${DATA}\n  ${auth.hasUsers() ? 'Sign in with your admin account.' : 'Open the dashboard to create your admin account.'}\n`);
}

let closing = false;
async function shutdown(sig) {
  if (closing) return;
  closing = true;
  console.log(`\n[${sig}] shutting down, stopping services...`);
  server.close();
  await sup.shutdown();
  db.saveNow();
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('exit', () => sup.killAllSync());
process.on('uncaughtException', (e) => console.error('[uncaught]', e));
process.on('unhandledRejection', (e) => console.error('[unhandled]', e));

main().catch((e) => { console.error('Fatal:', e.message); process.exit(1); });
