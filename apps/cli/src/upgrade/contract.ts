// Shared by release tooling and the bundled CLI. Keep publication I/O out of this module.
import repo from '../../../../scripts/release/repository.js';
export const { repository, repositoryUrl, assetUrl } = repo;
export const cli = 'ashfox-cli.tgz';
export const starter = 'starter.zip';
export const manifest = 'SHA256SUMS';
export const names = [cli, starter];
export const assets = [...names, manifest];
export const entry = 'dist/ashfox.cjs';
export const files = [entry, 'language.d.ts', 'README.md', 'LICENSE'];
export const packageManifest = (version: string, engines: { node: string }) =>
  JSON.stringify(
    {
      name: '@ashfox/cli',
      version,
      description: 'Assets as Code for voxel games',
      license: 'MIT',
      engines,
      main: entry,
      types: 'language.d.ts',
      bin: { ashfox: entry },
      files,
      repository: { type: 'git', url: `${repositoryUrl}.git` },
    },
    null,
    2,
  ) + '\n';
export const checksums = (digest: (name: string) => string) =>
  names.map((name) => digest(name) + '  ' + name + '\n').join('');
export const isStrictSemVer = (value: unknown): value is string => {
  if (typeof value !== 'string') return false;
  const match = value.match(
    /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/,
  );
  if (!match) return false;
  for (const identifier of match.slice(1, 4)) {
    if (identifier.length > 1 && identifier.startsWith('0')) return false;
  }
  if (!match[4]) return true;
  return match[4]
    .split('.')
    .every(
      (identifier) =>
        !/^\d+$/.test(identifier) || identifier === '0' || !identifier.startsWith('0'),
    );
};

function compareIdentifier(a: string, b: string) {
  const numeric = (part: string) => /^\d+$/.test(part);
  if (numeric(a) !== numeric(b)) return numeric(a) ? -1 : 1;
  if (numeric(a) && a.length !== b.length) return Math.sign(a.length - b.length);
  return a < b ? -1 : 1;
}
export function compare(left: string, right: string) {
  const parts = (version: string) => version.split('+')[0].replace('-', '.').split('.');
  const a = parts(left),
    b = parts(right);
  const common = Math.min(a.length, b.length);
  for (let i = 0; i < common; i++) if (a[i] !== b[i]) return compareIdentifier(a[i], b[i]);
  // A stable release follows every prerelease. Otherwise the shorter prefix sorts first.
  return Math.sign(common === 3 ? b.length - a.length : a.length - b.length);
}
