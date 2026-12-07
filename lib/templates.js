'use strict';
/** Starter projects so a brand-new user can get something live in one click. */

const STATIC_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>My HostPad site</title>
<link rel="stylesheet" href="style.css">
</head>
<body>
<main>
  <h1>It works \u{1F680}</h1>
  <p>This static site is hosted by your own HostPad server.</p>
  <p>Edit <code>index.html</code> in the Files tab, or upload a zip to deploy your own site.</p>
</main>
</body>
</html>
`;

const STATIC_CSS = `body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,sans-serif;background:#0f1220;color:#e8eaf6}
main{max-width:34rem;padding:2rem;text-align:center}
h1{font-size:2.4rem;margin:0 0 .5rem}
code{background:#1d2140;padding:.15rem .4rem;border-radius:.3rem}
`;

const NODE_WEB = `const http = require('http');
const port = process.env.PORT || 3000;
let hits = 0;

http.createServer((req, res) => {
  hits++;
  if (req.url === '/health') { res.writeHead(200); return res.end('ok'); }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end('<h1>Node web service is live</h1><p>Requests served: ' + hits + '</p>');
}).listen(port, '0.0.0.0', () => console.log('Listening on port ' + port));
`;

const NODE_WORKER = `// A background worker: no web port, just a long-running loop.
console.log('Worker started. Put your bot / queue consumer logic here.');
let n = 0;
setInterval(() => console.log('heartbeat #' + (++n) + ' at ' + new Date().toISOString()), 10000);
process.on('SIGTERM', () => { console.log('Shutting down'); process.exit(0); });
`;

const TG_NODE = `// Telegram bot, zero dependencies (Node 18+).
// 1) Create a bot with @BotFather and copy the token
// 2) In HostPad: Environment tab -> add BOT_TOKEN=<your token>, then restart
const TOKEN = process.env.BOT_TOKEN;
if (!TOKEN) {
  console.log('BOT_TOKEN is not set. Add it in the Environment tab, then restart this service.');
  setInterval(() => {}, 1 << 30); // stay alive so the log stays readable
} else {
  const api = (method, body) =>
    fetch('https://api.telegram.org/bot' + TOKEN + '/' + method, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    }).then((r) => r.json());

  const handle = async (msg) => {
    const text = (msg.text || '').trim();
    let reply = 'You said: ' + text;
    if (text === '/start') reply = 'Hello! I am running on HostPad. Try /ping or send any text.';
    else if (text === '/ping') reply = 'pong';
    await api('sendMessage', { chat_id: msg.chat.id, text: reply });
  };

  (async () => {
    const me = await api('getMe');
    if (!me.ok) { console.log('Telegram rejected the token:', me.description); process.exit(1); }
    console.log('Bot @' + me.result.username + ' is online');
    let offset = 0;
    for (;;) {
      try {
        const r = await api('getUpdates', { offset, timeout: 30 });
        if (!r.ok) { console.log('getUpdates failed:', r.description); await new Promise((s) => setTimeout(s, 5000)); continue; }
        for (const u of r.result) {
          offset = u.update_id + 1;
          if (u.message) await handle(u.message).catch((e) => console.log('handler error', e.message));
        }
      } catch (e) {
        console.log('network error:', e.message);
        await new Promise((s) => setTimeout(s, 5000));
      }
    }
  })();
}
`;

const PY_WEB = `import os
from http.server import BaseHTTPRequestHandler, HTTPServer

PORT = int(os.environ.get("PORT", "8000"))

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.end_headers()
        self.wfile.write(b"<h1>Python web service is live</h1>")

    def log_message(self, fmt, *args):
        print(fmt % args, flush=True)

print(f"Listening on port {PORT}", flush=True)
HTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
`;

const TG_PY = `"""Telegram bot, standard library only.
Add BOT_TOKEN in the Environment tab, then restart."""
import json, os, sys, time, urllib.request

TOKEN = os.environ.get("BOT_TOKEN")
if not TOKEN:
    print("BOT_TOKEN is not set. Add it in the Environment tab, then restart.", flush=True)
    while True:
        time.sleep(3600)

def api(method, payload=None, timeout=40):
    req = urllib.request.Request(
        f"https://api.telegram.org/bot{TOKEN}/{method}",
        data=json.dumps(payload or {}).encode(),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.load(r)

me = api("getMe")
print("Bot @%s is online" % me["result"]["username"], flush=True)
offset = 0
while True:
    try:
        for u in api("getUpdates", {"offset": offset, "timeout": 30}, 45)["result"]:
            offset = u["update_id"] + 1
            m = u.get("message")
            if not m:
                continue
            text = (m.get("text") or "").strip()
            reply = "pong" if text == "/ping" else "You said: " + text
            api("sendMessage", {"chat_id": m["chat"]["id"], "text": reply})
    except Exception as e:
        print("error:", e, flush=True)
        time.sleep(5)
`;

const CRON_JS = `console.log('Cron job ran at ' + new Date().toISOString());
`;

const TEMPLATES = {
  'static-site':      { title: 'Static website',        type: 'static', desc: 'HTML/CSS/JS site served directly.',            files: { 'index.html': STATIC_HTML, 'style.css': STATIC_CSS } },
  'node-web':         { title: 'Node.js web service',   type: 'web',    desc: 'HTTP server on $PORT.',                         files: { 'index.js': NODE_WEB, 'package.json': '{\n  "name": "web",\n  "version": "1.0.0",\n  "scripts": { "start": "node index.js" }\n}\n' } },
  'python-web':       { title: 'Python web service',    type: 'web',    desc: 'http.server on $PORT.',                         files: { 'main.py': PY_WEB } },
  'node-worker':      { title: 'Node.js background worker', type: 'worker', desc: 'Long-running process with no port.',        files: { 'worker.js': NODE_WORKER } },
  'telegram-bot-node':{ title: 'Telegram bot (Node.js)',type: 'worker', desc: 'Echo bot; set BOT_TOKEN. No dependencies.',     files: { 'bot.js': TG_NODE } },
  'telegram-bot-python':{ title: 'Telegram bot (Python)', type: 'worker', desc: 'Echo bot; set BOT_TOKEN. No dependencies.',   files: { 'bot.py': TG_PY } },
  'node-cron':        { title: 'Node.js cron job',      type: 'cron',   desc: 'Runs a script on a schedule.',                  files: { 'job.js': CRON_JS } },
};

const DEFAULT_START = {
  'node-web': 'node index.js',
  'node-worker': 'node worker.js',
  'telegram-bot-node': 'node bot.js',
  'telegram-bot-python': 'python3 bot.py',
  'python-web': 'python3 main.py',
  'node-cron': 'node job.js',
};

module.exports = { TEMPLATES, DEFAULT_START };
