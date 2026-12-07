'use strict';
(() => {
  const S = { st: null, services: [], cleanup: [], poll: null, onUpdate: null };
  const root = document.getElementById('app');

  /* ----------------------------- helpers ----------------------------- */
  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    let value;
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'value') value = v;
      else if (k === 'checked') el.checked = !!v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid == null || kid === false) continue;
      el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    if (value !== undefined) el.value = value;
    return el;
  }
  const mount = (...nodes) => { root.replaceChildren(...nodes); window.scrollTo(0, 0); };

  let toastTimer;
  function toast(msg, bad) {
    const t = document.getElementById('toast');
    t.textContent = msg; t.className = 'toast' + (bad ? ' bad' : ''); t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), bad ? 6000 : 3000);
  }

  function ago(t) {
    if (!t) return 'never';
    const s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago';
    return Math.floor(s / 86400) + 'd ago';
  }
  const bytes = (n) => (n < 1048576 ? (n / 1024).toFixed(0) + ' KB' : n < 1073741824 ? (n / 1048576).toFixed(1) + ' MB' : (n / 1073741824).toFixed(2) + ' GB');
  const dur = (s) => (s < 60 ? s + 's' : s < 3600 ? Math.floor(s / 60) + 'm' : s < 86400 ? Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm' : Math.floor(s / 86400) + 'd');

  async function api(method, url, body, raw) {
    const opts = { method, headers: { 'x-requested-with': 'hostpad' }, credentials: 'same-origin' };
    if (body !== undefined) {
      if (raw) { opts.body = body; opts.headers['content-type'] = 'application/octet-stream'; }
      else { opts.headers['content-type'] = 'application/json'; opts.body = JSON.stringify(body); }
    }
    const r = await fetch(url, opts);
    let data = null;
    try { data = await r.json(); } catch (_) { /* no body */ }
    if (!r.ok) {
      const e = new Error((data && data.error) || r.statusText);
      e.status = r.status;
      if (r.status === 401 && S.st && S.st.authed && !url.includes('/login')) { S.st.authed = false; route(); }
      throw e;
    }
    return data;
  }
  const act = async (fn, okMsg) => { try { const r = await fn(); if (okMsg) toast(okMsg); await refresh(); return r; } catch (e) { toast(e.message, true); } };

  const STATUS_CLASS = { running: 'ok', live: 'ok', scheduled: 'ok', building: 'warn', starting: 'warn', restarting: 'warn', failed: 'bad', crashed: 'bad' };
  const statusOf = (s) => (s.deploying ? 'building' : s.runtime.status);
  const pill = (s) => h('span', { class: 'pill ' + (STATUS_CLASS[s] || '') }, s);
  const TYPE = { static: 'Static site', web: 'Web service', worker: 'Background worker', cron: 'Cron job' };
  const webUrl = (s) => (location.protocol === 'https:' ? s.url.replace(/^http:/, 'https:') : s.url);

  async function refresh() {
    try { S.services = await api('GET', '/api/services'); } catch (_) { return; }
    if (S.onUpdate) S.onUpdate();
  }
  function startPoll() { clearInterval(S.poll); S.poll = setInterval(refresh, 3000); }
  function runCleanup() { S.cleanup.splice(0).forEach((f) => { try { f(); } catch (_) { /* ignore */ } }); S.onUpdate = null; }

  /* ----------------------------- shell ------------------------------- */
  function shell(active, ...content) {
    const nav = (href, label, key) => h('a', { href, class: active === key ? 'on' : '' }, label);
    return h('div', {},
      h('div', { class: 'top' }, h('div', { class: 'in' },
        h('a', { class: 'logo', href: '#/' }, h('i', {}, 'H'), 'HostPad'),
        h('div', { class: 'nav' }, nav('#/', 'Services', 'services'), nav('#/new', 'New', 'new'), nav('#/settings', 'Settings', 'settings')),
        h('span', { class: 'muted small' }, S.st.user || ''),
        h('button', { class: 'btn sm', onclick: async () => { await api('POST', '/api/logout', {}).catch(() => {}); S.st.authed = false; route(); } }, 'Sign out'))),
      h('div', { class: 'wrap' }, content));
  }

  /* ------------------------------ auth ------------------------------- */
  function viewAuth() {
    const setup = S.st.setupNeeded;
    const err = h('div', { class: 'err' });
    const u = h('input', { type: 'text', autocomplete: 'username', placeholder: 'admin' });
    const p = h('input', { type: 'password', autocomplete: setup ? 'new-password' : 'current-password', placeholder: setup ? 'At least 8 characters' : '' });
    const p2 = setup ? h('input', { type: 'password', autocomplete: 'new-password', placeholder: 'Repeat password' }) : null;
    const submit = async (ev) => {
      ev.preventDefault(); err.textContent = '';
      if (setup && p.value !== p2.value) { err.textContent = 'Passwords do not match'; return; }
      try {
        await api('POST', setup ? '/api/setup' : '/api/login', { username: u.value, password: p.value });
        S.st = await api('GET', '/api/state');
        route();
      } catch (e) { err.textContent = e.message; }
    };
    mount(h('div', { class: 'auth' }, h('form', { class: 'card', onsubmit: submit },
      h('h1', {}, setup ? 'Welcome to HostPad' : 'Sign in'),
      h('p', { class: 'muted' }, setup ? 'Create your admin account to start hosting websites and bots.' : 'Your self-hosted cloud dashboard.'),
      h('label', {}, 'Username'), u, h('label', {}, 'Password'), p,
      setup && [h('label', {}, 'Confirm password'), p2],
      err, h('button', { class: 'btn primary', style: 'width:100%;margin-top:.8rem;justify-content:center', type: 'submit' }, setup ? 'Create account' : 'Sign in'))));
    u.focus();
  }

  /* ----------------------------- services ---------------------------- */
  async function viewList() {
    const list = h('div', { class: 'grid' });
    const draw = () => list.replaceChildren(...(S.services.length ? S.services.map(card) : [
      h('div', { class: 'empty' }, h('p', {}, 'No services yet.'), h('a', { class: 'btn primary', href: '#/new' }, 'Create your first service'))]));
    mount(shell('services', h('div', { class: 'head' }, h('h1', {}, 'Services'), h('a', { class: 'btn primary', href: '#/new' }, '+ New service')), list));
    await refresh(); draw(); S.onUpdate = draw;
  }
  function card(s) {
    const cur = s.releases.find((r) => r.id === s.currentRelease);
    return h('a', { class: 'card', href: '#/s/' + s.id },
      h('div', { class: 'row sb' }, h('span', { class: 'name' }, s.name), pill(statusOf(s))),
      h('div', { class: 'row', style: 'margin:.4rem 0' }, h('span', { class: 'badge' }, TYPE[s.type]), s.type === 'cron' && h('code', {}, s.cron)),
      s.type !== 'worker' && s.type !== 'cron' && h('div', { class: 'muted small mono', style: 'overflow:hidden;text-overflow:ellipsis' }, webUrl(s).replace(/^https?:\/\//, '')),
      h('div', { class: 'muted small' }, cur ? 'Deploy #' + cur.n + ' · ' + ago(cur.createdAt) : 'Not deployed'));
  }

  /* -------------------------- new service ---------------------------- */
  function viewNew() {
    const tpls = S.st.templates;
    const name = h('input', { type: 'text', placeholder: 'my-awesome-bot' });
    const mode = h('select', {}, h('option', { value: 'template' }, 'Starter template'), h('option', { value: 'upload' }, 'Upload a .zip of my project'), h('option', { value: 'git' }, 'Git repository'));
    const tpl = h('select', {}, tpls.map((t) => h('option', { value: t.id }, `${t.title} - ${t.desc}`)));
    const type = h('select', {}, Object.entries(TYPE).map(([k, v]) => h('option', { value: k }, v)));
    type.value = 'web';
    const file = h('input', { type: 'file', accept: '.zip' });
    const repo = h('input', { type: 'text', placeholder: 'https://github.com/you/project.git' });
    const branch = h('input', { type: 'text', placeholder: 'main (optional)' });
    const build = h('input', { type: 'text', placeholder: 'auto-detected (e.g. npm install)' });
    const start = h('input', { type: 'text', placeholder: 'auto-detected (e.g. node index.js)' });
    const pub = h('input', { type: 'text', placeholder: 'auto (dist, build, public…)' });
    const cron = h('input', { type: 'text', value: '*/5 * * * *' });
    const env = h('textarea', { placeholder: 'BOT_TOKEN=123:abc\nDEBUG=false' });
    const err = h('div', { class: 'err' });
    const secTpl = h('div', {}, h('label', {}, 'Template'), tpl);
    const secUp = h('div', {}, h('label', {}, 'Project zip'), file, h('div', { class: 'muted small' }, 'A zip of your project folder. A single top-level folder is fine.'));
    const secGit = h('div', { class: 'two' }, h('div', {}, h('label', {}, 'Repository URL'), repo, h('div', { class: 'muted small' }, 'Private repo? Use https://TOKEN@github.com/user/repo.git')), h('div', {}, h('label', {}, 'Branch'), branch));
    const secCmd = h('div', {}, h('div', { class: 'two' }, h('div', {}, h('label', {}, 'Build command'), build), h('div', {}, h('label', {}, 'Start command'), start)));
    const secPub = h('div', {}, h('label', {}, 'Publish directory'), pub);
    const secCron = h('div', {}, h('label', {}, 'Schedule (cron: min hour day month weekday)'), cron);
    const sync = () => {
      const m = mode.value;
      secTpl.hidden = m !== 'template'; secUp.hidden = m !== 'upload'; secGit.hidden = m !== 'git';
      type.disabled = m === 'template';
      if (m === 'template') { const t = tpls.find((x) => x.id === tpl.value); type.value = t.type; }
      const ty = type.value;
      secPub.hidden = ty !== 'static' || m === 'template'; secCron.hidden = ty !== 'cron';
      secCmd.hidden = m === 'template';
    };
    [mode, tpl, type].forEach((e) => e.addEventListener('change', sync));
    const submit = async (ev) => {
      ev.preventDefault(); err.textContent = '';
      const btn = ev.submitter; btn.disabled = true;
      try {
        const m = mode.value;
        if (m === 'upload' && !file.files[0]) throw new Error('Choose a .zip file to upload');
        const body = { name: name.value, type: type.value, env: parseEnv(env.value), buildCommand: build.value, startCommand: start.value, publishDir: pub.value, cron: cron.value };
        if (m === 'template') body.template = tpl.value;
        if (m === 'git') { body.repo = repo.value; body.branch = branch.value; if (!repo.value.trim()) throw new Error('Enter a repository URL'); }
        const r = await api('POST', '/api/services', body);
        if (m === 'upload') await api('PUT', `/api/services/${r.service.id}/deploy-zip`, await file.files[0].arrayBuffer(), true);
        location.hash = '#/s/' + r.service.id + '/logs';
      } catch (e) { err.textContent = e.message; btn.disabled = false; }
    };
    mount(shell('new', h('div', { class: 'head' }, h('h1', {}, 'New service')),
      h('form', { class: 'panel', onsubmit: submit },
        h('label', {}, 'Name'), name,
        h('div', { class: 'two' }, h('div', {}, h('label', {}, 'Source'), mode), h('div', {}, h('label', {}, 'Type'), type)),
        secTpl, secUp, secGit, secCmd, secPub, secCron,
        h('label', {}, 'Environment variables (KEY=VALUE per line, optional)'), env,
        err, h('button', { class: 'btn primary', type: 'submit', style: 'margin-top:.8rem' }, 'Create & deploy'))));
    sync(); name.focus();
  }

  /* .env helpers */
  function parseEnv(text) {
    const out = {};
    for (let line of String(text || '').split('\n')) {
      line = line.trim();
      if (!line || line.startsWith('#')) continue;
      line = line.replace(/^export\s+/, '');
      const i = line.indexOf('=');
      if (i < 1) throw new Error('Bad environment line: ' + line);
      const k = line.slice(0, i).trim(); let v = line.slice(i + 1).trim();
      if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) { try { v = JSON.parse(v); } catch (_) { v = v.slice(1, -1); } }
      else if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) v = v.slice(1, -1);
      out[k] = v;
    }
    return out;
  }
  const dumpEnv = (env) => Object.entries(env || {}).map(([k, v]) => `${k}=${/[\n#"']|^\s|\s$/.test(v) ? JSON.stringify(v) : v}`).join('\n');

  /* ------------------------ service detail --------------------------- */
  async function viewService(id, tab) {
    if (!S.services.length) await refresh();
    const cur = () => S.services.find((s) => s.id === id);
    if (!cur()) { toast('Service not found', true); location.hash = '#/'; return; }
    const head = h('div'), metrics = h('div', { class: 'metrics' }), body = h('div');
    const TABS = [['logs', 'Logs'], ['deploys', 'Deploys'], ['environment', 'Environment'], ['files', 'Files'], ['settings', 'Settings']];
    const tabs = h('div', { class: 'tabs' }, TABS.map(([k, l]) => h('a', { href: `#/s/${id}/${k}`, class: tab === k ? 'on' : '' }, l)));

    function drawHead() {
      const s = cur(); if (!s) return;
      const st = statusOf(s), run = s.runtime;
      const btns = [];
      if (s.type === 'web' || s.type === 'worker') {
        if (run.status === 'stopped') btns.push(h('button', { class: 'btn', onclick: () => act(() => api('POST', `/api/services/${id}/start`, {}), 'Started') }, '▶ Start'));
        else btns.push(h('button', { class: 'btn', onclick: () => act(() => api('POST', `/api/services/${id}/restart`, {}), 'Restarted') }, '↻ Restart'),
          h('button', { class: 'btn', onclick: () => act(() => api('POST', `/api/services/${id}/stop`, {}), 'Stopped') }, '■ Stop'));
      } else if (s.type === 'cron') {
        btns.push(h('button', { class: 'btn', onclick: () => act(() => api('POST', `/api/services/${id}/run`, {}), 'Run started') }, '▶ Run now'));
        btns.push(s.desired === 'stopped'
          ? h('button', { class: 'btn', onclick: () => act(() => api('POST', `/api/services/${id}/start`, {}), 'Resumed') }, 'Resume schedule')
          : h('button', { class: 'btn', onclick: () => act(() => api('POST', `/api/services/${id}/stop`, {}), 'Paused') }, 'Pause schedule'));
      } else {
        btns.push(s.desired === 'stopped'
          ? h('button', { class: 'btn', onclick: () => act(() => api('POST', `/api/services/${id}/start`, {}), 'Resumed') }, 'Resume site')
          : h('button', { class: 'btn', onclick: () => act(() => api('POST', `/api/services/${id}/stop`, {}), 'Suspended') }, 'Suspend site'));
      }
      btns.push(h('button', { class: 'btn primary', disabled: s.deploying, onclick: () => act(() => api('POST', `/api/services/${id}/deploy`, {}), 'Deploy started') }, s.source.kind === 'git' ? '⟳ Pull & deploy' : '⟳ Redeploy'));
      head.replaceChildren(
        h('div', { class: 'head' },
          h('div', {}, h('div', { class: 'row' }, h('h1', {}, s.name), pill(st), h('span', { class: 'badge' }, TYPE[s.type])),
            (s.type === 'static' || s.type === 'web') && h('div', { style: 'margin-top:.3rem' }, h('a', { href: webUrl(s), target: '_blank', rel: 'noopener', class: 'mono small' }, webUrl(s)),
              h('span', { class: 'muted small' }, '  or  '), h('a', { href: s.pathUrl, target: '_blank', rel: 'noopener', class: 'mono small' }, s.pathUrl)),
            s.type === 'cron' && h('div', { class: 'muted small', style: 'margin-top:.3rem' }, 'Schedule ', h('code', {}, s.cron), s.runtime.lastRun && ` · last run ${ago(s.runtime.lastRun.at)} (exit ${s.runtime.lastRun.code}, ${(s.runtime.lastRun.durationMs / 1000).toFixed(1)}s)`)),
          h('div', { class: 'row' }, btns)));
    }
    async function drawMetrics() {
      const s = cur();
      if (!s || !(s.type === 'web' || s.type === 'worker')) { metrics.replaceChildren(); return; }
      try {
        const m = await api('GET', `/api/services/${id}/metrics`);
        if (!m.pid) { metrics.replaceChildren(h('span', {}, 'Process not running')); return; }
        metrics.replaceChildren(...[
          h('span', {}, 'PID ', h('b', {}, m.pid)),
          m.rss != null && h('span', {}, 'Memory ', h('b', {}, bytes(m.rss))),
          m.cpu != null && h('span', {}, 'CPU ', h('b', {}, m.cpu.toFixed(1) + '%')),
          m.uptimeSec != null && h('span', {}, 'Uptime ', h('b', {}, dur(m.uptimeSec))),
          s.type === 'web' && h('span', {}, 'Port ', h('b', {}, s.port)),
          s.runtime.restarts > 0 && h('span', {}, 'Restarts ', h('b', {}, s.runtime.restarts))].filter(Boolean));
      } catch (_) { /* ignore */ }
    }
    mount(shell('services', h('a', { href: '#/', class: 'muted small' }, '← All services'), head, metrics, tabs, body));
    drawHead(); drawMetrics();
    const mt = setInterval(drawMetrics, 5000); S.cleanup.push(() => clearInterval(mt));
    S.onUpdate = () => { drawHead(); if (S.drawDeploys) S.drawDeploys(); };
    S.cleanup.push(() => { S.drawDeploys = null; });
    ({ logs: tabLogs, deploys: tabDeploys, environment: tabEnv, files: tabFiles, settings: tabSettings }[tab] || tabLogs)(id, cur, body);
  }

  function tabLogs(id, cur, body) {
    const box = h('div', { class: 'logs' });
    let auto = true, filter = '';
    const q = h('input', { type: 'text', placeholder: 'Filter logs…', style: 'max-width:240px' });
    const autoBox = h('input', { type: 'checkbox', checked: true, onchange: (e) => { auto = e.target.checked; } });
    const add = (e) => {
      const ln = h('div', { class: 'ln ' + e.s }, h('span', { class: 'ts' }, new Date(e.t).toLocaleTimeString()), h('span', { class: 'tx' }, e.m));
      if (filter && !e.m.toLowerCase().includes(filter)) ln.style.display = 'none';
      box.append(ln);
      while (box.childElementCount > 3000) box.firstChild.remove();
      if (auto) box.scrollTop = box.scrollHeight;
    };
    q.addEventListener('input', () => { filter = q.value.toLowerCase(); for (const ln of box.children) ln.style.display = !filter || ln.textContent.toLowerCase().includes(filter) ? '' : 'none'; });
    const es = new EventSource(`/api/services/${id}/logs/stream`);
    es.onmessage = (ev) => add(JSON.parse(ev.data));
    S.cleanup.push(() => es.close());
    body.replaceChildren(
      h('div', { class: 'row', style: 'margin-bottom:.6rem' }, q, h('label', { class: 'check', style: 'margin:0' }, autoBox, 'Auto-scroll'),
        h('button', { class: 'btn sm', onclick: () => box.replaceChildren() }, 'Clear view')), box);
    if (!box.childElementCount) box.append(h('div', { class: 'ln system' }, h('span', { class: 'tx' }, 'Waiting for output…')));
    box.firstChild && box.firstChild.textContent === 'Waiting for output…' && es.addEventListener('message', () => { const f = box.firstChild; if (f && f.textContent === 'Waiting for output…') f.remove(); }, { once: true });
  }

  function tabDeploys(id, cur, body) {
    const s0 = cur();
    const file = h('input', { type: 'file', accept: '.zip' });
    const upBtn = h('button', { class: 'btn primary', onclick: async () => {
      if (!file.files[0]) return toast('Choose a .zip first', true);
      upBtn.disabled = true;
      try { await api('PUT', `/api/services/${id}/deploy-zip`, await file.files[0].arrayBuffer(), true); toast('Upload received, building…'); location.hash = `#/s/${id}/logs`; }
      catch (e) { toast(e.message, true); upBtn.disabled = false; }
    } }, 'Upload & deploy');
    const list = h('div');
    const hookUrl = location.origin + '/hook/' + s0.hookToken;
    const draw = () => {
      const s = cur(); if (!s) return;
      list.replaceChildren(h('table', {}, h('thead', {}, h('tr', {}, ['#', 'Status', 'Source', 'When', ''].map((x) => h('th', {}, x)))),
        h('tbody', {}, s.releases.map((r) => h('tr', {},
          h('td', {}, '#' + r.n, r.id === s.currentRelease && h('span', { class: 'badge', style: 'margin-left:.4rem' }, 'current')),
          h('td', {}, pill(r.status), r.error && h('div', { class: 'small', style: 'color:var(--bad);max-width:360px' }, r.error)),
          h('td', {}, r.source.kind, r.source.ref ? ' · ' + r.source.ref : '', r.source.commit ? ' @' + r.source.commit : '', r.note && h('div', { class: 'muted small' }, r.note)),
          h('td', { class: 'muted' }, ago(r.createdAt)),
          h('td', {}, ['live', 'superseded'].includes(r.status) && r.id !== s.currentRelease && h('button', { class: 'btn sm', onclick: () => act(() => api('POST', `/api/services/${id}/rollback`, { releaseId: r.id }), 'Rolled back to #' + r.n) }, 'Roll back')))))),
        !s.releases.length && h('p', { class: 'muted' }, 'No deploys yet.'));
    };
    S.drawDeploys = draw;
    const curl = `curl -X PUT -H "Authorization: Bearer <API_TOKEN>" -H "Content-Type: application/octet-stream" \\\n  --data-binary @app.zip "${location.origin}/api/services/${id}/deploy-zip"`;
    body.replaceChildren(
      h('div', { class: 'panel' }, h('h2', {}, 'Deploy new code'),
        h('div', { class: 'drop' }, h('div', {}, 'Upload a .zip of your project'), file, h('div', {}, upBtn)),
        s0.source.kind === 'git' && h('div', {}, h('h3', {}, 'Auto-deploy webhook'), h('p', { class: 'muted small' }, 'Add this as a push webhook in GitHub/GitLab (content type: JSON) to deploy on every push:'), h('pre', { class: 'snip' }, hookUrl)),
        h('h3', {}, 'Deploy from CI / terminal'), h('p', { class: 'muted small' }, 'Create an API token in Settings, then:'), h('pre', { class: 'snip' }, curl)),
      h('div', { class: 'panel' }, h('h2', {}, 'History'), list));
    draw();
  }

  function tabEnv(id, cur, body) {
    const s = cur();
    const ta = h('textarea', { style: 'min-height:14rem', spellcheck: 'false' });
    ta.value = dumpEnv(s.env);
    body.replaceChildren(h('div', { class: 'panel' }, h('h2', {}, 'Environment variables'),
      h('p', { class: 'muted small' }, 'One KEY=VALUE per line. Saving restarts the service. Always provided: ', h('code', {}, 'HOSTPAD_DATA_DIR'), ' (persistent folder that survives deploys), ', h('code', {}, 'HOSTPAD_EXTERNAL_URL'), s.type === 'web' && [', ', h('code', {}, 'PORT'), ' (listen on this!)'], '.'),
      ta, h('button', { class: 'btn primary', style: 'margin-top:.8rem', onclick: () => {
        let env; try { env = parseEnv(ta.value); } catch (e) { return toast(e.message, true); }
        act(() => api('PATCH', `/api/services/${id}`, { env }), 'Saved' + (s.type === 'web' || s.type === 'worker' ? ' - service restarted' : ''));
      } }, 'Save')));
  }

  async function tabFiles(id, cur, body) {
    const tree = h('div', { class: 'tree' }), editor = h('textarea', { class: 'editor', spellcheck: 'false', disabled: true });
    const pathLbl = h('div', { class: 'muted small mono' }, 'Select a file');
    let open = null;
    const save = (restart) => async () => {
      if (!open) return;
      try {
        await api('PUT', `/api/services/${id}/file`, { path: open, content: editor.value });
        if (restart) await api('POST', `/api/services/${id}/restart`, {});
        toast(restart ? 'Saved and restarted' : 'Saved'); refresh();
      } catch (e) { toast(e.message, true); }
    };
    body.replaceChildren(h('p', { class: 'muted small' }, 'Edit files of the live deploy. Note: a new zip/git deploy replaces edited files.'),
      h('div', { class: 'files' }, tree, h('div', {}, pathLbl, editor,
        h('div', { class: 'row', style: 'margin-top:.6rem' }, h('button', { class: 'btn primary', onclick: save(false) }, 'Save'),
          (cur().type === 'web' || cur().type === 'worker') && h('button', { class: 'btn', onclick: save(true) }, 'Save & restart')))));
    try {
      const files = await api('GET', `/api/services/${id}/files`);
      tree.replaceChildren(...files.map((f) => f.dir
        ? h('div', { class: 'dir' }, '📁 ' + f.path)
        : h('div', { title: f.path, onclick: async (ev) => {
          try {
            const r = await api('GET', `/api/services/${id}/file?path=${encodeURIComponent(f.path)}`);
            open = f.path; editor.value = r.content; editor.disabled = false; pathLbl.textContent = f.path;
            tree.querySelectorAll('.on').forEach((x) => x.classList.remove('on')); ev.currentTarget.classList.add('on');
          } catch (e) { toast(e.message, true); }
        } }, f.path)));
      if (!files.length) tree.append(h('div', { class: 'muted' }, 'No files'));
    } catch (e) { tree.replaceChildren(h('div', { class: 'muted' }, e.message)); }
  }

  function tabSettings(id, cur, body) {
    const s = cur();
    const f = (label, el, hint) => h('div', {}, h('label', {}, label), el, hint && h('div', { class: 'muted small' }, hint));
    const name = h('input', { type: 'text', value: s.name });
    const build = h('input', { type: 'text', value: s.buildCommand, placeholder: s.current && s.current.build ? 'auto: ' + s.current.build : 'auto-detected' });
    const start = h('input', { type: 'text', value: s.startCommand, placeholder: s.current && s.current.start ? 'auto: ' + s.current.start : 'auto-detected' });
    const pub = h('input', { type: 'text', value: s.publishDir, placeholder: 'auto' });
    const spa = h('input', { type: 'checkbox', checked: s.spa });
    const ar = h('input', { type: 'checkbox', checked: s.autoRestart !== false });
    const cron = h('input', { type: 'text', value: s.cron });
    const tmo = h('input', { type: 'number', value: s.timeoutSec || 3600 });
    const repo = h('input', { type: 'text', value: s.source.repo || '', placeholder: 'https://github.com/you/project.git' });
    const branch = h('input', { type: 'text', value: s.source.branch || '' });
    const dom = h('textarea', { style: 'min-height:4.5rem', placeholder: 'example.com\nwww.example.com' }); dom.value = (s.domains || []).join('\n');
    const save = () => act(() => api('PATCH', `/api/services/${id}`, {
      name: name.value, buildCommand: build.value, startCommand: start.value, publishDir: pub.value, spa: spa.checked, autoRestart: ar.checked,
      cron: s.type === 'cron' ? cron.value : undefined, timeoutSec: s.type === 'cron' ? Number(tmo.value) : undefined,
      repo: repo.value, branch: branch.value, domains: dom.value.split('\n').map((x) => x.trim()).filter(Boolean),
    }), 'Settings saved');
    body.replaceChildren(
      h('div', { class: 'panel' }, h('h2', {}, 'Settings'), f('Name', name),
        h('div', { class: 'two' }, f('Build command', build, 'Runs on every deploy.'), s.type !== 'static' && f(s.type === 'cron' ? 'Command' : 'Start command', start, 'Restart to apply.')),
        s.type === 'static' && h('div', {}, f('Publish directory', pub, 'Relative to the project root. Empty = auto-detect.'), h('label', { class: 'check' }, spa, 'Single-page app (serve index.html for unknown routes)')),
        (s.type === 'web' || s.type === 'worker') && h('label', { class: 'check' }, ar, 'Restart automatically if the process crashes'),
        s.type === 'cron' && h('div', { class: 'two' }, f('Schedule', cron, 'min hour day-of-month month day-of-week'), f('Timeout (seconds)', tmo)),
        h('div', { class: 'two' }, f('Git repository (optional)', repo, 'Set this to deploy from git instead of zips.'), f('Branch', branch)),
        s.type !== 'worker' && s.type !== 'cron' && f('Custom domains (one per line)', dom, 'Point a DNS A record at this server. Subdomain URLs work without any setup.'),
        h('button', { class: 'btn primary', style: 'margin-top:1rem', onclick: save }, 'Save settings')),
      h('div', { class: 'panel' }, h('h2', {}, 'Danger zone'), h('p', { class: 'muted small' }, 'Deleting removes the service, its deploys, logs and persistent disk.'),
        h('button', { class: 'btn danger', onclick: async () => {
          if (!confirm(`Delete "${s.name}" permanently?`)) return;
          try { await api('DELETE', `/api/services/${id}`); toast('Deleted'); location.hash = '#/'; } catch (e) { toast(e.message, true); }
        } }, 'Delete service')));
  }

  /* ----------------------------- settings ---------------------------- */
  async function viewSettings() {
    const sys = await api('GET', '/api/system').catch(() => null);
    let tokens = await api('GET', '/api/tokens').catch(() => []);
    const tokBox = h('div'), shown = h('div');
    const drawTok = () => tokBox.replaceChildren(tokens.length ? h('table', {}, tokens.map((t) => h('tr', {}, h('td', {}, t.name), h('td', { class: 'muted' }, ago(t.createdAt)),
      h('td', {}, h('button', { class: 'btn sm danger', onclick: async () => { await api('DELETE', '/api/tokens/' + t.id); tokens = tokens.filter((x) => x.id !== t.id); drawTok(); } }, 'Revoke'))))) : h('p', { class: 'muted small' }, 'No tokens yet.'));
    drawTok();
    const tname = h('input', { type: 'text', placeholder: 'e.g. github-actions', style: 'max-width:240px' });
    const cur = h('input', { type: 'password', autocomplete: 'current-password' }), nxt = h('input', { type: 'password', autocomplete: 'new-password' });
    mount(shell('settings', h('div', { class: 'head' }, h('h1', {}, 'Settings')),
      sys && h('div', { class: 'panel' }, h('h2', {}, 'This server'), h('div', { class: 'metrics' },
        h('span', {}, 'Host ', h('b', {}, sys.hostname)), h('span', {}, 'Node ', h('b', {}, sys.node)),
        h('span', {}, 'Memory free ', h('b', {}, bytes(sys.mem.free) + ' / ' + bytes(sys.mem.total))), h('span', {}, 'Load ', h('b', {}, sys.load.map((x) => x.toFixed(2)).join(' '))),
        h('span', {}, 'Services ', h('b', {}, `${sys.running}/${sys.services} up`)), h('span', {}, 'HostPad uptime ', h('b', {}, dur(sys.hostpadUptimeSec)))),
        h('p', { class: 'muted small', style: 'margin-top:.8rem' }, 'Service URLs use the base domain ', h('code', {}, S.st.baseDomain), '. Set HOSTPAD_BASE_DOMAIN (plus a wildcard DNS record) for real domains.')),
      h('div', { class: 'panel' }, h('h2', {}, 'API tokens'), h('p', { class: 'muted small' }, 'For deploying from CI or scripts without your password.'), tokBox, shown,
        h('div', { class: 'row', style: 'margin-top:.6rem' }, tname, h('button', { class: 'btn', onclick: async () => {
          const t = await api('POST', '/api/tokens', { name: tname.value || 'token' });
          tokens.push({ id: t.id, name: t.name, createdAt: Date.now() }); drawTok(); tname.value = '';
          shown.replaceChildren(h('p', { class: 'small' }, 'Copy it now - it is only shown once:'), h('pre', { class: 'snip' }, t.token));
        } }, 'Create token'))),
      h('div', { class: 'panel' }, h('h2', {}, 'Change password'), h('div', { class: 'two' }, h('div', {}, h('label', {}, 'Current password'), cur), h('div', {}, h('label', {}, 'New password'), nxt)),
        h('button', { class: 'btn primary', style: 'margin-top:.8rem', onclick: async () => {
          try { await api('POST', '/api/password', { current: cur.value, next: nxt.value }); cur.value = nxt.value = ''; toast('Password changed'); } catch (e) { toast(e.message, true); }
        } }, 'Update password'))));
  }

  /* ------------------------------ router ----------------------------- */
  async function route() {
    runCleanup();
    if (!S.st) S.st = await api('GET', '/api/state');
    if (!S.st.authed) { clearInterval(S.poll); return viewAuth(); }
    startPoll();
    const parts = (location.hash.replace(/^#/, '') || '/').split('/').filter(Boolean);
    try {
      if (parts[0] === 'new') return viewNew();
      if (parts[0] === 'settings') return await viewSettings();
      if (parts[0] === 's' && parts[1]) return await viewService(parts[1], parts[2] || 'logs');
      return await viewList();
    } catch (e) { toast(e.message, true); }
  }
  window.addEventListener('hashchange', route);
  route().catch((e) => { root.replaceChildren(h('p', { class: 'boot' }, 'Could not reach the server: ' + e.message)); });
})();
