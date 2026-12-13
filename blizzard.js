// WoW Price Tracker - prices straight from Blizzard's Game Data API (WoW Forever)
// Forever has no realms: auction houses hang off rulesets under the dynamic-forever-{region} namespace.
// Every ruleset lists the same 15 houses, so the house id (e.g. 110 = US PvP Alliance) is what selects the market.
//   GET /data/wow/ruleset/1/auctions/{house}/commodities   herbs, potions, cloth... (unit_price)
//   GET /data/wow/ruleset/1/auctions/{house}               gear and other non-stackables (buyout)
// Blizzard regenerates the snapshot about once an hour (around :04). Requests carry If-Modified-Since,
// so checking every minute costs almost nothing until a new snapshot appears.
'use strict';

class Blizzard {
  constructor({ getCreds, region, house, log, ua, oauthUrl, apiBase }) {
    this.getCreds = getCreds;            // () => { id, secret } or null
    this.region = region || 'us';
    this.house = String(house || 110);
    this.log = log || (() => {});
    this.ua = ua || 'WoW-Price-Tracker';
    this.oauthUrl = oauthUrl || 'https://oauth.battle.net/token';
    this.apiBase = apiBase || `https://${this.region}.api.blizzard.com`;
    this.token = null; this.tokenExp = 0;
    this.lastMod = { commodities: null, items: null };
    this.cache = { commodities: null, items: null };
  }
  configured() { const c = this.getCreds(); return !!(c && c.id && c.secret); }

  async getToken(force) {
    if (!force && this.token && Date.now() < this.tokenExp) return this.token;
    const c = this.getCreds();
    if (!c || !c.id || !c.secret) throw new Error('no Blizzard client ID / secret set');
    const r = await fetch(this.oauthUrl, {
      method: 'POST',
      headers: { 'Authorization': 'Basic ' + Buffer.from(c.id + ':' + c.secret).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': this.ua },
      body: 'grant_type=client_credentials', signal: AbortSignal.timeout(30000)
    });
    if (r.status === 401 || r.status === 400) throw new Error('Blizzard rejected the client ID / secret (HTTP ' + r.status + ')');
    if (!r.ok) throw new Error('Blizzard login failed (HTTP ' + r.status + ')');
    const j = await r.json();
    this.token = j.access_token;
    this.tokenExp = Date.now() + Math.max(60, (j.expires_in || 3600) - 300) * 1000;
    return this.token;
  }

  // one endpoint; returns { changed, data, lastModified }
  async fetchPart(part) {
    const path = `/data/wow/ruleset/1/auctions/${encodeURIComponent(this.house)}` + (part === 'commodities' ? '/commodities' : '');
    const url = `${this.apiBase}${path}?namespace=dynamic-forever-${this.region}&locale=en_US`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const headers = { 'Authorization': 'Bearer ' + await this.getToken(attempt > 0), 'User-Agent': this.ua, 'Accept-Encoding': 'gzip' };
      if (this.lastMod[part] && this.cache[part]) headers['If-Modified-Since'] = this.lastMod[part];
      const r = await fetch(url, { headers, signal: AbortSignal.timeout(180000) });
      if (r.status === 401 && attempt === 0) continue;            // token expired: get a new one and retry
      if (r.status === 304) return { changed: false, data: this.cache[part], lastModified: this.lastMod[part] };
      if (r.status === 404) throw new Error(`Blizzard has no ${part} for house ${this.house} (HTTP 404)`);
      if (!r.ok) throw new Error(`Blizzard ${part} HTTP ${r.status}`);
      const data = await r.json();
      this.lastMod[part] = r.headers.get('last-modified') || null;
      this.cache[part] = data;
      return { changed: true, data, lastModified: this.lastMod[part] };
    }
    throw new Error('Blizzard kept refusing the token');
  }

  // Checks for a new snapshot. Returns null if nothing new, else { ts, prices: Map(id -> [minp, mkt, med, qty, n]) }
  async poll() {
    const com = await this.fetchPart('commodities');
    if (!com.changed) return null;
    let items = { data: this.cache.items };
    try { items = await this.fetchPart('items'); } catch (e) { this.log('Blizzard item auctions: ' + e.message + ' (using commodities only)'); }
    const ts = com.lastModified ? Math.floor(Date.parse(com.lastModified) / 1000) : Math.floor(Date.now() / 1000);
    return { ts, prices: Blizzard.summarise(com.data, items.data) };
  }

  // per item: cheapest unit price, market value (average of the cheapest 15% of units), median unit, units, auctions
  static summarise(com, items) {
    const lists = new Map();   // id -> [[unitPrice, qty], ...]
    const add = (id, unit, q) => { if (!id || !(unit > 0) || !(q > 0)) return; let L = lists.get(id); if (!L) { L = []; lists.set(id, L); } L.push([unit, q]); };
    for (const a of (com && com.auctions) || []) add(a.item && a.item.id, a.unit_price, a.quantity);
    for (const a of (items && items.auctions) || []) {
      const it = a.item || {};
      if (it.bonus_lists && it.bonus_lists.length) continue;   // variants ("of the Bear") are priced separately; keep plain items
      if (a.buyout > 0) add(it.id, a.buyout / (a.quantity || 1), a.quantity || 1);
    }
    const out = new Map();
    for (const [id, L] of lists) {
      L.sort((x, y) => x[0] - y[0]);
      const units = L.reduce((s, x) => s + x[1], 0);
      const at = k => { let c = 0; for (const [p, q] of L) { c += q; if (c > k) return p; } return L[L.length - 1][0]; };
      const med = units % 2 ? at((units - 1) / 2) : (at(units / 2 - 1) + at(units / 2)) / 2;
      const cut = Math.max(1, Math.ceil(units * 0.15)); let left = cut, sum = 0;
      for (const [p, q] of L) { const t = Math.min(q, left); sum += t * p; left -= t; if (!left) break; }
      out.set(String(id), [Math.round(L[0][0]), Math.round(sum / cut), Math.round(med), units, L.length]);
    }
    return out;
  }
}

module.exports = { Blizzard };
