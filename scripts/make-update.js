// Writes update.json: the files the app updates itself with, and their SHA-256 checksums.
// Usage: node scripts/make-update.js   (run in the project folder, then commit and push)
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const root = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const runtime = (pkg.devDependencies && pkg.devDependencies.electron || '').replace(/^[^\d]*/, '');
const want = ['main.js', 'preload.js', 'collector.js', 'updater.js', 'blizzard.js', 'package.json'];
const walk = d => fs.readdirSync(path.join(root, d), { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
for (const d of ['renderer', 'assets', 'defaults']) want.push(...walk(d));
const files = want.map(f => ({ path: f.split(path.sep).join('/'), sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(root, f))).digest('hex') }));
const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
const exact = (lock.packages && lock.packages['node_modules/electron'] && lock.packages['node_modules/electron'].version) || runtime;
const man = { version: pkg.version, runtime: exact, ref: 'main', published: new Date().toISOString(), files };
fs.writeFileSync(path.join(root, 'update.json'), JSON.stringify(man, null, 2) + '\n');
console.log('update.json: version', man.version, 'runtime', man.runtime, files.length, 'files');
