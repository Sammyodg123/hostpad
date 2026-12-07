'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { extractZip } = require('./zip');
const { TEMPLATES, DEFAULT_START } = require('./templates');
const { rid } = require('./util');
const { killGroup } = require('./supervisor');

const IS_WIN = process.platform === 'win32';
const KEEP_RELEASES = 5;
const NODE_ENTRIES = ['server.js', 'index.js', 'app.js', 'bot.js', 'main.js', 'worker.js', 'job.js'];
const PY_ENTRIES = ['main.py', 'app.py', 'bot.py', 'server.py', 'run.py', 'worker.py', 'job.py'];

const firstExisting = (dir, list) => list.find((f) => fs.existsSync(path.join(dir, f)));
const redact = (s) => String(s).replace(/(\/\/)[^/@\s]+@/g, '$1***@');

/** Look at a project folder and work out sensible build/start/publish defaults. */
function detect(dir, svc) {
  const has = (f) => fs.existsSync(path.join(dir, f));
  const out = { runtime: 'custom', build: '', start: '', publish: '' };
  let pkg = null;
  if (has('package.json')) {
    try { pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); } catch (_) { /* ignore */ }
  }
  if (pkg) {
    out.runtime = 'node';
    const deps = Object.keys(pkg.dependencies || {}).length + Object.keys(pkg.devDependencies || {}).length;
    const parts = [];
    if (deps) parts.push('npm install --no-audit --no-fund');
    if (svc.type === 'static' && pkg.scripts && pkg.scripts.build) parts.push('npm run build');
    out.build = parts.join(' && ');
    if (pkg.scripts && pkg.scripts.start) out.start = 'npm start';
    else {
      const main = pkg.main && has(pkg.main) ? pkg.main : firstExisting(dir, NODE_ENTRIES);
      if (main) out.start = 'node ' + main;
    }
  } else if (has('requirements.txt') || firstExisting(dir, PY_ENTRIES)) {
    out.runtime = 'python';
    if (has('requirements.txt')) {
      const real = fs.readFileSync(path.join(dir, 'requirements.txt'), 'utf8').split('\n').some((l) => l.trim() && !l.trim().startsWith('#'));
      if (real) out.build = 'python3 -m venv .venv && .venv/bin/pip install -r requirements.txt';
    }
    const py = firstExisting(dir, PY_ENTRIES);
    if (py) out.start = 'python3 ' + py;
  } else if (has('start.sh')) {
    out.start = 'sh start.sh';
  }
  if (has('Procfile')) {
    for (const line of fs.readFileSync(path.join(dir, 'Procfile'), 'utf8').split('\n')) {
      const m = /^(\w+):\s*(.+)$/.exec(line.trim());
      if (m && ((m[1] === 'web' && svc.type === 'web') || (m[1] === 'worker' && svc.type === 'worker'))) out.start = m[2];
    }
  }
  return out;
}

function resolvePublish(dir, wanted) {
  if (wanted) return wanted;
  for (const c of ['dist', 'build', 'public', 'out', '_site']) {
    if (fs.existsSync(path.join(dir, c, 'index.html'))) return c;
  }
  return '.';
}

class Deployer {
  constructor(ctx) {
    this.ctx = ctx; // { db, sup, dirs, serviceEnv, releaseDir }
    this.locks = new Set();
  }

  isBusy(id) { return this.locks.has(id); }

