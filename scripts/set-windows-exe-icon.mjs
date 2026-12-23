// scripts/package-windows-preview.py calls this to set the Windows executable's app icon and version information.
// On the first non-MSIX notification, Electron creates a Start menu <ProductName>.lnk from version metadata. Leaving ProductName as "Electron" identifies Electron as the sender.
// Usage: node scripts/set-windows-exe-icon.mjs <exe path> <ico path> [product name [app version]]
// Default to package.json productName and version. Use LAIR_EXE_BUILD as the fourth fixed version component when set.
import * as ResEdit from 'resedit';
import { readFile, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';

const [exePath, icoPath, productArg, versionArg] = process.argv.slice(2);
if (!exePath || !icoPath) {
  console.error('사용: node scripts/set-windows-exe-icon.mjs <exe 경로> <ico 경로> [제품명 [앱 판]]');
  process.exit(2);
}

try {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const productName = productArg || manifest.productName;
  const appVersion = versionArg || manifest.version;
  if (!productName || !appVersion) throw new Error('제품명이나 앱 판을 알 수 없어.');
  // Strip suffixes such as -beta for numeric major.minor.patch.build. LAIR_EXE_BUILD supplies the release sequence when set.
  const parts = String(appVersion).split(/[-+]/)[0].split('.').map(item => Number.parseInt(item, 10) || 0);
  const buildArg = process.env.LAIR_EXE_BUILD;
  if (buildArg !== undefined && !/^\d+$/.test(buildArg)) throw new Error(`LAIR_EXE_BUILD 가 정수가 아니야: ${buildArg}`);
  const [major = 0, minor = 0, patch = 0] = parts;
  const build = buildArg !== undefined ? Number(buildArg) : (parts[3] ?? 0);
  // Reject overflow in each 16-bit field to prevent overlapping bits from corrupting the version.
  for (const [label, value] of [['주', major], ['부', minor], ['수', patch], ['빌드', build]]) {
    if (!Number.isInteger(value) || value < 0 || value > 65535) throw new Error(`고정 판 ${label} 칸 ${value} 이 0..65535 를 벗어나.`);
  }

  const exe = ResEdit.NtExecutable.from(await readFile(exePath), { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(exe);
  const iconFile = ResEdit.Data.IconFile.from(await readFile(icoPath));
  // Reuse the icon group's ID and language or default to ID 1 and US English.
  const [group] = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, group?.id ?? 1, group?.lang ?? 1033, iconFile.icons.map(item => item.data));

  const exeName = basename(exePath);
  const [info] = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
  if (!info) throw new Error('실행 파일에 버전 정보가 없어.');
  info.fixedInfo.fileVersionMS = (major << 16) | minor;
  info.fixedInfo.fileVersionLS = (patch << 16) | build;
  info.fixedInfo.productVersionMS = info.fixedInfo.fileVersionMS;
  info.fixedInfo.productVersionLS = info.fixedInfo.fileVersionLS;
  const languages = info.getAllLanguagesForStringValues();
  for (const language of languages.length > 0 ? languages : [{ lang: 1033, codepage: 1200 }]) {
    info.setStringValues(language, {
      ProductName: productName,
      FileDescription: productName,
      ProductVersion: String(appVersion),
      FileVersion: String(appVersion),
      CompanyName: productName,
      LegalCopyright: productName,
      OriginalFilename: exeName,
      InternalName: exeName,
    });
  }
  info.outputToResourceEntries(res.entries);

  res.outputResource(exe);
  await writeFile(exePath, Buffer.from(exe.generate()));
} catch (error) {
  console.error(`실행 파일 아이콘과 버전 정보를 바꾸지 못했어: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
