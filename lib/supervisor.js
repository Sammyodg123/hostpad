'use strict';
const { spawn } = require('child_process');
const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const { Ring, parseCron, cronMatches } = require('./util');

const IS_WIN = process.platform === 'win32';

function killGroup(pid, sig) {
  try {
    if (IS_WIN) process.kill(pid, sig);
    else process.kill(-pid, sig);
  } catch (_) { /* already gone */ }
}

class Supervisor extends EventEmitter {
  /**
   * ctx: { db, dirs:{logs, services}, serviceEnv(svc, releaseDir) -> env, releaseDir(svc, rel) -> path }
   */
  constructor(ctx) {
    super();
    this.ctx = ctx;
    this.procs = new Map(); // serviceId -> runtime state
    this.rings = new Map();
    this.buffers = new Map(); // serviceId -> pending file lines
    this.flushTimer = setInterval(() => this.flush(), 700);
    this.flushTimer.unref();
    this.lastMinute = -1;
    this.cronTimer = setInterval(() => this.cronTick(), 15000);
    this.cronTimer.unref();
    this.shuttingDown = false;
  }

  /* ------------------------------ logs ------------------------------ */
  logFile(id) { return path.join(this.ctx.dirs.logs, id + '.log'); }

  ring(id) {
    let r = this.rings.get(id);
    if (r) return r;
    r = new Ring(3000);
    this.rings.set(id, r);
    // restore the tail of the previous session
    try {
      const f = this.logFile(id);
      const st = fs.statSync(f);
      const take = 256 * 1024;
      const fd = fs.openSync(f, 'r');
      const len = Math.min(st.size, take);
      const b = Buffer.alloc(len);
      fs.readSync(fd, b, 0, len, st.size - len);
      fs.closeSync(fd);
      const lines = b.toString('utf8').split('\n');
      if (st.size > len) lines.shift();
      for (const ln of lines.slice(-1500)) {
        const m = /^(\d+)\t(\w+)\t(.*)$/.exec(ln);
        if (m) r.push(m[2], m[3], Number(m[1]));
      }
      if (st.size > 8 * 1024 * 1024) { // rotate big files
        fs.writeFileSync(f, lines.slice(-1500).join('\n') + '\n');
      }
    } catch (_) { /* no previous log */ }
    return r;
  }

  log(id, stream, text) {
    const ring = this.ring(id);
    const lines = String(text).replace(/\r/g, '').split('\n');
    const out = [];
    for (const raw of lines) {
      if (raw === '') continue;
      const line = raw.length > 6000 ? raw.slice(0, 6000) + ' …[truncated]' : raw;
      const e = ring.push(stream, line);
      out.push(e);
      let buf = this.buffers.get(id);
      if (!buf) { buf = []; this.buffers.set(id, buf); }
      buf.push(`${e.t}\t${stream}\t${line}\n`);
    }
    if (out.length) this.emit('log', id, out);
  }

  flush() {
    for (const [id, buf] of this.buffers) {
      if (!buf.length) continue;
      const data = buf.join('');
      buf.length = 0;
      fs.appendFile(this.logFile(id), data, () => {});
    }
  }

  /** Line-splitting stream handler that survives chunk boundaries. */
  pipeLines(id, stream, readable) {
    let rest = '';
    readable.setEncoding('utf8');
    readable.on('data', (chunk) => {
      rest += chunk;
      const i = rest.lastIndexOf('\n');
      if (i >= 0) { this.log(id, stream, rest.slice(0, i)); rest = rest.slice(i + 1); }
      if (rest.length > 20000) { this.log(id, stream, rest); rest = ''; }
    });
    readable.on('end', () => { if (rest) { this.log(id, stream, rest); rest = ''; } });
  }

  /* ----------------------------- status ----------------------------- */
  state(id) {
    let s = this.procs.get(id);
    if (!s) { s = { status: 'stopped', child: null, pid: null, restarts: 0, startedAt: null, timer: null, stopping: false }; this.procs.set(id, s); }
    return s;
  }

  status(svc) {
    if (svc.type === 'static') return { status: svc.desired === 'stopped' ? 'stopped' : (svc.currentRelease ? 'live' : 'empty') };
    const s = this.state(svc.id);
    if (svc.type === 'cron') {
      return {
        status: s.cronRunning ? 'running' : (svc.desired === 'stopped' ? 'stopped' : (svc.currentRelease ? 'scheduled' : 'empty')),
        lastRun: svc.lastRun || null,
      };
    }
    let status = s.status;
    if (status === 'stopped' && !svc.currentRelease) status = 'empty';
    return { status, pid: s.pid, restarts: s.restarts, startedAt: s.startedAt, nextRestartAt: s.nextRestartAt || null, lastExit: s.lastExit || null };
  }

