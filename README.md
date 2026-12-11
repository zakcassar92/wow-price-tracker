# WoW Price Tracker

A Windows tray app that tracks World of Warcraft: Forever auction house prices every hour and sends phone alerts through [ntfy](https://ntfy.sh).

Price data: [Data by Umbral Market](https://umbralmarket.com/forever).

- Hourly price history for tracked items, daily history for every item
- Watch list with buy-under / post-at prices, best shopping times
- TradeSkillMaster trade log with profit, break-even and +20% targets
- Phone alerts: price targets, holdings reaching break-even / +20%, big deals
- Updates itself from this repository (update.json)

## Install
Run `WoW-Price-Tracker-Setup-x.y.z.exe` (supplied separately).
Windows SmartScreen will warn because the installer isn't code-signed: click **More info → Run anyway**.

Settings and data live in `%APPDATA%\WoW Price Tracker`.

## Build
```
npm install
npx electron-builder --win nsis --x64   # packs dist/win-unpacked (its own NSIS step needs wine; ignore)
cd build && makensis installer.nsi      # builds dist/WoW-Price-Tracker-Setup-<version>.exe
```
## Publishing an update
1. Bump `version` in package.json and make the changes.
2. `node scripts/make-update.js` writes update.json (file list + SHA-256 checksums).
3. Commit and push to `main`. Installed apps pick it up within 15 minutes (or Settings → Check for app updates),
   verify every file, copy them over their program files and restart.
If the Electron version changes, update.json's `runtime` changes and the app asks for a full reinstall instead.