  /** Run a process and stream its output into the service log as "build". */
  run(svc, command, args, { cwd, env, timeoutMs = 20 * 60 * 1000 }) {
    const sup = this.ctx.sup;
    return new Promise((resolve) => {
      let child;
      try {
        child = args
          ? spawn(command, args, { cwd, env, detached: !IS_WIN, stdio: ['ignore', 'pipe', 'pipe'] })
          : spawn(command, { shell: true, cwd, env, detached: !IS_WIN, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) { sup.log(svc.id, 'build', 'Could not run: ' + e.message); return resolve(127); }
      sup.pipeLines(svc.id, 'build', child.stdout);
      sup.pipeLines(svc.id, 'build', child.stderr);
      const timer = setTimeout(() => { sup.log(svc.id, 'build', 'Build timed out and was killed.'); killGroup(child.pid, 'SIGKILL'); }, timeoutMs);
      child.on('error', (e) => { sup.log(svc.id, 'build', 'Error: ' + e.message); });
      child.on('close', (code) => { clearTimeout(timer); killGroup(child.pid, 'SIGKILL'); resolve(code === null ? 1 : code); });
    });
  }

  /**
   * Start a deploy. Returns { release, done } immediately; `done` settles when finished.
   * source: {kind:'zip', buffer} | {kind:'git', repo, branch} | {kind:'template', name} | {kind:'redeploy'}
   */
  begin(svc, source, note) {
    if (this.locks.has(svc.id)) { const e = new Error('A deploy is already in progress for this service'); e.status = 409; throw e; }
    this.locks.add(svc.id);
    svc.releaseSeq = (svc.releaseSeq || 0) + 1;
    const release = {
      id: rid(4), n: svc.releaseSeq, createdAt: Date.now(), status: 'building',
      source: { kind: source.kind, ref: source.kind === 'git' ? redact(source.repo) + (source.branch ? '@' + source.branch : '') : (source.name || '') },
      note: note || '',
    };
    svc.releases.unshift(release);
    this.ctx.db.save();
    const done = this._run(svc, release, source).finally(() => { this.locks.delete(svc.id); });
    done.catch(() => {});
    return { release, done };
  }

  async _run(svc, release, source) {
    const { sup, db } = this.ctx;
    const dir = this.ctx.releaseDir(svc, release);
    const log = (m) => sup.log(svc.id, 'build', m);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true });
      log(`==> Deploy #${release.n} started (${source.kind})`);

      if (source.kind === 'zip') {
        const r = extractZip(source.buffer, dir, { keepRoots: ['dist', 'build', 'public', 'out', '_site', svc.publishDir] });
        log(`Extracted ${r.files} files`);
      } else if (source.kind === 'template') {
        const t = TEMPLATES[source.name];
        if (!t) throw new Error('Unknown template');
        for (const [f, content] of Object.entries(t.files)) fs.writeFileSync(path.join(dir, f), content);
        log(`Created starter project "${t.title}"`);
      } else if (source.kind === 'git') {
        const repo = String(source.repo || '');
        if (!/^(https?:\/\/|git@|ssh:\/\/)/.test(repo)) throw new Error('Repository URL must start with https://, http://, git@ or ssh://');
        const args = ['clone', '--depth', '1'];
        if (source.branch) { if (!/^[\w./-]+$/.test(source.branch) || source.branch.startsWith('-')) throw new Error('Invalid branch name'); args.push('-b', source.branch); }
        args.push('--', repo, dir);
        log(`Cloning ${redact(repo)}${source.branch ? ' (' + source.branch + ')' : ''}`);
        const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
        const code = await this.run(svc, 'git', args, { cwd: path.dirname(dir), env, timeoutMs: 10 * 60 * 1000 });
        if (code !== 0) throw new Error('git clone failed (exit ' + code + '). For private repos use https://TOKEN@github.com/user/repo.git');
        // commit id for the deploy list
        await new Promise((res) => {
          const c = spawn('git', ['rev-parse', '--short', 'HEAD'], { cwd: dir });
          let o = ''; c.stdout.on('data', (d) => (o += d)); c.on('close', () => { release.source.commit = o.trim(); res(); }); c.on('error', res);
        });
        fs.rmSync(path.join(dir, '.git'), { recursive: true, force: true });
      } else if (source.kind === 'redeploy') {
        const cur = svc.releases.find((r) => r.id === svc.currentRelease);
        if (!cur) throw new Error('Nothing to redeploy yet');
        fs.cpSync(this.ctx.releaseDir(svc, cur), dir, { recursive: true, filter: (s) => !/(^|[\\/])(node_modules|\.venv)$/.test(s) });
        log('Copied files from the live release');
      } else throw new Error('Unknown deploy source');

      // ---- detect & build ----
      const d = detect(dir, svc);
      let build = (svc.buildCommand || '').trim() || d.build;
      let start = (svc.startCommand || '').trim() || d.start;
      if (!start && source.kind === 'template') start = DEFAULT_START[source.name] || '';
      release.build = build; release.start = start;
      if (d.runtime !== 'custom') log(`Detected ${d.runtime} project`);

      if (build) {
        log(`$ ${build}`);
        const code = await this.run(svc, build, null, { cwd: dir, env: this.ctx.serviceEnv(svc, dir, false) });
        if (code !== 0) throw new Error('Build failed (exit ' + code + ')');
      } else log('No build step');

      if (svc.type === 'static') {
        release.publish = resolvePublish(dir, svc.publishDir);
        const pub = path.resolve(dir, release.publish);
        if (!pub.startsWith(dir) || !fs.existsSync(pub)) throw new Error('Publish directory "' + release.publish + '" does not exist after build');
        log(`Publishing directory: ${release.publish}`);
      } else if (!start) {
        throw new Error('Could not work out how to start this app. Set a Start Command in Settings (e.g. "node index.js").');
      }

      // ---- go live ----
      const prev = svc.releases.find((r) => r.id === svc.currentRelease);
      if (prev) prev.status = 'superseded';
      release.status = 'live'; release.finishedAt = Date.now();
      svc.currentRelease = release.id;
      if (svc.desired == null) svc.desired = 'running';
      db.save();

      if (svc.type === 'web' || svc.type === 'worker') {
        await sup.haltForDeploy(svc);
        if (svc.desired !== 'stopped') { svc.desired = 'running'; await sup.start(svc); }
      }
      log(`==> Deploy #${release.n} is live`);
      this.prune(svc);
    } catch (e) {
      release.status = 'failed'; release.error = e.message; release.finishedAt = Date.now();
      fs.rmSync(dir, { recursive: true, force: true });
      sup.log(svc.id, 'build', `==> Deploy #${release.n} FAILED: ${e.message}`);
      db.save();
      throw e;
    }
  }

  prune(svc) {
    const keep = svc.releases.filter((r) => r.status === 'live' || r.status === 'superseded' || r.status === 'building');
    const victims = keep.filter((r) => r.id !== svc.currentRelease && r.status !== 'building').slice(KEEP_RELEASES - 1);
    for (const v of victims) {
      fs.rmSync(this.ctx.releaseDir(svc, v), { recursive: true, force: true });
      v.status = 'pruned';
    }
    // drop old failed/pruned metadata beyond a reasonable history
    svc.releases = svc.releases.filter((r, i) => i < 30 || r.id === svc.currentRelease);
    this.ctx.db.save();
  }

  /** Roll back to an earlier release that is still on disk. */
  async rollback(svc, releaseId) {
    if (this.locks.has(svc.id)) { const e = new Error('A deploy is in progress'); e.status = 409; throw e; }
    const rel = svc.releases.find((r) => r.id === releaseId);
    if (!rel || !['live', 'superseded'].includes(rel.status)) throw new Error('That release is not available for rollback');
    if (!fs.existsSync(this.ctx.releaseDir(svc, rel))) throw new Error('Release files are gone');
    const prev = svc.releases.find((r) => r.id === svc.currentRelease);
    if (prev && prev !== rel) prev.status = 'superseded';
    rel.status = 'live';
    svc.currentRelease = rel.id;
    this.ctx.db.save();
    this.ctx.sup.log(svc.id, 'build', `==> Rolled back to deploy #${rel.n}`);
    if (svc.type === 'web' || svc.type === 'worker') {
      await this.ctx.sup.haltForDeploy(svc);
      if (svc.desired !== 'stopped') await this.ctx.sup.start(svc);
    }
  }
}

module.exports = { Deployer, detect };