  /* ------------------------- start / stop --------------------------- */
  async start(svc) {
    if (svc.type === 'static') { svc.desired = 'running'; this.ctx.db.save(); return; }
    const rel = svc.releases.find((r) => r.id === svc.currentRelease);
    if (!rel) throw new Error('Nothing deployed yet - deploy first');
    svc.desired = 'running';
    this.ctx.db.save();
    if (svc.type === 'cron') return;
    const s = this.state(svc.id);
    if (s.child) return;
    clearTimeout(s.timer);
    s.restarts = 0;
    this._spawn(svc, rel);
  }

  stop(svc) {
    svc.desired = 'stopped';
    this.ctx.db.save();
    return this._halt(svc.id);
  }

  async restart(svc) {
    await this._halt(svc.id);
    await this.start(svc);
  }

  /** Stop without changing the desired state (used around deploys). */
  _halt(id) {
    const s = this.state(id);
    clearTimeout(s.timer);
    s.nextRestartAt = null;
    if (!s.child) { s.status = 'stopped'; return Promise.resolve(); }
    return new Promise((resolve) => {
      s.stopping = true;
      const child = s.child;
      const force = setTimeout(() => killGroup(child.pid, 'SIGKILL'), 10000);
      child.once('exit', () => { clearTimeout(force); resolve(); });
      killGroup(child.pid, 'SIGTERM');
    });
  }

  /** Stop the process around a deploy; restart afterwards only if it was meant to run. */
  async haltForDeploy(svc) { await this._halt(svc.id); }

