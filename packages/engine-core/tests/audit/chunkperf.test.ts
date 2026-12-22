import assert from 'node:assert/strict';
import { prepareWorldWorkspaceEntry } from '../../src/compiler/directory/compileWorld';
import { readDirectoryWorkspace } from '../../src/project/directory/read';
import { checkTerrainFixtureGroup } from '../support/chunkperffixtures';
import {
  compileDirectoryDiskCached,
  loadShowcaseWorkspaceCached,
  loadSlicedShowcaseWorkspace,
  loadStdLibsCached,
} from '../support/showcasecache';

const violations = checkTerrainFixtureGroup('publicWorlds');
assert.equal(violations.length, 0, violations.join('\n'));

const [sc, std] = [loadShowcaseWorkspaceCached(), loadStdLibsCached()];
const scCfg = readDirectoryWorkspace(sc.cfg);
const file = (p: string) => sc.files.find((f) => f.path === p)!.source;
const remap = (s: string) =>
  s
    .replace(/^module harbor\b/m, 'module bay')
    .replace(/HarborTheme|port_sailor|harbor_town/g, (m) =>
      m === 'HarborTheme' ? 'BayTheme' : m === 'port_sailor' ? 'dock_hand' : 'bay_town',
    )
    .replace(/^\s*(?:flock = harbor_gull|kit_set = HarborDressing);\n/gm, '');
const pick = (name: string) => scCfg.packages.find((x) => x.name === name)!;
const swap = (name: string, id: string) => ({
  ...pick(name),
  manifest: { ...pick(name).manifest, entries: [{ name: id, path: `${id}.ashfox` }], modules: [] },
});
const indep = {
  cfg: JSON.stringify({
    ...scCfg,
    name: 'indep_ws',
    packs: [],
    packages: [
      swap('models', 'dock_hand'),
      swap('worlds', 'indep_bay'),
      { ...pick('harbor'), name: 'bay', root: 'assets/module/bay' },
    ],
    exports: [
      {
        ...scCfg.exports.find((e) => e.name === 'port_sailor')!,
        name: 'dock_hand',
        entry: { packageName: 'models', entryName: 'dock_hand' },
        directory: 'dist/models/dock_hand',
      },
    ],
  }),
  files: [
    {
      path: 'assets/models/dock_hand.ashfox',
      source: remap(file('assets/models/harbor/port_sailor.ashfox')),
    },
    {
      path: 'assets/module/bay/theme.ashfox',
      source: remap(file('assets/module/harbor/theme.ashfox')),
    },
    {
      path: 'assets/worlds/indep_bay.ashfox',
      source:
        'ashfox 1\nworld indep_bay { import "../models/dock_hand.ashfox" as dock_hand; import "../module/bay/theme.ashfox" as bay; terrain { size = 64u; chunk_size = 64u; } settlement h { theme = bay.BayTheme; at = (0, 0); radius = 20; tier = hamlet; } }\n',
    },
  ],
};
const ids = (cfg: string) =>
  readDirectoryWorkspace(cfg).packages.flatMap((p) =>
    p.manifest.entries.map((e) => `${p.name}:${e.name}`),
  );
for (const [ws, w, m, mp] of [
  [sc, 'fantasy_harbor', 'port_sailor', 'assets/models/harbor/port_sailor.ashfox'],
  [indep, 'indep_bay', 'dock_hand', 'assets/models/dock_hand.ashfox'],
] as const) {
  const s = loadSlicedShowcaseWorkspace({ worlds: [w] }, {}, ws);
  const modPkg = readDirectoryWorkspace(s.cfg).packages.find((p) => p.name === 'models')!;
  assert.deepEqual(ids(s.cfg), [`worlds:${w}`]);
  assert.ok(
    s.files.some((f) => f.path === mp) &&
      modPkg.manifest.modules.some((x) => `${modPkg.root}/${x.path}` === mp),
  );
  const prep = prepareWorldWorkspaceEntry(s.cfg, s.files, std);
  assert.ok(prep.ok, prep.ok ? '' : JSON.stringify(prep.diagnostics));
  assert.equal(prep.entry.entryName, w);
  assert.ok(prep.world.source.entryImports.some((i) => i.kind === 'model'));
  if (w === 'fantasy_harbor')
    assert.ok(prep.world.worldState.life?.residents.some((r) => r.model === m));
  const mo = loadSlicedShowcaseWorkspace({ models: [m] }, { keepExports: true }, ws);
  assert.deepEqual(ids(mo.cfg), [`models:${m}`]);
  assert.deepEqual(
    readDirectoryWorkspace(mo.cfg).exports.map((e) => e.name),
    [m],
  );
  assert.ok(
    compileDirectoryDiskCached(mo.cfg, mo.files, std).products.some(
      (p) => p.kind === 'model' && p.entry.entryName === m,
    ),
  );
  const amb = loadSlicedShowcaseWorkspace({ worlds: [w], models: [m] }, {}, ws);
  const rej = prepareWorldWorkspaceEntry(amb.cfg, amb.files, std);
  assert.ok(!rej.ok && /Expected single world/.test(rej.diagnostics[0]!.message));
}
