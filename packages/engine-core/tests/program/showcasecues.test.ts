import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

// Gate: every `cue <time> sound|vfx "<id>"` authored in the showcase workspace names a sound or
// VFX entry that workspace declares. Std motion cues are held to the std cue vocabulary by the
// std export gate; ids the showcase writes itself have no excuse to resolve to nothing.
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const SHOWCASE = path.join(REPO_ROOT, 'showcase');

interface Manifest {
  readonly packages: readonly {
    readonly root: string;
    readonly manifest: { readonly entries: readonly { name: string; path: string }[] };
  }[];
}

const CUE = /\bcue\s+[0-9.]+m?s\s+(sound|vfx)\s+"([a-z0-9_]+)"/gu;

const authoredCues = (source: string): [kind: string, id: string][] =>
  [...source.matchAll(CUE)].map((m) => [m[1]!, m[2]!]);

const walk = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const full = path.join(dir, d.name);
    return d.isDirectory() ? walk(full) : d.name.endsWith('.ashfox') ? [full] : [];
  });

const workspace = JSON.parse(
  fs.readFileSync(path.join(SHOWCASE, '.ashfoxworkspace'), 'utf8'),
) as Manifest;
const declared = { sound: new Set<string>(), vfx: new Set<string>() };
for (const pkg of workspace.packages) {
  for (const entry of pkg.manifest.entries) {
    const source = fs.readFileSync(path.join(SHOWCASE, pkg.root, entry.path), 'utf8');
    const top = /^\s*(sound|vfx)\s+([a-z0-9_]+)/mu.exec(source);
    if (top?.[1] === 'sound') declared.sound.add(entry.name);
    if (top?.[1] === 'vfx') declared.vfx.add(entry.name).add(top[2]!);
  }
}

const undeclared = walk(path.join(SHOWCASE, 'assets')).flatMap((file) =>
  authoredCues(fs.readFileSync(file, 'utf8'))
    .filter(([kind, id]) => !declared[kind as 'sound' | 'vfx'].has(id))
    .map(([kind, id]) => `${path.relative(REPO_ROOT, file)}: ${kind} "${id}"`),
);
assert.deepEqual(undeclared, [], 'Showcase cues name undeclared sound/vfx ids');
assert.ok(declared.sound.size > 0 && declared.vfx.size > 0, 'showcase declares no cue targets');

// Regression: the scan sees authored cues and ignores hook cues.
assert.deepEqual(
  authoredCues('cue 0.65s sound "colossus_slam";\ncue 1s vfx "crystal_pulse" at core;'),
  [
    ['sound', 'colossus_slam'],
    ['vfx', 'crystal_pulse'],
  ],
);
assert.deepEqual(authoredCues('cue slam_arc : hook.HitboxArc { clip = slam; }'), []);

console.log('showcase cues: all authored ids declared');