  _spawn(svc, rel) {
    const s = this.state(svc.id);
    const dir = this.ctx.releaseDir(svc, rel);
    const cmd = (svc.startCommand && svc.startCommand.trim()) || rel.start;
    if (!cmd) { s.status = 'failed'; this.log(svc.id, 'system', 'No start command configured. Set one in Settings.'); return; }
    if (!fs.existsSync(dir)) { s.status = 'failed'; this.log(svc.id, 'system', 'Release directory is missing; redeploy.'); return; }

    const env = this.ctx.serviceEnv(svc, dir, true);
    this.log(svc.id, 'system', `Starting: ${cmd}`);
    let child;
    try {
      child = spawn(cmd, { shell: true, cwd: dir, env, detached: !IS_WIN, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      s.status = 'failed';
      this.log(svc.id, 'system', 'Could not start: ' + e.message);
      return;
    }
    s.child = child; s.pid = child.pid; s.startedAt = Date.now(); s.status = 'running'; s.stopping = false; s.nextRestartAt = null;
    this.pipeLines(svc.id, 'stdout', child.stdout);
    this.pipeLines(svc.id, 'stderr', child.stderr);
    child.on('error', (e) => this.log(svc.id, 'system', 'Process error: ' + e.message));
    child.on('exit', (code, sig) => {
      const ranFor = Date.now() - (s.startedAt || Date.now());
      killGroup(child.pid, 'SIGKILL'); // reap stragglers from the process group
      s.child = null; s.pid = null;
      s.lastExit = { code, signal: sig, at: Date.now() };
      if (s.stopping || this.shuttingDown) { s.stopping = false; s.status = 'stopped'; this.log(svc.id, 'system', 'Stopped.'); return; }
      this.log(svc.id, 'system', `Exited (${sig ? 'signal ' + sig : 'code ' + code}) after ${(ranFor / 1000).toFixed(1)}s`);
      const live = this.ctx.db.service(svc.id);
      if (!live || live.desired !== 'running' || live.autoRestart === false) { s.status = code === 0 ? 'exited' : 'crashed'; return; }
      if (ranFor > 60000) s.restarts = 0;
      const delay = Math.min(30000, 1000 * 2 ** Math.min(s.restarts, 5));
      s.restarts++;
      s.status = 'restarting';
      s.nextRestartAt = Date.now() + delay;
      this.log(svc.id, 'system', `Restarting in ${Math.round(delay / 1000)}s (attempt ${s.restarts})`);
      s.timer = setTimeout(() => {
        const cur = this.ctx.db.service(svc.id);
        if (!cur || cur.desired !== 'running') return;
        const r = cur.releases.find((x) => x.id === cur.currentRelease);
        if (r) this._spawn(cur, r);
      }, delay);
    });
  }

  /* ----------------------------- cron ------------------------------- */
  cronTick() {
    const now = new Date();
    const minute = Math.floor(now.getTime() / 60000);
    if (minute === this.lastMinute) return;
    this.lastMinute = minute;
    for (const svc of this.ctx.db.data.services) {
      if (svc.type !== 'cron' || svc.desired === 'stopped' || !svc.currentRelease) continue;
      try {
        if (cronMatches(parseCron(svc.cron), now)) this.runNow(svc).catch(() => {});
      } catch (_) { /* invalid cron is reported at save time */ }
    }
  }

  async runNow(svc) {
    const s = this.state(svc.id);
    if (s.cronRunning) throw new Error('A run is already in progress');
    const rel = svc.releases.find((r) => r.id === svc.currentRelease);
    if (!rel) throw new Error('Nothing deployed yet');
    const cmd = (svc.startCommand && svc.startCommand.trim()) || rel.start;
    if (!cmd) throw new Error('No command configured');
    const dir = this.ctx.releaseDir(svc, rel);
    s.cronRunning = true;
    const started = Date.now();
    this.log(svc.id, 'system', `Cron run started: ${cmd}`);
    const child = spawn(cmd, { shell: true, cwd: dir, env: this.ctx.serviceEnv(svc, dir, false, true), detached: !IS_WIN, stdio: ['ignore', 'pipe', 'pipe'] });
    this.pipeLines(svc.id, 'stdout', child.stdout);
    this.pipeLines(svc.id, 'stderr', child.stderr);
    const limit = Math.max(10, Number(svc.timeoutSec) || 3600) * 1000;
    const killer = setTimeout(() => { this.log(svc.id, 'system', 'Run timed out, killing.'); killGroup(child.pid, 'SIGKILL'); }, limit);
    s.cronChild = child;
    child.on('error', (e) => this.log(svc.id, 'system', 'Process error: ' + e.message));
    child.on('exit', (code, sig) => {
      clearTimeout(killer);
      killGroup(child.pid, 'SIGKILL');
      s.cronRunning = false; s.cronChild = null;
      svc.lastRun = { at: started, code: code === null ? -1 : code, signal: sig || null, durationMs: Date.now() - started };
      this.ctx.db.save();
      this.log(svc.id, 'system', `Cron run finished (${sig ? 'signal ' + sig : 'exit ' + code}) in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    });
    return { started };
  }

  /* ---------------------------- metrics ----------------------------- */
  /** Sum CPU ticks + RSS across the service's process group (Linux only). */
  metrics(svc) {
    const s = this.state(svc.id);
    if (!s.pid || process.platform !== 'linux') return { pid: s.pid || null };
    let rss = 0, ticks = 0, procs = 0;
    const page = 4096;
    try {
      for (const d of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(d)) continue;
        let stat;
        try { stat = fs.readFileSync(`/proc/${d}/stat`, 'utf8'); } catch (_) { continue; }
        const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        // f[0]=state f[1]=ppid f[2]=pgrp ... f[11]=utime f[12]=stime f[21]=rss
        if (Number(f[2]) !== s.pid) continue;
        procs++;
        ticks += Number(f[11]) + Number(f[12]);
        rss += Number(f[21]) * page;
      }
    } catch (_) { /* ignore */ }
    const now = Date.now();
    let cpu = null;
    if (s.lastSample && now > s.lastSample.at) {
      const dt = (now - s.lastSample.at) / 1000;
      cpu = Math.max(0, ((ticks - s.lastSample.ticks) / 100 / dt) * 100);
    }
    s.lastSample = { at: now, ticks };
    return { pid: s.pid, rss, cpu, procs, uptimeSec: Math.round((now - s.startedAt) / 1000) };
  }

  /* --------------------------- lifecycle ---------------------------- */
  async bootAll() {
    for (const svc of this.ctx.db.data.services) {
      if (svc.desired === 'running' && (svc.type === 'web' || svc.type === 'worker') && svc.currentRelease) {
        try { await this.start(svc); } catch (e) { this.log(svc.id, 'system', 'Boot start failed: ' + e.message); }
      }
    }
  }

  async shutdown() {
    this.shuttingDown = true;
    const all = [];
    for (const [id, s] of this.procs) {
      clearTimeout(s.timer);
      if (s.cronChild) killGroup(s.cronChild.pid, 'SIGTERM');
      if (s.child) all.push(this._halt(id));
    }
    await Promise.race([Promise.all(all), new Promise((r) => setTimeout(r, 12000))]);
    this.flush();
  }

  killAllSync() {
    for (const s of this.procs.values()) {
      if (s.child) killGroup(s.child.pid, 'SIGKILL');
      if (s.cronChild) killGroup(s.cronChild.pid, 'SIGKILL');
    }
  }
}

module.exports = { Supervisor, killGroup };
