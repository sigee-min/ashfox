import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  bumpHexColor,
  editSource,
  readDevState,
  replaceText,
  waitForRevision,
  withDevSession,
} from './support/dev';
import {
  exportSpec,
  pkgSpec,
  showcaseSource,
  withTempDir,
  writeFiles,
  writeWorkspace,
} from './support/observecheck';

const writeLoopWorkspace = (dir: string) => {
  const spriteRel = 'assets/sprites/seed_pouch.ashfox';
  const vfxRel = 'assets/vfx/prismatic_ripple.ashfox';
  const config = writeWorkspace(dir, {
    name: 'devloop',
    packages: [
      pkgSpec({ name: 'sprites', root: 'assets/sprites', entries: ['seed_pouch'] }),
      pkgSpec({ name: 'vfx', root: 'assets/vfx', entries: ['prismatic_ripple'] }),
    ],
    ignore: ['scratch/**'],
    exports: [exportSpec('seed_pouch', 'sprites', 'seed_pouch', 'png', 'dist/sprites/seed_pouch')],
    files: {
      [spriteRel]: showcaseSource('sprites/seed_pouch.ashfox')
        .replace('sprite seed_pouch {', '$&\n  import "std/sprite/item/resource" as resource;')
        .replace('material = tint_c;', 'material = resource.gold_ingot;'),
      [vfxRel]: showcaseSource('vfx/prismatic_ripple.ashfox')
        .replace('vfx prismatic_ripple {', '$&\n  import "std/vfx/element/arcane" as arcane;')
        .replace(/palette \{.*\}/, 'palette = arcane.RuneCyan;'),
    },
  });
  return { config, sprite: path.join(dir, spriteRel), vfx: path.join(dir, vfxRel) };
};

const latestUrl = async (url: string): Promise<string> =>
  ((await (await fetch(`${url}/events/latest.json`)).json()) as { url: string }).url;

void withTempDir('ashfox-devloop-', async (temp) => {
  const files = writeLoopWorkspace(temp);
  fs.mkdirSync(path.join(temp, 'scratch'), { recursive: true });
  await withDevSession(files.config, async (session) => {
    let state = await readDevState(session.url);
    assert.deepEqual(
      state.products.map((p) => p.id),
      ['sprites/seed_pouch', 'vfx/prismatic_ripple'],
    );

    // 1. Entry selection API + 404 on unknown entry.
    const select = (id: string) =>
      fetch(`${session.url}/api/select?entry=${encodeURIComponent(id)}`, { method: 'POST' });
    assert.equal((await select('vfx/prismatic_ripple')).status, 202);
    state = await waitForRevision(session.url, state.revision);
    assert.equal(state.kind, 'vfx');
    assert.equal(await latestUrl(session.url), '/api/state');
    assert.equal((await select('vfx/missing')).status, 404);
    assert.equal((await select('sprites/seed_pouch')).status, 202);
    state = await waitForRevision(session.url, state.revision);
    assert.match(await latestUrl(session.url), /^\/dist\/sprites\/seed_pouch\/.+\.png$/);

    // 2. Ignored path writes do not trigger rebuild; source edits do.
    const revBeforeIgnore = state.revision;
    writeFiles(temp, { 'scratch/ignored.ashfox': 'ashfox 1\n' });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal((await readDevState(session.url)).revision, revBeforeIgnore);

    const beforeSprite = session.stats().bundleCompiles;
    editSource(files.sprite, bumpHexColor);
    state = await waitForRevision(
      session.url,
      state.revision,
      () => session.stats().bundleCompiles > beforeSprite,
    );
    assert.equal(state.ok, true);

    replaceText(files.vfx, 'duration = 1.2s;', 'duration = 1.22s;');
    state = await waitForRevision(session.url, state.revision);
    assert.equal(state.ok, true);
  });
  process.stdout.write('devloop: watch, selection, ignore filtering & incremental rebuild ok\n');
}).catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
