'use strict';
// End-to-end smoke test: boots a real HostPad server and drives it over HTTP.
const { spawn, execSync } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 18000 + Math.floor(Math.random() * 1000);
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'hostpad-test-'));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hostpad-zips-'));
let cookie = '', pass = 0, failed = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function req(method, p, { body, raw, headers = {}, host } = {}) {
  return new Promise((resolve, reject) => {
    const h = { 'x-requested-with': 'hostpad', ...headers };
    if (cookie) h.cookie = cookie;
    if (host) h.host = host;
    let data = null;
    if (raw) { data = raw; h['content-type'] = 'application/octet-stream'; }
    else if (body !== undefined) { data = JSON.stringify(body); h['content-type'] = 'application/json'; }
    if (data) h['content-length'] = Buffer.byteLength(data);
    const r = http.request({ host: '127.0.0.1', port: PORT, method, path: p, headers: h }, (res) => {
      const ch = []; res.on('data', (c) => ch.push(c));
      res.on('end', () => {
        const text = Buffer.concat(ch).toString();
        let j = null; try { j = JSON.parse(text); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, text, json: j });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { failed++; console.log('  ✗ ' + name + (extra ? '  -> ' + extra : '')); }
}
async function waitFor(fn, ms = 20000, step = 250) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch (_) {} await sleep(step); }
  return null;
}
const waitDeploy = (id, n = 1) => waitFor(async () => {
  const s = (await req('GET', '/api/services/' + id)).json;
  const r = s.releases[0];
  return r && r.status !== 'building' && s.releases.length >= n ? s : null;
}, 60000);
const makeZip = (name, files) => {
  const dir = path.join(TMP, name + '-src'); fs.mkdirSync(dir, { recursive: true });
  for (const [f, c] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), c); }
  const out = path.join(TMP, name + '.zip');
  execSync(`cd "${dir}" && zip -qr "${out}" .`);
  return fs.readFileSync(out);
};

(async () => {
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), HOSTPAD_DATA_DIR: DATA, HOSTPAD_BASE_DOMAIN: 'localhost' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let srvOut = ''; srv.stdout.on('data', (d) => (srvOut += d)); srv.stderr.on('data', (d) => (srvOut += d));
  const finish = async () => {
    srv.kill('SIGTERM'); await sleep(800);
    try { process.kill(srv.pid, 0); srv.kill('SIGKILL'); } catch (_) {}
    fs.rmSync(DATA, { recursive: true, force: true }); fs.rmSync(TMP, { recursive: true, force: true });
    console.log(`\n${pass} passed, ${failed} failed`);
    if (failed) console.log('--- server output ---\n' + srvOut.slice(-3000));
    process.exit(failed ? 1 : 0);
  };
  try {
    if (!(await waitFor(async () => (await req('GET', '/healthz')).status === 200, 8000))) throw new Error('server did not start\n' + srvOut);

    console.log('Auth');
    let r = await req('GET', '/api/state');
    ok(r.json.setupNeeded === true, 'fresh install asks for setup');
    r = await req('GET', '/api/services');
    ok(r.status === 401, 'API rejects unauthenticated requests');
    r = await req('POST', '/api/setup', { body: { username: 'admin', password: 'short' } });
    ok(r.status === 400, 'weak password rejected');
    r = await req('POST', '/api/setup', { body: { username: 'admin', password: 'supersecret1' } });
    ok(r.status === 200 && /hp_session=/.test(r.headers['set-cookie'] || ''), 'setup creates admin + session');
    cookie = r.headers['set-cookie'][0].split(';')[0];
    r = await req('POST', '/api/setup', { body: { username: 'evil', password: 'supersecret1' } });
    ok(r.status === 403, 'setup cannot be run twice');
    r = await req('POST', '/api/services', { body: { name: 'x1', type: 'static' }, headers: { 'x-requested-with': '' } });
    ok(r.status === 403, 'CSRF header required on writes');

    console.log('Static site (starter template)');
    r = await req('POST', '/api/services', { body: { name: 'My Site', template: 'static-site' } });
    ok(r.status === 201 && r.json.service.slug === 'my-site', 'create static service', r.text);
    const site = r.json.service.id;
    let s = await waitDeploy(site);
    ok(s && s.releases[0].status === 'live', 'static deploy goes live', JSON.stringify(s && s.releases[0]));
    r = await req('GET', '/s/my-site/');
    ok(r.status === 200 && r.text.includes('It works'), 'served at /s/<slug>/');
    r = await req('GET', '/', { host: 'my-site.localhost:' + PORT });
    ok(r.status === 200 && r.text.includes('It works'), 'served at <slug>.base-domain (host routing)');
    r = await req('GET', '/style.css', { host: 'my-site.localhost' });
    ok(r.status === 200 && /text\/css/.test(r.headers['content-type']), 'correct mime type for css');
    r = await req('GET', '/nope', { host: 'my-site.localhost' });
    ok(r.status === 404, 'missing file returns 404');
    r = await req('GET', '/..%2f..%2fhostpad.json', { host: 'my-site.localhost' });
    ok(r.status !== 200 || !r.text.includes('"users"'), 'path traversal blocked');
    r = await req('GET', '/s/ghost/');
    ok(r.status !== 200, 'unknown service is not served');

    console.log('Zip upload + rollback');
    const zip1 = makeZip('v1', { 'site/index.html': '<h1>VERSION-ONE</h1>', 'site/.env': 'SECRET=1' });
    r = await req('PUT', `/api/services/${site}/deploy-zip`, { raw: zip1 });
    ok(r.status === 202, 'zip upload accepted', r.text);
    s = await waitDeploy(site, 2);
    ok(s.releases[0].status === 'live', 'zip deploy live');
    r = await req('GET', '/', { host: 'my-site.localhost' });
    ok(r.text.includes('VERSION-ONE'), 'new version is served (wrapper folder stripped)', r.text.slice(0, 80));
    r = await req('GET', '/.env', { host: 'my-site.localhost' });
    ok(r.status === 404, 'dotfiles are never served');
    const zip2 = makeZip('v2', { 'index.html': '<h1>VERSION-TWO</h1>' });
    await req('PUT', `/api/services/${site}/deploy-zip`, { raw: zip2 });
    s = await waitDeploy(site, 3);
    r = await req('GET', '/', { host: 'my-site.localhost' });
    ok(r.text.includes('VERSION-TWO'), 'second deploy served');
    const old = s.releases.find((x) => x.status === 'superseded' && x.id !== s.currentRelease);
    r = await req('POST', `/api/services/${site}/rollback`, { body: { releaseId: old.id } });
    ok(r.status === 200, 'rollback accepted', r.text);
    r = await req('GET', '/', { host: 'my-site.localhost' });
    ok(r.text.includes('VERSION-ONE'), 'rollback serves the older version');
    r = await req('PUT', `/api/services/${site}/deploy-zip`, { raw: Buffer.from('this is not a zip file at all, definitely') });
    s = await waitDeploy(site, 4);
    ok(s.releases[0].status === 'failed', 'garbage zip -> failed deploy');
    r = await req('GET', '/', { host: 'my-site.localhost' });
    ok(r.text.includes('VERSION-ONE'), 'failed deploy leaves the live version untouched');

    console.log('Zip-slip protection');
    const evil = path.join(TMP, 'evil.zip');
    execSync(`python3 -c "
import zipfile
z=zipfile.ZipFile('${evil}','w')
z.writestr('../../escaped.txt','pwned')
z.writestr('index.html','x')
z.close()"`);
    await req('PUT', `/api/services/${site}/deploy-zip`, { raw: fs.readFileSync(evil) });
    s = await waitDeploy(site, 5);
    ok(s.releases[0].status === 'failed' && /Unsafe path/.test(s.releases[0].error || ''), 'zip with ../ path is rejected', s.releases[0].error);
    ok(!fs.existsSync(path.join(DATA, 'services', 'escaped.txt')) && !fs.existsSync(path.join(DATA, 'escaped.txt')), 'nothing written outside the release folder');

    console.log('Web service + reverse proxy');
    r = await req('POST', '/api/services', { body: { name: 'api', template: 'node-web' } });
    const web = r.json.service.id; const wslug = r.json.service.slug;
    ok(wslug === 'api-app', 'reserved slug "api" is renamed', wslug);
    s = await waitDeploy(web);
    ok(s.releases[0].status === 'live', 'web deploy live', JSON.stringify(s.releases[0]));
    const up = await waitFor(async () => (await req('GET', '/', { host: wslug + '.localhost' })).text.includes('Node web service is live'), 15000);
    ok(!!up, 'web service reachable through the proxy');
    r = await req('GET', '/s/' + wslug + '/health');
    ok(r.status === 200 && r.text === 'ok', 'path-based proxy works');
    r = await req('GET', `/api/services/${web}/metrics`);
    ok(r.json.pid > 0, 'metrics report a pid', r.text);

    console.log('Environment variables + auto-restart');
    const envCode = "require('http').createServer((q,s)=>s.end('VAL='+process.env.MY_VAR)).listen(process.env.PORT,'0.0.0.0');";
    await req('PUT', `/api/services/${web}/deploy-zip`, { raw: makeZip('envapp', { 'index.js': envCode, 'package.json': '{"scripts":{"start":"node index.js"}}' }) });
    await waitDeploy(web, 2);
    r = await req('PATCH', `/api/services/${web}`, { body: { env: { MY_VAR: 'hello-world' } } });
    ok(r.status === 200, 'env saved (service restarts)', r.text);
    ok(!!(await waitFor(async () => (await req('GET', '/', { host: wslug + '.localhost' })).text === 'VAL=hello-world', 15000)), 'service sees the env variable');
    const pid1 = (await req('GET', `/api/services/${web}/metrics`)).json.pid;
    try { process.kill(pid1, 'SIGKILL'); } catch (_) {}
    ok(!!(await waitFor(async () => { const p = (await req('GET', `/api/services/${web}/metrics`)).json.pid; return p && p !== pid1; }, 15000)), 'crashed service is restarted automatically');
    ok(!!(await waitFor(async () => (await req('GET', '/', { host: wslug + '.localhost' })).text === 'VAL=hello-world', 15000)), 'and serves traffic again');
    r = await req('POST', `/api/services/${web}/stop`, { body: {} });
    r = await req('GET', '/', { host: wslug + '.localhost' });
    ok(r.status === 503, 'stopped service returns 503');
    await req('POST', `/api/services/${web}/start`, { body: {} });
    ok(!!(await waitFor(async () => (await req('GET', '/', { host: wslug + '.localhost' })).text === 'VAL=hello-world', 15000)), 'start brings it back');

    console.log('Background worker / bot');
    r = await req('POST', '/api/services', { body: { name: 'tg bot', template: 'telegram-bot-node' } });
    const bot = r.json.service.id;
    await waitDeploy(bot);
    const logged = await waitFor(async () => (await req('GET', `/api/services/${bot}/logs`)).json.entries.some((e) => /BOT_TOKEN is not set/.test(e.m)), 15000);
    ok(!!logged, 'bot runs and its output lands in the logs');
    r = await req('GET', '/', { host: 'tg-bot.localhost' });
    ok(r.status === 404, 'workers have no public URL');
    ok((await req('GET', `/api/services/${bot}`)).json.runtime.status === 'running', 'worker status is running');

    console.log('Cron job');
    r = await req('POST', '/api/services', { body: { name: 'nightly', template: 'node-cron', cron: '0 3 * * *' } });
    const cron = r.json.service.id;
    await waitDeploy(cron);
    r = await req('POST', `/api/services/${cron}/run`, { body: {} });
    ok(r.status === 200, 'manual cron run starts', r.text);
    ok(!!(await waitFor(async () => (await req('GET', `/api/services/${cron}/logs`)).json.entries.some((e) => /Cron job ran at/.test(e.m)), 10000)), 'cron output captured');
    ok(!!(await waitFor(async () => (await req('GET', `/api/services/${cron}`)).json.runtime.lastRun, 8000)), 'last run recorded');
    r = await req('PATCH', `/api/services/${cron}`, { body: { cron: 'not a cron' } });
    ok(r.status === 400, 'invalid cron expression rejected');

    console.log('Python bot + SPA + custom domain + files');
    r = await req('POST', '/api/services', { body: { name: 'pybot', template: 'telegram-bot-python' } });
    const py = r.json.service.id; await waitDeploy(py);
    ok(!!(await waitFor(async () => (await req('GET', `/api/services/${py}/logs`)).json.entries.some((e) => /BOT_TOKEN is not set/.test(e.m)), 15000)), 'python bot runs');
    r = await req('POST', '/api/services', { body: { name: 'spa', type: 'static', publishDir: 'dist' } });
    const spa = r.json.service.id;
    await req('PATCH', `/api/services/${spa}`, { body: { spa: true, domains: ['app.example.com'] } });
    await req('PUT', `/api/services/${spa}/deploy-zip`, { raw: makeZip('spa', { 'dist/index.html': '<h1>SPA-ROOT</h1>' }) });
    await waitDeploy(spa);
    r = await req('GET', '/some/client/route', { host: 'app.example.com' });
    ok(r.status === 200 && r.text.includes('SPA-ROOT'), 'custom domain + SPA fallback');
    r = await req('GET', `/api/services/${spa}/files`);
    ok(r.json.some((f) => f.path === 'dist/index.html'), 'file browser lists files');
    r = await req('PUT', `/api/services/${spa}/file`, { body: { path: '../../../etc/x', content: 'hi' } });
    ok(r.status === 400, 'file editor blocks path traversal');
    r = await req('PUT', `/api/services/${spa}/file`, { body: { path: 'dist/index.html', content: '<h1>EDITED</h1>' } });
    r = await req('GET', '/', { host: 'app.example.com' });
    ok(r.text.includes('EDITED'), 'edited file is served immediately');

    console.log('API tokens, login, delete');
    r = await req('POST', '/api/tokens', { body: { name: 'ci' } });
    const tok = r.json.token;
    const saved = cookie; cookie = '';
    r = await req('GET', '/api/services', { headers: { authorization: 'Bearer ' + tok } });
    ok(r.status === 200 && Array.isArray(r.json), 'bearer token authenticates API calls');
    r = await req('PUT', `/api/services/${site}/deploy-zip`, { raw: makeZip('ci', { 'index.html': 'CI' }), headers: { authorization: 'Bearer ' + tok, 'x-requested-with': '' } });
    ok(r.status === 202, 'CI-style zip deploy with bearer token');
    await waitDeploy(site, 6);
    r = await req('POST', '/api/login', { body: { username: 'admin', password: 'wrong-pass' } });
    ok(r.status === 401, 'wrong password rejected');
    r = await req('POST', '/api/login', { body: { username: 'admin', password: 'supersecret1' } });
    ok(r.status === 200, 'login works'); cookie = r.headers['set-cookie'][0].split(';')[0] || saved;
    r = await req('DELETE', `/api/services/${bot}`);
    ok(r.status === 200 && !fs.existsSync(path.join(DATA, 'services', bot)), 'delete removes service and files');
    ok(!(await req('GET', '/api/services')).json.some((x) => x.id === bot), 'deleted service is gone from the list');

    console.log('Persistence across restart');
    srv.kill('SIGTERM'); await sleep(1500);
    const srv2 = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      env: { ...process.env, PORT: String(PORT), HOSTPAD_DATA_DIR: DATA, HOSTPAD_BASE_DOMAIN: 'localhost' }, stdio: 'ignore',
    });
    srv.kill = () => srv2.kill('SIGTERM');
    ok(!!(await waitFor(async () => (await req('GET', '/healthz')).status === 200, 8000)), 'server restarts');
    ok(!!(await waitFor(async () => (await req('GET', '/', { host: wslug + '.localhost' })).text === 'VAL=hello-world', 20000)), 'running services come back automatically after a restart');
    ok((await req('GET', '/api/services')).json.length >= 4, 'data persisted');
    srv2.kill('SIGTERM'); await sleep(1500);
  } catch (e) {
    failed++; console.log('  ✗ test crashed: ' + e.stack);
  }
  await finish();
})();
