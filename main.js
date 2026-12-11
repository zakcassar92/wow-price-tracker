// WoW Price Tracker - desktop app (window, tray, background schedule)
'use strict';
const path = require('path');
const { app, BrowserWindow, Tray, Menu, ipcMain, dialog, shell, nativeImage, powerMonitor, Notification } = require('electron');
const fs = require('fs');
const { execFile } = require('child_process');
const { Collector } = require('./collector');
const { Updater } = require('./updater');

const APP_NAME = 'WoW Price Tracker';
app.setName(APP_NAME);
// keep data in %APPDATA%\WoW Price Tracker whatever the package name says
app.setPath('userData', path.join(app.getPath('appData'), APP_NAME));
app.setAppUserModelId('com.wowpricetracker.app');

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

let win = null, tray = null, collector = null, timer = null, quitting = false, updater = null;
const justUpdated = process.argv.includes('--updated');
const startHidden = process.argv.includes('--hidden') || justUpdated;
const asset = f => path.join(__dirname, 'assets', f);

function send(ch, payload) { if (win && !win.isDestroyed()) win.webContents.send(ch, payload); }

function createWindow(show) {
  win = new BrowserWindow({
    width: 1400, height: 900, minWidth: 900, minHeight: 600, show: false, title: APP_NAME,
    backgroundColor: '#121419', icon: asset('icon.png'), autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  win.removeMenu();
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => { if (show) win.show(); });
  // links (Umbral item pages) open in the normal browser
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (/^https?:/.test(url)) { e.preventDefault(); shell.openExternal(url); } });
  // closing the window keeps the tracker running in the tray
  win.on('close', e => {
    if (!quitting) {
      e.preventDefault(); win.hide();
      if (!fs.existsSync(path.join(collector.base, 'tray_hint_shown'))) {
        fs.writeFileSync(path.join(collector.base, 'tray_hint_shown'), '1');
        if (Notification.isSupported()) new Notification({ title: APP_NAME, body: 'Still collecting prices in the background. Right-click the tray icon to quit.', icon: asset('icon.png') }).show();
      }
    }
  });
}

