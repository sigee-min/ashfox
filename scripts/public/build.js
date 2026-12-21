const fs = require('node:fs');
const path = require('node:path');

const MAX_PUBLIC_ASSET_BYTES = 24 * 1024 * 1024;
const repoRoot = path.resolve(__dirname, '../..');
const siteOutput = path.join(repoRoot, 'apps', 'site', 'dist');
const publicOutput = path.join(repoRoot, 'dist', 'public');

const requireFile = (target) => {
  if (!fs.statSync(target, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Missing public build input: ${target}`);
  }
};

const copyDirectoryContents = (source, destination) => {
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    fs.cpSync(path.join(source, entry.name), path.join(destination, entry.name), {
      recursive: true,
      force: true,
    });
  }
};

const removeSourceMaps = (directory) => {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      removeSourceMaps(target);
      continue;
    }
    if (entry.name.endsWith('.map')) fs.rmSync(target);
  }
};

const collectPublicFiles = (directory, root = directory, out = []) => {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      collectPublicFiles(target, root, out);
      continue;
    }
    if (!entry.isFile()) continue;
    out.push({
      path: path.relative(root, target).split(path.sep).join('/'),
      size: fs.statSync(target).size,
    });
  }
  return out;
};

const checkPublicAssetSizes = (directory, maxBytes = MAX_PUBLIC_ASSET_BYTES) => {
  const files = collectPublicFiles(directory).sort((a, b) => b.size - a.size);
  const largest = files[0] ?? { path: '(none)', size: 0 };
  const offenders = files.filter((file) => file.size > maxBytes);
  if (offenders.length > 0) {
    const details = offenders.map((file) => `  - ${file.path}: ${file.size} B`).join('\n');
    throw new Error(
      `Public bundle exceeds ${maxBytes} B ceiling (${offenders.length} offending / ${files.length} total; largest ${largest.path}: ${largest.size} B):\n${details}`,
    );
  }
  return { count: files.length, largest };
};

const main = () => {
  requireFile(path.join(siteOutput, 'index.html'));
  requireFile(path.join(siteOutput, 'docs', 'index.html'));
  requireFile(path.join(siteOutput, '_headers'));
  requireFile(path.join(siteOutput, '_redirects'));
  requireFile(path.join(siteOutput, 'skills', 'ashfox', 'latest.json'));

  fs.rmSync(publicOutput, { recursive: true, force: true });
  fs.mkdirSync(publicOutput, { recursive: true });

  copyDirectoryContents(siteOutput, publicOutput);
  removeSourceMaps(publicOutput);

  const landingHtml = fs.readFileSync(path.join(publicOutput, 'index.html'), 'utf8');
  if (!landingHtml.includes('<link rel="canonical" href="https://ashfox.io/">')) {
    throw new Error('Landing canonical URL is missing.');
  }
  requireFile(path.join(publicOutput, 'skills', 'ashfox', 'latest.json'));
  requireFile(path.join(publicOutput, 'skills', 'ashfox', 'ashfox.skill'));
  requireFile(path.join(publicOutput, 'skills', 'ashfox', 'ashfox.zip'));
  requireFile(path.join(publicOutput, 'skills', 'ashfox', 'files', 'SKILL.md'));

  const sizeReport = checkPublicAssetSizes(publicOutput, MAX_PUBLIC_ASSET_BYTES);
  console.log(
    `ashfox public bundle ready: ${publicOutput} (${sizeReport.count} files, largest ${sizeReport.largest.path}: ${sizeReport.largest.size} B)`,
  );
};

if (require.main === module) main();

module.exports = {
  MAX_PUBLIC_ASSET_BYTES,
  checkPublicAssetSizes,
};
