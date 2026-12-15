// WoW Price Tracker - collector (runs in the app's background process)
// Price data: Umbral Market, https://umbralmarket.com/forever (free; credit shown in the app).
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const os = require('os');

const BASE_URL = 'https://umbralmarket.com/api/forever/v1';
const HOUR = 3600, DAY = 86400;

function nowSec() { return Math.floor(Date.now() / 1000); }

class Collector {
  constructor(opts) {
    this.base = opts.baseDir;                 // e.g. %APPDATA%\WoW Price Tracker
    this.defaults = opts.defaultsDir;         // starter settings files shipped with the app
    this.version = opts.version || '2.0.0';
    this.ua = 'WoW-Price-Tracker/' + this.version + ' (personal desktop tracker)';
    this.data = path.join(this.base, 'data');
    this.trackDir = path.join(this.data, 'tracked');
    this.dailyDir = path.join(this.data, 'daily');
    this.scanDir = path.join(this.data, 'house_scans');
    this.logFile = path.join(this.data, 'log.txt');
    this.onLog = opts.onLog || (() => {});
    this.onDesktop = opts.onDesktop || null;   // (title, body, itemId, silent) -> Windows notification
    this.running = null;
    for (const d of [this.base, this.data, this.trackDir, this.dailyDir, this.scanDir]) fs.mkdirSync(d, { recursive: true });
    this.ensureUserFiles();
  }

