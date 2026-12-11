// Sets the app icon and version info on the Windows .exe (pure JS, no wine needed)
const fs = require('fs');
const path = require('path');
exports.default = async function (context) {
  if (context.electronPlatformName !== 'win32') return;
  const ResEdit = await import('resedit');
  const R = ResEdit.default || ResEdit;
  const exe = path.join(context.appOutDir, context.packager.appInfo.productFilename + '.exe');
  const data = fs.readFileSync(exe);
  const pe = R.NtExecutable.from(data, { ignoreCert: true });
  const res = R.NtExecutableResource.from(pe);
  const iconFile = R.Data.IconFile.from(fs.readFileSync(path.join(__dirname, 'icon.ico')));
  const groups = R.Resource.IconGroupEntry.fromEntries(res.entries);
  const gid = groups.length ? groups[0].id : 1, lang = groups.length ? groups[0].lang : 1033;
  R.Resource.IconGroupEntry.replaceIconsForResource(res.entries, gid, lang, iconFile.icons.map(i => i.data));
  const vers = R.Resource.VersionInfo.fromEntries(res.entries);
  const v = context.packager.appInfo.version.split('.').map(Number);
  for (const vi of vers) {
    vi.setFileVersion(v[0], v[1], v[2], 0, lang);
    vi.setProductVersion(v[0], v[1], v[2], 0, lang);
    vi.setStringValues({ lang, codepage: 1200 }, { FileDescription: 'WoW Price Tracker', ProductName: 'WoW Price Tracker', CompanyName: 'WoW Price Tracker', OriginalFilename: 'WoW Price Tracker.exe', InternalName: 'WoW Price Tracker' });
    vi.outputToResourceEntries(res.entries);
  }
  res.outputResource(pe);
  fs.writeFileSync(exe, Buffer.from(pe.generate()));
  console.log('  • afterPack: icon and version info set on', path.basename(exe));
};
