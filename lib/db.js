'use strict';
const fs = require('fs');

/** Tiny JSON-file database with atomic, debounced writes. */
class DB {
  constructor(file) {
    this.file = file;
    this.data = { users: [], sessions: {}, tokens: [], services: [] };
    this.timer = null;
    this.load();
  }
  load() {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.data = Object.assign(this.data, j);
    } catch (e) {
      if (e.code !== 'ENOENT') {
        try { fs.copyFileSync(this.file, this.file + '.corrupt-' + Date.now()); } catch (_) {}
        console.error('[db] could not parse database, starting fresh:', e.message);
      }
    }
  }
  save() {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.saveNow(); }, 150);
  }
  saveNow() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
  service(id) { return this.data.services.find((s) => s.id === id); }
  serviceBySlug(slug) { return this.data.services.find((s) => s.slug === slug); }
  serviceByDomain(host) {
    return this.data.services.find((s) => Array.isArray(s.domains) && s.domains.includes(host));
  }
}

module.exports = { DB };
