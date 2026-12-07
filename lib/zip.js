'use strict';
/**
 * Pure-Node zip extractor (no dependencies, no `unzip` binary needed).
 * - blocks zip-slip (../ and absolute paths)
 * - skips symlinks
 * - caps total extracted size
 * - strips a single wrapping top-level folder (what GitHub / macOS zips produce)
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const MAX_TOTAL = 1024 * 1024 * 1024; // 1 GB extracted

function readEntries(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Not a valid .zip file');
  const total = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  if (total === 0xffff || p === 0xffffffff) throw new Error('ZIP64 archives are not supported');
  const entries = [];
  for (let i = 0; i < total; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('Corrupt zip directory');
    const madeBy = buf.readUInt16LE(p + 4);
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const elen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const ext = buf.readUInt32LE(p + 38);
    const lho = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nlen).replace(/\\/g, '/');
    entries.push({ name, method, csize, usize, lho, flags, mode: madeBy >> 8 === 3 ? ext >>> 16 : 0 });
    p += 46 + nlen + elen + clen;
  }
  return entries;
}

function extractZip(buf, dest, opts = {}) {
  const keep = new Set((opts.keepRoots || []).map((x) => String(x).replace(/^\.?\/+|\/+$/g, '')).filter(Boolean));
  let entries = readEntries(buf).filter(
    (e) => e.name && !e.name.startsWith('__MACOSX/') && !e.name.endsWith('.DS_Store')
  );
  if (!entries.length) throw new Error('The zip file is empty');

  // strip a single common root folder
  const first = entries[0].name.split('/')[0];
  const wrapped = !keep.has(first) && entries.some((e) => e.name.length > first.length + 1) && entries.every((e) => e.name.startsWith(first + '/'));
  const strip = wrapped ? first.length + 1 : 0;

  const root = path.resolve(dest);
  fs.mkdirSync(root, { recursive: true });
  let total = 0;
  let files = 0;

  for (const e of entries) {
    const rel = e.name.slice(strip);
    if (!rel) continue;
    if (rel.startsWith('/') || /^[a-zA-Z]:/.test(rel) || rel.split('/').includes('..')) {
      throw new Error('Unsafe path in zip: ' + e.name);
    }
    const target = path.resolve(root, rel);
    if (target !== root && !target.startsWith(root + path.sep)) throw new Error('Unsafe path in zip: ' + e.name);

    if (e.name.endsWith('/')) { fs.mkdirSync(target, { recursive: true }); continue; }
    if ((e.mode & 0o170000) === 0o120000) continue; // skip symlinks
    if (e.flags & 1) throw new Error('Encrypted zip files are not supported');

    total += e.usize;
    if (total > MAX_TOTAL) throw new Error('Zip is too large when extracted (limit 1 GB)');

    if (buf.readUInt32LE(e.lho) !== 0x04034b50) throw new Error('Corrupt zip entry: ' + e.name);
    const start = e.lho + 30 + buf.readUInt16LE(e.lho + 26) + buf.readUInt16LE(e.lho + 28);
    const raw = buf.subarray(start, start + e.csize);
    let data;
    if (e.method === 0) data = raw;
    else if (e.method === 8) data = zlib.inflateRawSync(raw);
    else throw new Error('Unsupported compression method ' + e.method + ' for ' + e.name);

    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
    if (e.mode & 0o111) fs.chmodSync(target, 0o755);
    files++;
  }
  return { files, bytes: total };
}

module.exports = { extractZip };