function showWindow() {
  if (!win || win.isDestroyed()) createWindow(true);
  else { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
}

function buildTray() {
  tray = new Tray(nativeImage.createFromPath(asset('tray.png')));
  tray.setToolTip(APP_NAME);
  const menu = Menu.buildFromTemplate([
    { label: 'Open ' + APP_NAME, click: showWindow },
    { label: 'Update prices now', click: () => runNow('tray') },
    { label: 'Check for app updates', click: () => updater.check('tray') },
    { type: 'separator' },
    { label: 'Quit (stops price collection)', click: () => { quitting = true; app.quit(); } }
  ]);
  tray.setContextMenu(menu);
  tray.on('click', showWindow);
  tray.on('double-click', showWindow);
}

// ---------- schedule: Blizzard publishes on the hour; Umbral reads it about :30 past.
// From :31 the app checks Umbral's small house list every 3 minutes (it is cached for 5 minutes)
// and downloads as soon as this house's new scan appears. If none shows up by :52 it updates anyway.
function lastRun() { try { return Number(fs.readFileSync(path.join(collector.data, 'last_run.txt'), 'utf8')) || 0; } catch (e) { return 0; } }
function lastScanned() { try { return Number(fs.readFileSync(path.join(collector.data, 'house_scanned.txt'), 'utf8')) || 0; } catch (e) { return 0; } }
async function runNow(reason) {
  send('status', { running: true, reason });
  tray && tray.setToolTip(APP_NAME + ' - updating prices...');
  let result;
  try { result = await collector.run(reason); } catch (e) { result = { ok: false, errors: [e.message] }; }
  tray && tray.setToolTip(APP_NAME + ' - last update ' + new Date().toLocaleTimeString());
  send('status', { running: false, result });
  send('updated', result);
  return result;
}
async function houseScannedNow() {
  const S = collector.settings();
  const h = await collector.getJson('https://umbralmarket.com/api/forever/v1/houses?region=' + encodeURIComponent(S.Region));
  const set = (h.sets || []).find(x => x.set === S.Set);
  return set && set.scanned ? Number(set.scanned[S.Faction]) || 0 : 0;
}
async function watchForScan() {
  const minute = new Date().getMinutes();
  try {
    if (minute >= 52) { await runNow('hourly'); return scheduleNext(); }
    const scanned = await houseScannedNow();
    if (scanned > lastScanned() && Date.now() / 1000 - lastRun() > 10 * 60) { await runNow('new scan'); return scheduleNext(); }
    if (scanned && scanned <= lastScanned()) {
      // already have this hour's scan (e.g. a catch-up just ran): wait for the next hour
      if (Date.now() / 1000 - scanned < 50 * 60) return scheduleNext();
    }
  } catch (e) { collector.log('checking for a new scan failed: ' + e.message); }
  clearTimeout(timer);
  timer = setTimeout(watchForScan, 3 * 60 * 1000);
}
function scheduleNext() {
  clearTimeout(timer);
  const d = new Date();
  const next = new Date(d); next.setMinutes(31, 0, 0);
  if (next <= d) next.setHours(next.getHours() + 1);
  timer = setTimeout(watchForScan, next - d);
}
function catchUp() { if (Date.now() / 1000 - lastRun() > 50 * 60) runNow('catch-up'); }

// ---------- alerts on this PC (Windows notifications) ----------
const keepNotes = new Set();   // keep references so click handlers survive garbage collection
function showDesktopAlert(title, body, itemId, silent) {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body, silent: !!silent, icon: asset('icon.png') });
  keepNotes.add(n);
  n.on('click', () => { showWindow(); if (itemId) setTimeout(() => send('open-item', Number(itemId)), 400); });
  n.on('close', () => keepNotes.delete(n));
  setTimeout(() => keepNotes.delete(n), 6 * 3600 * 1000);
  n.show();
}
// Windows only shows an app's notifications if its Start menu shortcut carries the app's ID
function ensureStartMenuShortcut() {
  if (process.platform !== 'win32' || !app.isPackaged) return;
  try {
    const lnk = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', APP_NAME + '.lnk');
    const opts = { target: process.execPath, appUserModelId: 'com.wowpricetracker.app', description: APP_NAME, icon: process.execPath, iconIndex: 0 };
    shell.writeShortcutLink(lnk, fs.existsSync(lnk) ? 'update' : 'create', opts);
  } catch (e) { collector && collector.log('could not update the Start menu shortcut: ' + e.message); }
}

// ---------- the old PowerShell version ----------
function removeOldVersion() {
  // checked at every start: the old PowerShell version's hourly task would send duplicate alerts
  execFile('schtasks.exe', ['/Query', '/TN', 'WoW Price Tracker'], { windowsHide: true }, qerr => {
    if (qerr) return;   // not there
    collector.log('found the old version\'s scheduled task, removing it');
    execFile('schtasks.exe', ['/Delete', '/TN', 'WoW Price Tracker', '/F'], { windowsHide: true }, (err, out, errOut) => {
      if (!err) { collector.log('removed the old version\'s scheduled task'); return; }
      collector.log('schtasks could not remove it (' + String(errOut || err.message).trim() + '), trying PowerShell');
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "Unregister-ScheduledTask -TaskName 'WoW Price Tracker' -Confirm:$false"], { windowsHide: true }, (e2, o2, eo2) => {
        collector.log(e2 ? 'ERROR: could not remove the old scheduled task: ' + String(eo2 || e2.message).trim() + ' (delete "WoW Price Tracker" in Task Scheduler)' : 'removed the old version\'s scheduled task');
      });
    });
  });
  execFile('reg.exe', ['delete', 'HKCU\\Software\\Classes\\wowpt-update', '/f'], { windowsHide: true }, () => { });
}

