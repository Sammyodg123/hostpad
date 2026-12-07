'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const zlib = require('zlib');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.map': 'application/json', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ttf': 'font/ttf', '.otf': 'font/otf', '.pdf': 'application/pdf', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.wasm': 'application/wasm', '.webmanifest': 'application/manifest+json',
  '.zip': 'application/zip', '.csv': 'text/csv; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
};
const COMPRESSIBLE = /^(text\/|application\/(json|xml|javascript)|image\/svg)/;

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function page(res, code, title, msg, extraHeaders = {}) {
  const body = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,sans-serif;background:#0f1220;color:#e8eaf6}
div{max-width:30rem;padding:2rem;text-align:center}h1{font-size:1.5rem;margin:.2rem 0 .6rem}p{color:#9aa3c7;line-height:1.5}small{color:#5c6592}</style>
<div><h1>${esc(title)}</h1><p>${esc(msg)}</p><small>HostPad</small></div>`;
  res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders });
  res.end(body);
}

function statFile(f) {
  try { const st = fs.statSync(f); return st.isFile() ? st : null; } catch (_) { return null; }
}
function isDir(f) { try { return fs.statSync(f).isDirectory(); } catch (_) { return false; } }

function sendFile(req, res, file, st, status = 200, cache = 'public, max-age=0, must-revalidate') {
  const ext = path.extname(file).toLowerCase();
  const type = MIME[ext] || 'application/octet-stream';
  const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  const headers = {
    'content-type': type, 'last-modified': st.mtime.toUTCString(), etag, 'cache-control': cache,
    'x-content-type-options': 'nosniff', vary: 'Accept-Encoding',
  };
  if (status === 200 && req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(); }
  const gz = COMPRESSIBLE.test(type) && st.size > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] || '') && req.method !== 'HEAD';
  if (gz) headers['content-encoding'] = 'gzip'; else headers['content-length'] = st.size;
  res.writeHead(status, headers);
  if (req.method === 'HEAD') return res.end();
  const rs = fs.createReadStream(file);
  rs.on('error', () => res.destroy());
  if (gz) rs.pipe(zlib.createGzip()).pipe(res); else rs.pipe(res);
}

/** Serve a static directory. opts.spa -> unknown routes fall back to index.html. */
function serveStatic(req, res, root, opts = {}) {
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { allow: 'GET, HEAD' }); return res.end(); }
  let p;
  try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch (_) { return page(res, 400, 'Bad request', 'Malformed URL.'); }
  if (p.includes('\0')) return page(res, 400, 'Bad request', 'Malformed URL.');
  // hide dotfiles/folders (.git, .env, ...) except .well-known
  if (p.split('/').some((seg) => seg.startsWith('.') && seg !== '' && seg !== '.well-known')) return notFound(req, res, root);
  const base = path.resolve(root);
  const file = path.resolve(base, '.' + p);
  if (file !== base && !file.startsWith(base + path.sep)) return page(res, 403, 'Forbidden', 'Access denied.');

  const candidates = [];
  if (isDir(file)) {
    if (!p.endsWith('/')) {
      res.writeHead(301, { location: p + '/' + (new URL(req.url, 'http://x').search || '') });
      return res.end();
    }
    candidates.push(path.join(file, 'index.html'));
  } else {
    candidates.push(file);
    if (!path.extname(file)) candidates.push(file + '.html');
  }
  for (const c of candidates) {
    const st = statFile(c);
    if (st) return sendFile(req, res, c, st, 200, opts.cache);
  }
  if (opts.spa && !path.extname(p)) {
    const idx = path.join(base, 'index.html');
    const st = statFile(idx);
    if (st) return sendFile(req, res, idx, st, 200, 'no-cache');
  }
  return notFound(req, res, base);
}

function notFound(req, res, root) {
  const f = path.join(root, '404.html');
  const st = statFile(f);
  if (st) return sendFile(req, res, f, st, 404, 'no-cache');
  return page(res, 404, '404 - Not found', 'The page you requested does not exist.');
}

/* --------------------------- reverse proxy --------------------------- */
function clientIp(req) { return (req.socket && req.socket.remoteAddress || '').replace(/^::ffff:/, ''); }

function proxyHttp(req, res, port, { publicProto = 'http' } = {}) {
  const ip = clientIp(req);
  const headers = { ...req.headers };
  headers['x-forwarded-for'] = (req.headers['x-forwarded-for'] ? req.headers['x-forwarded-for'] + ', ' : '') + ip;
  headers['x-forwarded-proto'] = req.headers['x-forwarded-proto'] || publicProto;
  headers['x-forwarded-host'] = req.headers['x-forwarded-host'] || req.headers.host || '';
  const up = http.request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers }, (pr) => {
    res.writeHead(pr.statusCode, pr.headers);
    pr.pipe(res);
  });
  up.on('error', () => {
    if (!res.headersSent) page(res, 502, 'Service unavailable', 'The service is not accepting connections yet. It may be starting, crashed or listening on the wrong port. Check its logs, and make sure it listens on the PORT environment variable.', { 'retry-after': '3' });
    else res.destroy();
  });
  res.on('close', () => up.destroy());
  req.pipe(up);
}

function proxyUpgrade(req, socket, head, port) {
  const up = net.connect(port, '127.0.0.1', () => {
    let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
    for (let i = 0; i < req.rawHeaders.length; i += 2) raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
    raw += `X-Forwarded-For: ${clientIp(req)}\r\n\r\n`;
    up.write(raw);
    if (head && head.length) up.write(head);
    socket.pipe(up).pipe(socket);
  });
  up.on('error', () => socket.destroy());
  socket.on('error', () => up.destroy());
  socket.on('close', () => up.destroy());
  up.on('close', () => socket.destroy());
}

module.exports = { serveStatic, proxyHttp, proxyUpgrade, page, MIME, clientIp };