  // ---------- small helpers ----------
  log(msg) {
    const d = new Date();
    const pad = n => String(n).padStart(2, '0');
    const line = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}  ${msg}`;
    try { fs.appendFileSync(this.logFile, line + '\r\n'); } catch (e) { }
    this.onLog(line);
  }
  trimLog() {
    try {
      const lines = fs.readFileSync(this.logFile, 'utf8').split(/\r?\n/);
      if (lines.length > 2000) fs.writeFileSync(this.logFile, lines.slice(-1500).join('\r\n'));
    } catch (e) { }
  }
  file(name) { return path.join(this.base, name); }
  read(p, dflt = '') { try { return fs.readFileSync(p, 'utf8'); } catch (e) { return dflt; } }
  write(p, text) { const tmp = p + '.tmp'; fs.writeFileSync(tmp, text); fs.renameSync(tmp, p); }
  ensureUserFiles() {
    for (const n of ['settings.ini', 'alerts.txt', 'tracked_items.txt']) {
      const dst = this.file(n), src = path.join(this.defaults, n);
      if (!fs.existsSync(dst) && fs.existsSync(src)) fs.copyFileSync(src, dst);
    }
  }
  settings() {
    const S = { Region: 'us', Set: 'A', Faction: 'alliance', House: '110', SavedVariables: 'auto', DashboardDays: '35', KeepHouseSnapshots: 'yes' };
    for (const l of this.read(this.file('settings.ini')).split(/\r?\n/)) {
      const t = l.trim();
      if (!t || t.startsWith('#') || !t.includes('=')) continue;
      const i = t.indexOf('=');
      S[t.slice(0, i).trim()] = t.slice(i + 1).trim();
    }
    return S;
  }
  saveSettings(obj) {
    const S = Object.assign(this.settings(), obj);
    const text = [
      '# WoW Price Tracker settings (edit them in the app: Settings tab)',
      '# Auction house (Umbral Market ids). US PvP Alliance = us, A, alliance, 110',
      'Region=' + S.Region, 'Set=' + S.Set, 'Faction=' + S.Faction, 'House=' + S.House, '',
      '# Folder with TradeSkillMaster.lua and "Auction snapshots" ("auto" = search the usual WoW folders)',
      'SavedVariables=' + S.SavedVariables, '',
      'DashboardDays=' + S.DashboardDays,
      'KeepHouseSnapshots=' + S.KeepHouseSnapshots, ''
    ].join('\r\n');
    this.write(this.file('settings.ini'), text);
  }
  trackedIds() {
    const ids = [];
    for (const l of this.read(this.file('tracked_items.txt')).split(/\r?\n/)) {
      const m = l.match(/^\s*(\d+)/);
      if (m && !ids.includes(+m[1])) ids.push(+m[1]);
    }
    return ids;
  }
  saveTracked(list) {   // list: [{id, name}]
    const lines = ['# Items with hourly price history (edit in the app: Settings tab or "Track hourly" on an item)'];
    for (const x of list) lines.push(String(x.id).padEnd(8) + '# ' + (x.name || '').replace(/[\r\n]/g, ' '));
    this.write(this.file('tracked_items.txt'), lines.join('\r\n') + '\r\n');
    for (const x of list) { try { fs.unlinkSync(path.join(this.trackDir, x.id + '.full')); } catch (e) { } }
  }

  async getJson(url) {
    let last;
    for (let i = 0; i < 3; i++) {
      try {
        const r = await fetch(url, { headers: { 'User-Agent': this.ua, 'Accept': 'application/json' }, signal: AbortSignal.timeout(120000) });
        if (!r.ok) throw new Error('HTTP ' + r.status + ' for ' + url.replace(BASE_URL, ''));
        return await r.json();
      } catch (e) { last = e; await new Promise(res => setTimeout(res, 5000 * (i + 1))); }
    }
    throw last;
  }

  readTracked(id) {
    const map = new Map();
    for (const l of this.read(path.join(this.trackDir, id + '.csv')).split(/\r?\n/)) {
      const m = l.match(/^(\d+),/);
      if (m) map.set(m[1], l);
    }
    return map;
  }
  writeTracked(id, map) {
    const keys = [...map.keys()].sort((a, b) => Number(a) - Number(b));
    this.write(path.join(this.trackDir, id + '.csv'), 'ts,minp,mkt,med,qty,src\r\n' + keys.map(k => map.get(k)).join('\r\n') + '\r\n');
  }

  findSavedVariables(S) {
    const sv = S.SavedVariables;
    if (sv && sv !== 'auto') return fs.existsSync(sv) ? sv : null;
    const roots = [];
    const pf86 = process.env['ProgramFiles(x86)'], pf = process.env['ProgramFiles'];
    if (pf86) roots.push(path.join(pf86, 'World of Warcraft', '_forever_'));
    if (pf) roots.push(path.join(pf, 'World of Warcraft', '_forever_'));
    for (const d of ['C', 'D', 'E', 'F']) { roots.push(`${d}:\\World of Warcraft\\_forever_`); roots.push(`${d}:\\Games\\World of Warcraft\\_forever_`); }
    for (const r of roots) {
      const acc = path.join(r, 'WTF', 'Account');
      let dirs = [];
      try { dirs = fs.readdirSync(acc, { withFileTypes: true }).filter(d => d.isDirectory()); } catch (e) { continue; }
      let best = null;
      for (const a of dirs) {
        const p = path.join(acc, a.name, 'SavedVariables');
        if (fs.existsSync(path.join(p, 'TradeSkillMaster.lua'))) return p;
        if (!best && fs.existsSync(path.join(p, 'Auctionator.lua'))) best = p;
      }
      if (best) return best;
    }
    return null;
  }

  // ---------- one run ----------
  run(reason) {
    if (this.running) return this.running;
    this.running = this._run(reason).finally(() => { this.running = null; });
    return this.running;
  }

  async _run(reason) {
    const S = this.settings();
    const tracked = this.trackedIds();
    const trackedSet = new Set(tracked.map(String));
    const q = 'region=' + encodeURIComponent(S.Region);
    const runStart = nowSec();
    const cat = new Map();   // id -> {name, minp, qty, spd, sr}
    let houseTs = null;
    const result = { ok: true, errors: [] };
    this.log(`---- run start (${reason || 'scheduled'}; ${tracked.length} tracked items, house ${S.House})`);

    // 1. whole-house latest scan
    try {
      const j = await this.getJson(`${BASE_URL}/items?${q}&set=${encodeURIComponent(S.Set)}&faction=${encodeURIComponent(S.Faction)}`);
      const fi = {}; j.fields.forEach((f, i) => fi[f] = i);
      houseTs = j.ts;
      if (j.scanned) fs.writeFileSync(path.join(this.data, 'house_scanned.txt'), String(j.scanned));
      const cols = ['id', 'name', 'q', 'cls', 'sub', 'ilvl', 'minp', 'mkt', 'med', 'qty', 'n', 'chg24', 'sold_per_day', 'sale_rate', 'avg_sale'];
      const s = v => v == null ? '' : String(v);
      const catLines = [cols.join(',')], scanLines = ['id,minp,mkt,med,qty'], trackedRows = new Map();
      for (const r of j.rows) {
        if (r[fi.bkey] !== '') continue;
        const id = String(r[fi.id]);
        catLines.push(cols.map(c => c === 'name' ? '"' + String(r[fi.name]).replace(/"/g, '""') + '"' : (c in fi ? s(r[fi[c]]) : '')).join(','));
        scanLines.push([id, s(r[fi.minp]), s(r[fi.mkt]), s(r[fi.med]), s(r[fi.qty])].join(','));
        cat.set(id, { name: r[fi.name], minp: r[fi.minp], qty: r[fi.qty], spd: r[fi.sold_per_day], sr: r[fi.sale_rate] });
        if (trackedSet.has(id)) trackedRows.set(id, r);
      }
      this.write(path.join(this.data, 'catalog.csv'), catLines.join('\r\n') + '\r\n');
      this.write(path.join(this.data, 'umbral_ts.txt'), String(houseTs));
      const bz = this.blizzardLast();
      if (bz && bz.ts > houseTs) {
        // Blizzard's direct snapshot is newer: keep its prices, use Umbral only for names, categories and sales rates
        this.overlayPrices(bz);
        for (const [id, c] of cat) { const p = bz.prices[id]; if (p) { c.minp = p[0]; c.qty = p[3]; } else { c.minp = null; c.qty = 0; } }
        this.log('umbral: item details refreshed; prices stay from Blizzard ' + new Date(bz.ts * 1000).toLocaleTimeString());
      } else {
        this.write(path.join(this.data, 'house_ts.txt'), String(houseTs));
        this.write(path.join(this.data, 'price_source.txt'), 'umbral');
      }
      if (S.KeepHouseSnapshots === 'yes') {
        const d = new Date(houseTs * 1000).toISOString();
        const dir = path.join(this.scanDir, d.slice(0, 7));
        fs.mkdirSync(dir, { recursive: true });
        const gz = path.join(dir, d.slice(0, 10) + '_' + d.slice(11, 13) + 'Z.csv.gz');
        if (!fs.existsSync(gz)) fs.writeFileSync(gz, zlib.gzipSync(scanLines.join('\r\n') + '\r\n'));
      }
      let added = 0;
      for (const id of (this.blizzardLive() ? [] : tracked)) {   // while Blizzard is live it records the points
        const r = trackedRows.get(String(id));
        if (!r) continue;
        const map = this.readTracked(id), k = String(houseTs);
        if (!map.has(k)) {
          map.set(k, [k, s(r[fi.minp]), s(r[fi.mkt]), s(r[fi.med]), s(r[fi.qty]), 's'].join(','));
          this.writeTracked(id, map); added++;
        }
      }
      this.log(`house scan ${new Date(houseTs * 1000).toLocaleString()}: ${j.rows.length} rows, tracked points added: ${added}`);
    } catch (e) { result.ok = false; result.errors.push('scan: ' + e.message); this.log('ERROR whole-house scan: ' + e.message); }

    // 2. fill gaps in tracked items from 7-day hourly history
    try {
      const ref = houseTs || runStart;
      let calls = 0, filled = 0;
      for (const id of tracked) {
        const fullFile = path.join(this.trackDir, id + '.full');
        const checked = Number(this.read(fullFile, '0').trim()) || 0;
        if (runStart - checked < 3 * HOUR) continue;
        const map = this.readTracked(id);
        const keys = [...map.keys()].map(Number).filter(t => t >= ref - 7 * DAY).sort((a, b) => a - b);
        let needs = keys.length === 0 || checked === 0 || ref - keys[keys.length - 1] > 3 * HOUR;
        for (let i = 1; i < keys.length && !needs; i++) if (keys[i] - keys[i - 1] > 3 * HOUR) needs = true;
        if (!needs) continue;
        const h = await this.getJson(`${BASE_URL}/history/${id}?${q}&house=${encodeURIComponent(S.House)}&period=7d`);
        calls++;
        let n = 0;
        const bTimes = [...map.entries()].filter(([, l]) => /,b$/.test(l)).map(([k]) => Number(k));
        for (const p of h.points || []) {
          if (!p || p[0] == null) continue;
          const k = String(p[0]);
          if (bTimes.some(t => Math.abs(t - p[0]) < 30 * 60)) continue;   // that hour already has Blizzard's own price
          if (!map.has(k)) { map.set(k, [k, ...p.slice(1, 5).map(v => v == null ? '' : String(v)), 'h'].join(',')); n++; }
        }
        if (n) this.writeTracked(id, map);
        fs.writeFileSync(fullFile, String(runStart));
        filled += n;
        await new Promise(res => setTimeout(res, 400));
      }
      if (calls) this.log(`gap fill: ${calls} items checked against hourly history, ${filled} points added`);
    } catch (e) { result.errors.push('gap fill: ' + e.message); this.log('ERROR gap fill: ' + e.message); }

    // 3. whole-house daily history (once a day)
    try {
      const lastFile = path.join(this.dailyDir, '_last_fetch.txt');
      const last = Number(this.read(lastFile, '0').trim()) || 0;
      if (runStart - last > 20 * HOUR) {
        const h = await this.getJson(`${BASE_URL}/history?${q}&house=${encodeURIComponent(S.House)}`);
        const out = h.days.map(() => ['id,minp,mkt,med,qty']);
        for (const [id, arr] of Object.entries(h.items)) {
          for (let d = 0; d < Math.min(arr.length, h.days.length); d++) {
            const p = arr[d];
            if (p) out[d].push([id, ...p.slice(0, 4).map(v => v == null ? '' : String(v))].join(','));
          }
        }
        h.days.forEach((day, d) => this.write(path.join(this.dailyDir, new Date(day * 1000).toISOString().slice(0, 10) + '.csv'), out[d].join('\r\n') + '\r\n'));
        fs.writeFileSync(lastFile, String(runStart));
        this.log(`daily history saved: ${h.days.length} days, ${Object.keys(h.items).length} items`);
      }
    } catch (e) { result.errors.push('daily: ' + e.message); this.log('ERROR daily history: ' + e.message); }

    // 4. alerts (needs this run's scan)
    try {
      if (this.blizzardLive()) this.log('alerts: checked on each Blizzard snapshot instead');
      else if (cat.size) await this.checkAlerts(cat, S);
      else this.log('alerts: skipped (no auction scan this run)');
    } catch (e) { result.errors.push('alerts: ' + e.message); this.log('ERROR alerts: ' + e.message); }

    fs.writeFileSync(path.join(this.data, 'last_run.txt'), String(nowSec()));
    this.trimLog();
    this.log('---- run end');
    return result;
  }

  // ---------- prices straight from Blizzard ----------
  blizzardLast() { try { return JSON.parse(this.read(path.join(this.data, 'blizzard_last.json'), 'null')); } catch (e) { return null; } }
  blizzardLive() { const b = this.blizzardLast(); return !!(b && Date.now() / 1000 - b.ts < 75 * 60 && this.read(path.join(this.data, 'blizzard_on.txt'), '') === '1'); }
  // put Blizzard's prices into catalog.csv (names, categories and sales rates stay from Umbral)
  overlayPrices(bz) {
    const lines = this.read(path.join(this.data, 'catalog.csv')).split(/\r?\n/).filter(Boolean);
    if (!lines.length) return;
    const head = lines[0].split(','), ix = {}; head.forEach((h, i) => ix[h] = i);
    const out = [lines[0]], seen = new Set();
    for (const l of lines.slice(1)) {
      // split keeping the quoted name intact
      const m = l.match(/^(\d+),("(?:[^"]|"")*"),(.*)$/); if (!m) { out.push(l); continue; }
      const id = m[1], rest = m[3].split(','), f = [id, m[2], ...rest]; seen.add(id);
      const p = bz.prices[id];
      f[ix.minp] = p ? p[0] : ''; f[ix.mkt] = p ? p[1] : ''; f[ix.med] = p ? p[2] : ''; f[ix.qty] = p ? p[3] : 0; f[ix.n] = p ? p[4] : 0;
      out.push(f.join(','));
    }
    for (const [id, p] of Object.entries(bz.prices)) if (!seen.has(id)) {
      const f = head.map(() => ''); f[ix.id] = id; f[ix.name] = '""'; f[ix.minp] = p[0]; f[ix.mkt] = p[1]; f[ix.med] = p[2]; f[ix.qty] = p[3]; f[ix.n] = p[4];
      out.push(f.join(','));
    }
    this.write(path.join(this.data, 'catalog.csv'), out.join('\r\n') + '\r\n');
    this.write(path.join(this.data, 'house_ts.txt'), String(bz.ts));
    this.write(path.join(this.data, 'price_source.txt'), 'blizzard');
  }
  // a new Blizzard snapshot: save prices, add tracked points, check alerts
  async applyBlizzard(snap) {
    const S = this.settings(), tracked = this.trackedIds();
    const prices = {}; for (const [id, p] of snap.prices) prices[id] = p;
    const bz = { ts: snap.ts, prices };
    this.write(path.join(this.data, 'blizzard_last.json'), JSON.stringify(bz));
    fs.writeFileSync(path.join(this.data, 'blizzard_on.txt'), '1');
    this.overlayPrices(bz);
    if (S.KeepHouseSnapshots === 'yes') {
      const d = new Date(snap.ts * 1000).toISOString(), dir = path.join(this.scanDir, d.slice(0, 7));
      fs.mkdirSync(dir, { recursive: true });
      const gz = path.join(dir, d.slice(0, 10) + '_' + d.slice(11, 13) + d.slice(14, 16) + 'Z-blizzard.csv.gz');
      if (!fs.existsSync(gz)) fs.writeFileSync(gz, zlib.gzipSync('id,minp,mkt,med,qty\r\n' + Object.entries(prices).map(([id, p]) => [id, p[0], p[1], p[2], p[3]].join(',')).join('\r\n') + '\r\n'));
    }
    let added = 0;
    for (const id of tracked) {
      const p = prices[String(id)]; if (!p) continue;
      const map = this.readTracked(id), k = String(snap.ts);
      // one point per hour: replace an Umbral point for the same hour
      for (const key of [...map.keys()]) if (Math.abs(Number(key) - snap.ts) < 30 * 60 && /,s$/.test(map.get(key))) map.delete(key);
      if (!map.has(k)) { map.set(k, [k, p[0], p[1], p[2], p[3], 'b'].join(',')); this.writeTracked(id, map); added++; }
    }
    // alerts use these prices with names and sales rates from the catalog
    const cat = new Map();
    for (const l of this.read(path.join(this.data, 'catalog.csv')).split(/\r?\n/).slice(1)) {
      const m = l.match(/^(\d+),"((?:[^"]|"")*)",(.*)$/); if (!m) continue;
      const f = m[3].split(','); // q,cls,sub,ilvl,minp,mkt,med,qty,n,chg24,sold_per_day,sale_rate,avg_sale
      const num = v => v === '' || v == null ? null : Number(v);
      cat.set(m[1], { name: m[2].replace(/""/g, '"') || ('Item ' + m[1]), minp: num(f[4]), qty: num(f[7]) || 0, spd: num(f[10]), sr: num(f[11]) });
    }
    this.log(`blizzard snapshot ${new Date(snap.ts * 1000).toLocaleTimeString()}: ${Object.keys(prices).length} items, tracked points added: ${added}`);
    try { await this.checkAlerts(cat, S); } catch (e) { this.log('ERROR alerts: ' + e.message); }
    fs.writeFileSync(path.join(this.data, 'last_run.txt'), String(nowSec()));
  }

  // ---------- your WoW files ----------
  readWowFiles(S, trackedSet) {
    const out = { sv: null, tsmParts: [], tsmFileTime: null, snapshots: {}, inventory: [], money: {}, names: {} };
    try {
      const sv = this.findSavedVariables(S);
      out.sv = sv;
      if (!sv) return out;
      const tsmFile = path.join(sv, 'TradeSkillMaster.lua');
      if (fs.existsSync(tsmFile)) {
        const text = fs.readFileSync(tsmFile, 'latin1');
        const re = /\["(r@[^"]*@internalData@csv(Buys|Sales|Expired|Cancelled))"\]\s*=\s*"((?:[^"\\]|\\[\s\S])*)"/g;
        let m;
        while ((m = re.exec(text))) out.tsmParts.push({ key: m[1], kind: m[2], lua: m[3] });
        out.tsmFileTime = Math.floor(fs.statSync(tsmFile).mtimeMs / 1000);
        // inventory per character: bags, bank, reagent bank, mail, auctions (TSM keeps these when its inventory tracking sees them)
        const inv = /\["([a-z])@([^@"]*)@internalData@(bagQuantity|bankQuantity|reagentBankQuantity|mailQuantity|auctionQuantity)"\]\s*=\s*\{([^{}]*)\}/g;
        let mi;
        while ((mi = inv.exec(text))) {
          const items = {}; let n = 0;
          const ent = /\["i:(\d+)[^"]*"\]\s*=\s*(\d+)/g; let me;
          while ((me = ent.exec(mi[4]))) { items[me[1]] = (items[me[1]] || 0) + Number(me[2]); n++; }
          if (n) out.inventory.push({ owner: mi[2], where: mi[3].replace('Quantity', ''), items });
        }
        const mon = /\["([a-z])@([^@"]*)@internalData@money"\]\s*=\s*(\d+)/g;
        while ((mi = mon.exec(text))) out.money[mi[2]] = Number(mi[3]);
      }
      // TSM often keeps a stale gold figure (0 for some characters). Bagnon (BagBrother.lua) saves each character's
      // gold every time WoW saves, so prefer it when it's there.
      try {
        const bb = path.join(sv, 'BagBrother.lua');
        if (fs.existsSync(bb)) for (const [realm, who, copper, faction] of Collector.bagnonMoney(fs.readFileSync(bb, 'utf8'))) {
          const ks = Object.keys(out.money).filter(k => k.split(' - ')[0] === who);
          const key = ks.find(k => k.endsWith(' - ' + realm)) || ks[0] || (copper > 0 ? `${who} - ${faction} - ${realm}` : null);
          if (key) out.money[key] = copper;
        }
      } catch (e) { this.log('could not read BagBrother.lua: ' + e.message); }
      // item names from the AH Item Info addon, for items that aren't on the auction house right now
      const aii = path.join(sv, 'AHItemInfo.lua');
      if (fs.existsSync(aii)) {
        const t = fs.readFileSync(aii, 'utf8');
        const blk = /\[(\d+)\]\s*=\s*\{([^{}]*)\}/g; let mb;
        while ((mb = blk.exec(t))) { const nm = mb[2].match(/\["n"\]\s*=\s*"((?:[^"\\]|\\.)*)"/); if (nm) out.names[mb[1]] = nm[1].replace(/\\(.)/g, '$1'); }
      }
      // Exact AH purchase log from AH Item Info 1.1+ (TSM loses part of some buys from several sellers).
      // From the moment that log starts, it replaces TSM's auction house buys; TSM still supplies sales and older buys.
      try { this.mergeBuyLog(out, fs.existsSync(aii) ? fs.readFileSync(aii, 'utf8') : ''); } catch (e) { this.log('could not read the AH Item Info buy log: ' + e.message); }
      const sdir = path.join(sv, 'Auction snapshots');
      if (fs.existsSync(sdir)) {
        for (const f of fs.readdirSync(sdir).filter(f => /^Auctionator scan .*\.csv$/.test(f)).sort()) {
          const keep = fs.readFileSync(path.join(sdir, f), 'utf8').split(/\r?\n/).filter(l => trackedSet.has(l.split(',')[0].replace(/"/g, '')));
          out.snapshots[f] = keep.join('\n') + '\n';
        }
      }
    } catch (e) { this.log('ERROR reading your WoW files: ' + e.message); }
    return out;
  }

  // BrotherBags = { [realm] = { [character] = { ..., money = n, faction = bool } } }  ->  [realm, character, copper, faction]
  static bagnonMoney(text) {
    const out = []; let depth = 0, realm = null, who = null, money = null, faction = 'Alliance';
    const flush = () => { if (realm && who && money != null) out.push([realm, who, money, faction]); };
    for (const line of text.split(/\r?\n/)) {
      const key = (line.match(/^\s*\["([^"]*)"\]\s*=/) || [])[1];
      if (key != null && depth === 1 && /\{\s*$/.test(line)) realm = key;
      else if (key != null && depth === 2 && /\{\s*$/.test(line)) { who = key; money = null; faction = 'Alliance'; }
      else if (depth === 3 && key === 'money') money = Number((line.match(/=\s*(\d+)/) || [])[1]);
      else if (depth === 3 && key === 'faction') faction = /true/.test(line) ? 'Alliance' : 'Horde';
      const opens = (line.match(/\{/g) || []).length, closes = (line.match(/\}/g) || []).length;
      if (depth === 3 && depth + opens - closes === 2) { flush(); who = null; }
      depth += opens - closes;
    }
    return out.filter(r => !/\*$/.test(r[1]));
  }

  // AHItemInfoDB.buyLogStart = t, AHItemInfoDB.buyLog = { "time,itemID,qty,unit,paid,kind,character,quoted", ... }
  mergeBuyLog(out, text) {
    const start = Number((text.match(/\["buyLogStart"\]\s*=\s*(\d+)/) || [])[1]);
    if (!start) return this.mergeSaleLog(out, text, 'PvP');
    const lines = [];
    const blk = text.match(/\["buyLog"\]\s*=\s*\{([^{}]*)\}/);
    if (blk) for (const m of blk[1].matchAll(/"(\d+),(\d+),(\d+),(\d+),(\d+),(\w+),([^",]*)(?:,[^"]*)?"/g)) {
      const [, t, id, qty, unit, , , who] = m;
      lines.push([`i:${id}`, qty, qty, unit, 'AH (exact log)', who.replace(/-.*/, ''), t, 'Auction'].join(','));
    }
    for (const p of out.tsmParts) {
      if (p.kind !== 'Buys') continue;
      const rows = p.lua.split('\\n'); const head = rows[0].split(','); const ti = head.indexOf('time'), si = head.indexOf('source');
      p.lua = [rows[0], ...rows.slice(1).filter(r => { const f = r.split(','); const src = si >= 0 ? (f[si] || '').trim() : 'Auction';
        return !(Number(f[ti]) >= start && (src === 'Auction' || src === '')); })].join('\\n');
    }
    const realm = ((out.tsmParts.find(p => p.kind === 'Buys') || {}).key || '').match(/^r@([^@]*)@/);
    out.tsmParts.push({ key: `r@${realm ? realm[1] : 'PvP'}@ahinfo@csvBuys`, kind: 'Buys', lua: ['itemString,stackSize,quantity,price,otherPlayer,player,time,source', ...lines].join('\\n') });
    out.buyLogStart = start;
    this.mergeSaleLog(out, text, realm ? realm[1] : 'PvP');
  }

  // AHItemInfoDB.saleLogStart = t, AHItemInfoDB.saleLog = { "saleTime,itemID,qty,unitPrice,salePrice,received,buyer,character,itemName", ... }
  // Sales are logged when their gold is taken from the mailbox. TSM's AH sales from the log's start (or its earliest sale, if older)
  // are dropped so nothing is counted twice.
  mergeSaleLog(out, text, realm) {
    const start = Number((text.match(/\["saleLogStart"\]\s*=\s*(\d+)/) || [])[1]);
    if (!start) return;
    // TSM's own AH sales, to fill in lines that addon 1.2.0 logged without a correct price
    const tsmSales = [];
    for (const p of out.tsmParts) if (p.kind === 'Sales' && !p.key.includes('@ahinfo@')) {
      const rows = Collector.luaUnescape(p.lua).split('\n'); const hx = {}; rows[0].split(',').forEach((h, i) => hx[h.trim()] = i);
      for (const r of rows.slice(1)) { const f = r.split(','); const m = (f[hx.itemString] || '').match(/^i:(\d+)/); if (m) tsmSales.push({ id: m[1], qty: Number(f[hx.quantity]), price: Number(f[hx.price]), t: Number(f[hx.time]) }); }
    }
    const lines = []; let cutoff = start;
    const blk = text.match(/\["saleLog"\]\s*=\s*\{([^{}]*)\}/);
    if (blk) for (const m of blk[1].matchAll(/"(\d+),(\d+),(\d+),(\d+),(\d+),(\d+),([^",]*),([^",]*),?([^",]*),?(v2)?"/g)) {
      let [, t, id, qty, unit, , , buyer, who] = m;
      if (id === '0') { this.log('sale log: no item ID for ' + m[9]); continue; }
      if (!m[10]) {   // logged by addon 1.2.0: price unreliable, take TSM's record of the same sale
        const hit = tsmSales.find(x => x.id === id && x.qty === Number(qty) && Math.abs(x.t - Number(t)) < 300);
        if (!hit) { this.log('sale log: no price for ' + qty + ' x ' + m[9] + ' (logged by addon 1.2.0)'); continue; }
        unit = hit.price;
      }
      cutoff = Math.min(cutoff, Number(t));
      // price = what you got per item after the AH cut, the same way TSM records sales
      lines.push([`i:${id}`, qty, qty, unit, buyer || 'Multiple Buyers', who.replace(/-.*/, ''), t, 'Auction'].join(','));
    }
    for (const p of out.tsmParts) {
      if (p.kind !== 'Sales' || p.key.includes('@ahinfo@')) continue;
      const rows = p.lua.split('\\n'); const head = rows[0].split(','); const ti = head.indexOf('time'), si = head.indexOf('source');
      p.lua = [rows[0], ...rows.slice(1).filter(r => { const f = r.split(','); const src = si >= 0 ? (f[si] || '').trim() : 'Auction';
        return !(Number(f[ti]) >= cutoff && (src === 'Auction' || src === '')); })].join('\\n');
    }
    out.tsmParts.push({ key: `r@${realm}@ahinfo@csvSales`, kind: 'Sales', lua: ['itemString,stackSize,quantity,price,otherPlayer,player,time,source', ...lines].join('\\n') });
    out.saleLogStart = start;
  }

  static luaUnescape(s) {
    return s.replace(/\\(\d{1,3}|n|r|t|\\|"|'|\n)/g, (m, g) => {
      if (g === 'n' || g === '\n') return '\n'; if (g === 'r') return '\r'; if (g === 't') return '\t';
      if (/^\d+$/.test(g)) return String.fromCharCode(parseInt(g, 10)); return g;
    });
  }

  holdingsFromTsm(parts) {
    const recs = [];
    for (const p of parts) {
      if (p.kind !== 'Buys' && p.kind !== 'Sales') continue;
      const lines = Collector.luaUnescape(p.lua).split('\n');
      const hx = {}; (lines[0] || '').split(',').forEach((h, i) => hx[h.trim()] = i);
      if (!('itemString' in hx && 'quantity' in hx && 'price' in hx && 'time' in hx)) continue;
      for (const l of lines.slice(1)) {
        const f = l.split(','); const m = (f[hx.itemString] || '').match(/^i:(\d+)/);
        if (!m) continue;
        const src = 'source' in hx ? (f[hx.source] || '').trim() : '';
        if (src && src !== 'Auction') continue;                                   // vendor trades don't count
        if (p.kind === 'Buys' && !(Number(f[hx.price]) > 0)) continue;           // buys need a recorded price
        recs.push({ kind: p.kind, id: m[1], qty: Number(f[hx.quantity]) || 0, price: Number(f[hx.price]) || 0, time: Number(f[hx.time]) || 0 });
      }
    }
    recs.sort((a, b) => a.time - b.time);
    // average cost per item: buys move the average, sales take items out at the average
    const pos = new Map();
    for (const r of recs) {
      if (!pos.has(r.id)) pos.set(r.id, { q: 0, c: 0 });
      const P = pos.get(r.id);
      if (r.kind === 'Buys') { P.q += r.qty; P.c += r.qty * r.price; }
      else { const m = Math.min(r.qty, P.q); if (m > 0) { const avg = P.c / P.q; P.q -= m; P.c -= avg * m; if (P.q <= 0) { P.q = 0; P.c = 0; } } }
    }
    const out = [];
    for (const [id, P] of pos) if (P.q > 0) out.push({ id, qty: P.q, avg: P.c / P.q });
    return out;
  }

  // ---------- alerts ----------
  static parseMoney(t) {
    if (t == null) return null; t = String(t).trim().toLowerCase().replace(/[\s,]+/g, ''); if (!t) return null;
    let m = t.match(/^(\d+(?:\.\d+)?)g$/); if (m) return Math.round(parseFloat(m[1]) * 10000);
    m = t.match(/^(?:(\d+)g)?(?:(\d+)s)?(?:(\d+)c)?$/); if (m && (m[1] || m[2] || m[3])) return (+(m[1] || 0)) * 10000 + (+(m[2] || 0)) * 100 + (+(m[3] || 0));
    if (/^\d+$/.test(t)) return +t; return null;
  }
  // short gold for notifications: 1g 51s 55c -> 1.52g, 434g 81s -> 435g, 45c -> 45c
  static g(c) {
    if (c == null) return '-'; c = Math.round(c);
    if (c < 100) return c + 'c';
    const v = c / 10000;
    return (v >= 100 ? Math.round(v).toString() : v >= 10 ? v.toFixed(1) : v.toFixed(2)) + 'g';
  }
  static n(x) { x = Number(x) || 0; return x >= 10000 ? Math.round(x / 1000) + 'k' : x >= 1000 ? (x / 1000).toFixed(1).replace(/\.0$/, '') + 'k' : String(Math.round(x)); }
  static fmtMoney(c) {
    if (c == null) return '-'; c = Math.round(c);
    const g = Math.floor(c / 10000), s = Math.floor((c % 10000) / 100), cp = c % 100, p2 = n => String(n).padStart(2, '0');
    if (g > 0) return g < 10 ? `${g}g ${p2(s)}s ${p2(cp)}c` : `${g}g ${p2(s)}s`;
    if (s > 0) return `${s}s ${p2(cp)}c`;
    return `${cp}c`;
  }
  alertConfig() {
    const cfg = { ntfy_server: 'https://ntfy.sh', ntfy_topic: '', holdings: 'on', deals: 'on', deal_discount: '30', deal_min_sold_per_day: '150', deal_min_sale_rate: '50', deal_min_price: '10s', quiet_hours: '', targets: [], errors: [], holdModes: {} };
    for (const raw of this.read(this.file('alerts.txt')).split(/\r?\n/)) {
      const t = raw.trim(); if (!t || t.startsWith('#')) continue;
      let m = t.match(/^(\d+)\s+(below|under|above|over)\s+([0-9gsc.\s]+?)\s*(#.*)?$/i);
      if (m) { const p = Collector.parseMoney(m[3]); if (p == null) cfg.errors.push(t); else cfg.targets.push({ id: m[1], dir: /above|over/i.test(m[2]) ? 'above' : 'below', price: p }); continue; }
      m = t.match(/^hold\s+(\d+)\s+(be|20)\b/i);
      if (m) { cfg.holdModes[m[1]] = m[2].toLowerCase(); continue; }
      m = t.match(/^([a-z_]+)\s*=\s*([^#]*?)\s*(#.*)?$/i);
      if (m) { cfg[m[1]] = m[2]; continue; }
      cfg.errors.push(t);
    }
    return cfg;
  }
  // quiet hours: no sound on the PC or phone. Blank = 22-7 (10pm to 7am); "off" = never quiet
  quiet(cfg) {
    const q = String(cfg.quiet_hours == null ? '' : cfg.quiet_hours).trim();
    if (/^off$/i.test(q)) return false;
    const m = (q || '22-7').match(/^\s*(\d{1,2})\s*-\s*(\d{1,2})\s*$/); if (!m) return false;
    const a = +m[1], b = +m[2], h = new Date().getHours();
    return a <= b ? (h >= a && h < b) : (h >= a || h < b);
  }
  async sendNtfy(cfg, title, body, click, tags) {
    const topic = String(cfg.ntfy_topic || '').trim();
    if (!topic) throw new Error('no ntfy topic set');
    const headers = { 'User-Agent': this.ua, 'Title': title.replace(/[^\x20-\x7E]/g, '?'), 'Priority': this.quiet(cfg) ? '2' : '3', 'Content-Type': 'text/plain; charset=utf-8' };
    if (tags) headers.Tags = tags;
    if (click) headers.Click = click;
    const r = await fetch(String(cfg.ntfy_server || 'https://ntfy.sh').replace(/\/+$/, '') + '/' + encodeURIComponent(topic), { method: 'POST', headers, body, signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error('ntfy HTTP ' + r.status);
  }
  async testAlert() {
    const cfg = this.alertConfig();
    const body = `Alerts are working. ${cfg.targets.length} price targets set.`;
    if (cfg.desktop_alerts !== 'off' && this.onDesktop) this.onDesktop('WoW Price Tracker test', body, null, this.quiet(cfg));
    if (String(cfg.ntfy_topic || '').trim()) await this.sendNtfy(cfg, 'WoW Price Tracker test', body, 'https://umbralmarket.com/forever', 'white_check_mark');
  }

  async checkAlerts(cat, S) {
    const cfg = this.alertConfig();
    for (const e of cfg.errors) this.log('alerts: line not understood: ' + e);
    const phone = !!String(cfg.ntfy_topic || '').trim(), desktop = cfg.desktop_alerts !== 'off' && !!this.onDesktop;
    if (!phone && !desktop) { this.log('alerts: off (no ntfy topic and PC alerts off)'); return; }
    const stateFile = path.join(this.data, 'alert_state.txt');
    const state = new Map();
    for (const l of this.read(stateFile).split(/\r?\n/)) { const p = l.split('\t'); if (p.length >= 2) state.set(p[0], Number(p[1])); }
    const stamp = nowSec();
    const url = id => 'https://umbralmarket.com/forever/item/' + id;
    const fm = Collector.g, nn = Collector.n;
    const send = [];

    // 1. your targets
    const hits = []; let firstId = null;
    for (const tg of cfg.targets) {
      const c = cat.get(String(tg.id)); if (!c || c.minp == null) continue;
      const key = `target|${tg.id}|${tg.dir}|${tg.price}`;
      const price = c.minp;
      const hit = tg.dir === 'below' ? price <= tg.price : price >= tg.price;
      const rearm = tg.dir === 'below' ? price > tg.price * 1.03 : price < tg.price * 0.97;
      if (hit && !state.has(key)) { hits.push({ key, id: tg.id, text: `${c.name} ${fm(price)} (target ${tg.dir === 'below' ? '<' : '>'}${fm(tg.price)}) · ${nn(c.qty)} listed`, short: `${c.name} ${fm(price)}` }); firstId = firstId || tg.id; }
      else if (rearm && state.has(key)) state.delete(key);
    }
    if (hits.length === 1) send.push([hits[0].short + ' - target hit', hits[0].text, url(firstId), 'dart', hits.map(h => h.key)]);
    else if (hits.length > 1) send.push([hits.length + ' price targets hit', hits.map(h => h.text).join('\n'), url(firstId), 'dart', hits.map(h => h.key)]);

    // 2. holdings
    if (cfg.holdings === 'on') {
      const wow = this.readWowFiles(S, new Set());
      for (const h of this.holdingsFromTsm(wow.tsmParts)) {
        const c = cat.get(h.id); if (!c || c.minp == null) continue;
        const price = c.minp, be = h.avg / 0.95, t20 = h.avg * 1.2 / 0.95;
        const base = `hold|${h.id}|${Math.round(h.qty)}|${Math.round(h.avg)}`, k20 = base + '|20', kbe = base + '|be';
        const txt = `You hold ${nn(h.qty)} @ ${fm(h.avg)} · BE ${fm(be)} · +20% ${fm(t20)}`;
        const mode = (cfg.holdModes || {})[h.id];   // 'be' = get out at break-even, '20' = only +20%, none = both
        if (mode === 'be') {
          if (price >= be && !state.has(kbe)) send.push([`SELL ${c.name} ${fm(price)} - back to break-even`, `Sell your ${nn(h.qty)} now to get out without a loss · ${txt}`, url(h.id), 'rotating_light', [kbe, k20]]);
        } else if (price >= t20 && !state.has(k20)) { send.push([`${c.name} ${fm(price)} - +20% hit`, `Now ${fm(price)} · ${txt}`, url(h.id), 'moneybag', [k20, kbe]]); }
        else if (mode !== '20' && price >= be && !state.has(kbe)) { send.push([`${c.name} ${fm(price)} - above break-even`, `Now ${fm(price)} · ${txt}`, url(h.id), 'chart_with_upwards_trend', [kbe]]); }
        if (price < be * 0.97) state.delete(kbe);
        if (price < t20 * 0.97) state.delete(k20);
      }
    }

    // 3. deals
    if (cfg.deals === 'on') {
      const disc = parseFloat(cfg.deal_discount) || 30, minSpd = parseFloat(cfg.deal_min_sold_per_day) || 0, minSr = parseFloat(cfg.deal_min_sale_rate) || 0;
      const minP = Collector.parseMoney(cfg.deal_min_price) ?? 1000, limit = 1 - disc / 100;
      const cand = new Map();
      const skip = n => /\bwrit\b/i.test(n || '');   // no writs (Craftsman's Writ: …, Sealed …'s Writ)
      for (const [id, c] of cat) if (!skip(c.name) && c.minp != null && c.minp >= minP && (c.spd || 0) >= minSpd && (c.sr || 0) * 100 >= minSr) cand.set(id, []);
      const today = new Date().toISOString().slice(0, 10);
      const files = fs.readdirSync(this.dailyDir).filter(f => /^\d{4}-\d{2}-\d{2}\.csv$/.test(f) && f.slice(0, 10) !== today).sort().slice(-14);
      if (files.length >= 10 && cand.size) {
        for (const f of files) for (const l of this.read(path.join(this.dailyDir, f)).split(/\r?\n/)) {
          const i = l.indexOf(','); if (i <= 0) continue; const id = l.slice(0, i);
          const L = cand.get(id); if (!L) continue;
          const v = parseFloat(l.slice(i + 1, l.indexOf(',', i + 1))); if (isFinite(v)) L.push(v);
        }
        const med = a => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
        const deals = [];
        for (const [id, vals] of cand) {
          if (vals.length < 10) continue;
          const m14 = med(vals), recent = med(vals.slice(-3)), ratio = cat.get(id).minp / m14, key = 'deal|' + id;
          if (ratio <= limit && recent >= 0.85 * m14) { if (!state.has(key)) deals.push([ratio, id, m14]); }
          else if (ratio > limit + 0.1) state.delete(key);
        }
        if (deals.length) {
          deals.sort((a, b) => a[0] - b[0]);
          const lines = deals.slice(0, 6).map(d => { const c = cat.get(d[1]); return `${c.name} ${fm(c.minp)} (${Math.round((d[0] - 1) * 100)}%, usually ${fm(d[2])}) · ${nn(c.spd)}/day`; });
          if (deals.length > 6) lines.push(`+${deals.length - 6} more in the app`);
          send.push([deals.length > 1 ? deals.length + ' deals on the AH' : `Deal: ${cat.get(deals[0][1]).name} ${fm(cat.get(deals[0][1]).minp)}`, lines.join('\n'), url(deals[0][1]), 'shopping_cart', deals.map(d => 'deal|' + d[1])]);
        }
      }
    }

    let sent = 0;
    for (const m of send) {
      let ok = false;
      if (desktop) { try { this.onDesktop(m[0], m[1], (String(m[2]).match(/item\/(\d+)/) || [])[1] || null, this.quiet(cfg)); ok = true; } catch (e) { this.log('ERROR showing PC alert: ' + e.message); } }
      try {
        if (phone) await this.sendNtfy(cfg, m[0], m[1], m[2], m[3]);
        ok = true;
      } catch (e) { this.log('ERROR sending phone alert: ' + e.message); }
      try {
        if (!ok) continue;
        sent++;
        for (const k of m[4] || []) state.set(k, stamp);
        const d = new Date(), p2 = n => String(n).padStart(2, '0');
        fs.appendFileSync(path.join(this.data, 'alerts_log.txt'), `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}  ${m[0]} | ${m[1].replace(/\n/g, ' / ')}\r\n`);
      } catch (e) { this.log('ERROR sending alert: ' + e.message); }
    }
    const cut = stamp - 3 * DAY;
    fs.writeFileSync(stateFile, [...state].filter(([, t]) => t >= cut).map(([k, t]) => k + '\t' + t).join('\r\n'));
    this.log(`alerts: ${sent} sent (${cfg.targets.length} targets set)`);
  }

  // ---------- data for the window ----------
  buildData() {
    const S = this.settings();
    const tracked = this.trackedIds();
    const trackedSet = new Set(tracked.map(String));
    const wow = this.readWowFiles(S, trackedSet);
    const trackedTexts = {};
    for (const id of tracked) { const t = this.read(path.join(this.trackDir, id + '.csv'), null); if (t) trackedTexts[id] = t; }
    const n = parseInt(S.DashboardDays, 10) || 35;
    const daily = {};
    for (const f of fs.readdirSync(this.dailyDir).filter(f => /^\d{4}-\d{2}-\d{2}\.csv$/.test(f)).sort().slice(-n)) daily[f.slice(0, 10)] = this.read(path.join(this.dailyDir, f));
    const tsm = wow.tsmParts.slice();
    if (wow.tsmFileTime) tsm.push({ key: '_file_time', kind: 'meta', lua: String(wow.tsmFileTime) });
    const lastRun = Number(this.read(path.join(this.data, 'last_run.txt'), '0')) || 0;
    const logLines = this.read(this.logFile).split(/\r?\n/).filter(Boolean);
    return {
      generated: lastRun, houseTs: Number(this.read(path.join(this.data, 'house_ts.txt'), '0')) || null, priceSource: this.read(path.join(this.data, 'price_source.txt'), 'umbral').trim(),
      settings: { region: S.Region, set: S.Set, faction: S.Faction, house: S.House, sv: wow.sv, svSetting: S.SavedVariables, dashboardDays: S.DashboardDays },
      trackedIds: tracked, catalog: this.read(path.join(this.data, 'catalog.csv')), tracked: trackedTexts, daily, tsm, snapshots: wow.snapshots,
      inventory: wow.inventory, money: wow.money, names: wow.names,
      alertsTxt: this.read(this.file('alerts.txt')), alertsLog: this.read(path.join(this.data, 'alerts_log.txt')).split(/\r?\n/).filter(Boolean).slice(-60).join('\n'),
      log: logLines.slice(-80).join('\n'), dataDir: this.data
    };
  }

  // ---------- import from the old PowerShell version ----------
  importOld(log) {
    const marker = path.join(this.base, 'imported_from.txt');
    if (fs.existsSync(marker)) return null;
    const home = os.homedir();
    const cands = [path.join(home, 'Documents', 'WoW Price Tracker'), path.join(home, 'OneDrive', 'Documents', 'WoW Price Tracker')];
    for (const old of cands) {
      const od = path.join(old, 'data');
      if (!fs.existsSync(od)) continue;
      for (const sub of ['tracked', 'daily', 'house_scans']) {
        const src = path.join(od, sub);
        if (fs.existsSync(src)) fs.cpSync(src, path.join(this.data, sub), { recursive: true, force: false, errorOnExist: false });
      }
      for (const f of ['alert_state.txt', 'alerts_log.txt', 'catalog.csv', 'house_ts.txt']) {
        const src = path.join(od, f);
        if (fs.existsSync(src) && !fs.existsSync(path.join(this.data, f))) fs.copyFileSync(src, path.join(this.data, f));
      }
      for (const f of ['settings.ini', 'alerts.txt', 'tracked_items.txt']) {
        const src = path.join(old, f);
        if (fs.existsSync(src)) fs.copyFileSync(src, this.file(f));
      }
      // the daily fetch marker would stop today's fetch; the app does its own
      try { fs.unlinkSync(path.join(this.dailyDir, '_last_fetch.txt')); } catch (e) { }
      fs.writeFileSync(marker, old);
      (log || this.log.bind(this))('imported data and settings from ' + old);
      return old;
    }
    fs.writeFileSync(marker, 'nothing to import');
    return null;
  }
}

module.exports = { Collector };
