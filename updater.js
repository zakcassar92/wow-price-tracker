// WoW Price Tracker - automatic updates from GitHub Releases
// Checks github.com/zakcassar92/wow-price-tracker for a newer release, downloads the installer,
// verifies its SHA-256 (listed in the release notes), installs it silently and restarts.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const REPO = 'zakcassar92/wow-price-tracker';

function newer(a, b) {   // is version a newer than b?
  const pa = String(a).replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0); }
  return false;
}

class Updater {
  constructor({ currentVersion, log, beforeInstall, onState }) {
    this.current = currentVersion;
    this.log = log || (() => {});
    this.beforeInstall = beforeInstall || (async () => {});
    this.onState = onState || (() => {});
    this.state = { checking: false, lastCheck: null, latest: null, message: '' };
    this.busy = false;
  }
  set(s) { Object.assign(this.state, s); this.onState(this.state); }

  async check(reason) {
    if (this.busy) return this.state;
    this.busy = true;
    this.set({ checking: true, message: 'Checking for updates…' });
    try {
      const r = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
        headers: { 'User-Agent': 'WoW-Price-Tracker/' + this.current, 'Accept': 'application/vnd.github+json' },
        signal: AbortSignal.timeout(30000)
      });
      if (r.status === 404) { this.set({ message: 'Up to date (no releases published yet)' }); return this.state; }
      if (!r.ok) throw new Error('GitHub HTTP ' + r.status);
      const rel = await r.json();
      const tag = String(rel.tag_name || '').replace(/^v/, '');
      this.set({ latest: tag });
      if (!newer(tag, this.current)) { this.set({ message: 'Up to date (version ' + this.current + ')' }); return this.state; }
      const asset = (rel.assets || []).find(a => /\.exe$/i.test(a.name));
      const sha = (String(rel.body || '').match(/sha256[:\s]+([a-f0-9]{64})/i) || [])[1];
      if (!asset || !sha) throw new Error('release ' + tag + ' has no installer or checksum');
      this.log(`update: version ${tag} found (${reason}), downloading`);
      this.set({ message: 'Downloading version ' + tag + '…' });
      const dl = await fetch(asset.browser_download_url, { headers: { 'User-Agent': 'WoW-Price-Tracker/' + this.current }, signal: AbortSignal.timeout(600000) });
      if (!dl.ok) throw new Error('download HTTP ' + dl.status);
      const buf = Buffer.from(await dl.arrayBuffer());
      const got = crypto.createHash('sha256').update(buf).digest('hex');
      if (got.toLowerCase() !== sha.toLowerCase()) throw new Error('downloaded installer failed its checksum, not installing');
      const dir = path.join(os.tmpdir(), 'wow-price-tracker-update');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'WoW-Price-Tracker-Setup-' + tag + '.exe');
      fs.writeFileSync(file, buf);
      this.log('update: installing version ' + tag);
      this.set({ message: 'Installing version ' + tag + '… the app restarts by itself' });
      await this.beforeInstall();
      // silent install; the installer closes this app, replaces it and starts the new version
      spawn(file, ['/S'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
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
