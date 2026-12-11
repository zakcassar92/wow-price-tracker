// WoW Price Tracker - automatic updates from GitHub
// Every 15 minutes the app reads update.json from github.com/zakcassar92/wow-price-tracker.
// If it lists a newer version, the app downloads the listed app files, checks each one's SHA-256,
// copies them over its own program files and restarts. (The Electron runtime itself only changes
// with a full installer; update.json says when that is needed.)
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const REPO = 'zakcassar92/wow-price-tracker';
const RAW = `https://raw.githubusercontent.com/${REPO}`;

function newer(a, b) {   // is version a newer than b?
  const pa = String(a).replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0); }
  return false;
}

class Updater {
  constructor({ currentVersion, appDir, runtime, log, beforeInstall, restart, onState }) {
    this.current = currentVersion;
    this.appDir = appDir;                 // resources\app of the installed program
    this.runtime = runtime;               // process.versions.electron
    this.log = log || (() => {});
    this.beforeInstall = beforeInstall || (async () => {});
    this.restart = restart || (() => {});
    this.onState = onState || (() => {});
    this.state = { checking: false, lastCheck: null, latest: null, message: '' };
    this.busy = false;
  }
  set(s) { Object.assign(this.state, s); this.onState(this.state); }

  async get(url, json) {
    const r = await fetch(url + (url.includes('?') ? '&' : '?') + 't=' + Date.now(), {
      headers: { 'User-Agent': 'WoW-Price-Tracker/' + this.current, 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(60000)
    });
    if (!r.ok) throw new Error('HTTP ' + r.status + ' for ' + url.replace(RAW, ''));
    return json ? r.json() : Buffer.from(await r.arrayBuffer());
  }

  async check(reason) {
    if (this.busy) return this.state;
    this.busy = true;
    this.set({ checking: true, message: 'Checking for updates…' });
    try {
      let man;
      try { man = await this.get(`${RAW}/main/update.json`, true); }
      catch (e) { if (/HTTP 404/.test(e.message)) { this.set({ message: 'Up to date (version ' + this.current + ')' }); return this.state; } throw e; }
      this.set({ latest: man.version });
      if (!newer(man.version, this.current)) { this.set({ message: 'Up to date (version ' + this.current + ')' }); return this.state; }
      if (man.runtime && man.runtime !== this.runtime) {
        this.set({ message: `Version ${man.version} needs a full reinstall (new runtime). Ask Claude for the installer.` });
        return this.state;
      }
      if (!fs.existsSync(path.join(this.appDir, 'package.json'))) throw new Error('program folder not found: ' + this.appDir);
      this.log(`update: version ${man.version} found (${reason}), downloading ${man.files.length} files`);
      this.set({ message: 'Downloading version ' + man.version + '…' });
      const ref = man.ref || 'main';
      const staged = [];
      for (const f of man.files) {
        if (f.path.includes('..') || path.isAbsolute(f.path)) throw new Error('bad file path in update.json');
        const buf = await this.get(`${RAW}/${ref}/${f.path}`, false);
        const got = crypto.createHash('sha256').update(buf).digest('hex');
        if (got !== String(f.sha256).toLowerCase()) throw new Error(`${f.path} failed its checksum (GitHub may still be updating, will retry)`);
        staged.push([f.path, buf]);
      }
      // everything downloaded and verified: wait for any price update to finish, then swap the files in
      await this.beforeInstall();
      const backup = path.join(os.tmpdir(), 'wow-price-tracker-backup-' + this.current);
      for (const [rel, buf] of staged) {
        const dst = path.join(this.appDir, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        if (fs.existsSync(dst)) { fs.mkdirSync(path.dirname(path.join(backup, rel)), { recursive: true }); fs.copyFileSync(dst, path.join(backup, rel)); }
        fs.writeFileSync(dst + '.new', buf);
      }
      for (const [rel] of staged) { const dst = path.join(this.appDir, rel); fs.renameSync(dst + '.new', dst); }
      this.log(`update: installed version ${man.version}, restarting`);
      this.set({ message: 'Installed version ' + man.version + ', restarting…' });
      setTimeout(() => this.restart(man.version), 800);
      return this.state;
    } catch (e) {
      this.log('update check failed: ' + e.message);
      this.set({ message: 'Update check failed: ' + e.message });
      return this.state;
    } finally {
      this.busy = false;
      this.set({ checking: false, lastCheck: Math.floor(Date.now() / 1000) });
    }
  }
}

module.exports = { Updater, newer };