// ---------- window <-> background ----------
function setupIpc() {
  ipcMain.handle('get-data', () => {
    const d = collector.buildData();
    d.app = { version: app.getVersion(), startup: app.getLoginItemSettings().openAtLogin, running: !!collector.running, base: collector.base };
    return d;
  });
  ipcMain.handle('update-now', () => runNow('button'));
  ipcMain.handle('save-alerts', (e, text) => { collector.write(collector.file('alerts.txt'), String(text)); collector.log('alerts saved from the app'); return true; });
  ipcMain.handle('save-tracked', async (e, list) => { collector.saveTracked(list); collector.log(`tracked items saved (${list.length})`); return true; });
  ipcMain.handle('save-settings', (e, obj) => { collector.saveSettings(obj); collector.log('settings saved'); return true; });
  ipcMain.handle('pick-folder', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Choose your WoW SavedVariables folder', properties: ['openDirectory'] });
    if (r.canceled || !r.filePaths.length) return null;
    const p = r.filePaths[0];
    return { path: p, hasTsm: fs.existsSync(path.join(p, 'TradeSkillMaster.lua')), hasAuctionator: fs.existsSync(path.join(p, 'Auctionator.lua')) };
  });
  ipcMain.handle('houses', async (e, region) => collector.getJson('https://umbralmarket.com/api/forever/v1/houses?region=' + encodeURIComponent(region)));
  ipcMain.handle('test-alert', async () => { try { await collector.testAlert(); return { ok: true }; } catch (e) { return { ok: false, error: e.message }; } });
  ipcMain.handle('set-startup', (e, on) => { app.setLoginItemSettings({ openAtLogin: !!on, args: ['--hidden'] }); return app.getLoginItemSettings().openAtLogin; });
  ipcMain.handle('open-folder', () => shell.openPath(collector.base));
  ipcMain.handle('check-updates', () => updater.check('button'));
  ipcMain.handle('update-state', () => updater.state);
}

app.on('second-instance', showWindow);
app.on('before-quit', () => { quitting = true; });
app.on('window-all-closed', e => { /* stay in the tray */ });

app.whenReady().then(() => {
  collector = new Collector({ baseDir: app.getPath('userData'), defaultsDir: path.join(__dirname, 'defaults'), version: app.getVersion(), onDesktop: showDesktopAlert });
  ensureStartMenuShortcut();
  const imported = collector.importOld();
  removeOldVersion();
  // first launch: start with Windows (can be turned off in Settings)
  const firstFlag = path.join(collector.base, 'first_run_done');
  if (!fs.existsSync(firstFlag)) { app.setLoginItemSettings({ openAtLogin: true, args: ['--hidden'] }); fs.writeFileSync(firstFlag, '1'); }
  setupIpc();
  buildTray();
  createWindow(!startHidden);
  updater = new Updater({
    currentVersion: app.getVersion(), appDir: app.getAppPath(), runtime: process.versions.electron, log: m => collector.log(m),
    onState: s => send('update-state', s),
    beforeInstall: async () => { if (collector.running) await collector.running; },
    restart: () => { quitting = true; app.relaunch({ args: ['--updated'] }); app.exit(0); }
  });
  setTimeout(() => updater.check('startup'), 60 * 1000);
  setInterval(() => updater.check('every 15 min'), 15 * 60 * 1000);
  if (justUpdated && Notification.isSupported()) new Notification({ title: APP_NAME, body: 'Updated to version ' + app.getVersion() + '.', icon: asset('icon.png') }).show();
  if (justUpdated) collector.log('app updated to version ' + app.getVersion());
  catchUp();
  scheduleNext();
  powerMonitor.on('resume', () => { setTimeout(() => { catchUp(); scheduleNext(); }, 20000); });
});
