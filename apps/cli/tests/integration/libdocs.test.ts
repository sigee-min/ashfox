'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { inspectNativeSource } from '@ashfox/engine-core';
const root = path.resolve(__dirname, '../../../..');
const cli = path.join(root, 'apps/cli/dist/ashfox.cjs');
const runCli = (args: string[], cwd = root, nodeArgs: string[] = []) =>
  spawnSync(process.execPath, [...nodeArgs, cli, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60000,
    maxBuffer: 16 * 1024 * 1024,
  });
const CANONICAL_TOPICS = [
  'agent',
  'grammar',
  'model',
  'rig',
  'surface',
  'animation',
  'vfx',
  'sprite',
  'sound',
  'structure',
  'world',
  'hooks',
  'sdk',
] as const;
const testDocsCommand = (): void => {
  const textIndex = runCli(['docs']);
  assert.equal(textIndex.status, 0, textIndex.stderr);
  for (const topic of CANONICAL_TOPICS) {
    assert.ok(textIndex.stdout.includes(topic), `docs index missing topic ${topic}`);
  }

  const jsonIndex = runCli(['docs', '--json']);
  assert.equal(jsonIndex.status, 0, jsonIndex.stderr);
  const indexEnvelope = JSON.parse(jsonIndex.stdout) as {
    ok: boolean;
    command: string;
    result: { topics: readonly { topic: string; title: string; description: string }[] };
  };
  assert.equal(indexEnvelope.ok, true);
  assert.equal(indexEnvelope.command, 'docs');
  assert.deepEqual(
    indexEnvelope.result.topics.map((t) => t.topic),
    [...CANONICAL_TOPICS],
  );

  for (const topic of CANONICAL_TOPICS) {
    const textTopic = runCli(['docs', topic]);
    assert.equal(textTopic.status, 0, `docs ${topic} failed: ${textTopic.stderr}`);
    assert.ok(textTopic.stdout.trim().length > 100, `docs ${topic} unexpectedly short`);

    const jsonTopic = runCli(['docs', topic, '--json']);
    assert.equal(jsonTopic.status, 0, `docs ${topic} --json failed: ${jsonTopic.stderr}`);
    const parsed = JSON.parse(jsonTopic.stdout) as {
      ok: boolean;
      result: { topic: string; markdown: string };
    };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.result.topic, topic);
    assert.equal(parsed.result.markdown.trim(), textTopic.stdout.trim());
  }

  const badTopic = runCli(['docs', 'grammr', '--json']);
  assert.equal(badTopic.status, 2);
  const badParsed = JSON.parse(badTopic.stdout) as {
    ok: boolean;
    diagnostics: readonly { code: string; message: string; hint?: string }[];
  };
  assert.equal(badParsed.ok, false);
  assert.equal(badParsed.diagnostics[0]?.code, 'docs.unknown-topic');
  assert.match(badParsed.diagnostics[0]?.message ?? '', /Did you mean "grammar"\?/);
  assert.equal(badParsed.diagnostics[0]?.hint, "Hint: run 'ashfox docs'");

  // The grammar overview's outer-unit table covers every compiled asset kind; the Record
  // makes typecheck fail when the compiler gains a kind this list (and the docs) lack.
  type AssetKind = Exclude<ReturnType<typeof inspectNativeSource>['kind'], 'module'>;
  const assetKinds: Record<AssetKind, true> = {
    model: true,
    sprite: true,
    sound: true,
    structure: true,
    vfx: true,
    world: true,
  };
  const grammar = runCli(['docs', 'grammar']).stdout;
  for (const kind of Object.keys(assetKinds)) {
    assert.match(grammar, new RegExp(`^\\| \`${kind} \\w+ \\{`, 'm'), `grammar lacks ${kind} unit`);
  }
  assert.ok(!/five asset kinds/.test(grammar), 'grammar must not undercount asset kinds');

  // Legacy alias must be rejected (no legacy aliases).
  const legacyMotion = runCli(['docs', 'motion']);
  assert.equal(legacyMotion.status, 2);
  assert.match(legacyMotion.stderr, /Hint: run 'ashfox docs'/);
};
const testLibraryAndStandaloneStd = (temp: string): void => {
  const nsText = runCli(['library', 'list'], temp);
  assert.equal(nsText.status, 0, nsText.stderr);
  assert.match(nsText.stdout, /std/);

  const nsJson = runCli(['library', 'list', '--json'], temp);
  assert.equal(nsJson.status, 0, nsJson.stderr);
  const nsParsed = JSON.parse(nsJson.stdout) as {
    ok: boolean;
    result: {
      namespaces: readonly { namespace: string; moduleCount: number; domains: string[] }[];
    };
  };
  const stdNs = nsParsed.result.namespaces.find((n) => n.namespace === 'std');
  assert.ok(stdNs && stdNs.moduleCount > 0, 'std namespace must bundle standard library modules');

  const allText = runCli(['library', 'std', 'list'], temp);
  assert.equal(allText.status, 0, allText.stderr);
  assert.match(allText.stdout, /model\/rig\/biped/);

  const soundJson = runCli(['library', 'std', 'list', 'sound', '--json'], temp);
  assert.equal(soundJson.status, 0, soundJson.stderr);
  const soundParsed = JSON.parse(soundJson.stdout) as {
    ok: boolean;
    result: { modules: readonly { module: string; specifier: string }[] };
  };
  assert.ok(soundParsed.result.modules.length > 0);
  assert.ok(soundParsed.result.modules.every((m) => m.module.startsWith('sound/')));

  const foleyJson = runCli(['library', 'std', 'list', 'sound/foley', '--json'], temp);
  assert.equal(foleyJson.status, 0, foleyJson.stderr);
  const foleyParsed = JSON.parse(foleyJson.stdout) as {
    result: { modules: readonly { module: string }[] };
  };
  assert.ok(foleyParsed.result.modules.length > 0);
  assert.ok(foleyParsed.result.modules.every((m) => m.module.startsWith('sound/foley/')));

  const showText = runCli(['library', 'std', 'show', 'model/rig/biped'], temp);
  assert.equal(showText.status, 0, showText.stderr);
  assert.match(showText.stdout, /^ashfox 1/m);

  const showJson = runCli(['library', 'std', 'show', 'model/rig/biped', '--json'], temp);
  assert.equal(showJson.status, 0, showJson.stderr);
  const showParsed = JSON.parse(showJson.stdout) as {
    ok: boolean;
    result: { specifier: string; source: string };
  };
  assert.equal(showParsed.result.specifier, 'std/model/rig/biped');
  assert.equal(showParsed.result.source.trim(), showText.stdout.trim());

  const badNs = runCli(['library', 'stdd', 'list', '--json'], temp);
  assert.equal(badNs.status, 2);
  const badNsJson = JSON.parse(badNs.stdout) as {
    diagnostics: readonly { message: string; hint?: string }[];
  };
  assert.match(badNsJson.diagnostics[0]?.message ?? '', /Did you mean "std"\?/);
  assert.equal(badNsJson.diagnostics[0]?.hint, "Hint: run 'ashfox library std list'");

  const badMod = runCli(['library', 'std', 'show', 'model/rig/bped', '--json'], temp);
  assert.equal(badMod.status, 2);
  const badModJson = JSON.parse(badMod.stdout) as {
    diagnostics: readonly { message: string; hint?: string }[];
  };
  assert.match(badModJson.diagnostics[0]?.message ?? '', /Did you mean "model\/rig\/biped"\?/);
  assert.equal(badModJson.diagnostics[0]?.hint, "Hint: run 'ashfox library std list'");

  // Eject with fail-closed default and --force override.
  const ejectDir = path.join(temp, 'ejected');
  const specifier = 'std/vfx/melee/slash';
  const firstEject = runCli(
    ['library', 'std', 'eject', specifier, '--to', ejectDir, '--json'],
    temp,
  );
  assert.equal(firstEject.status, 0, firstEject.stderr);
  const ejectedPath = path.join(ejectDir, 'slash.ashfox');
  const source = fs.readFileSync(path.join(root, 'packages/library', `${specifier}.ashfox`));
  assert.deepEqual(fs.readFileSync(ejectedPath), source);
  fs.writeFileSync(ejectedPath, 'user content');

  const secondEject = runCli(
    ['library', 'std', 'eject', 'vfx/melee/slash', '--to', ejectDir],
    temp,
  );
  assert.equal(secondEject.status, 2);
  assert.match(secondEject.stderr, /already exists/);
  assert.equal(fs.readFileSync(ejectedPath, 'utf8'), 'user content');
  const forcedEject = runCli(
    ['library', 'std', 'eject', `${specifier}.ashfox`, '--to', ejectDir, '--force', '--json'],
    temp,
  );
  assert.equal(forcedEject.status, 0, forcedEject.stderr);
  const forcedParsed = JSON.parse(forcedEject.stdout) as { result: { overwritten: boolean } };
  assert.equal(forcedParsed.result.overwritten, true);
  assert.deepEqual(fs.readFileSync(ejectedPath), source);

  // Standalone file importing "std/..." must check cleanly via CLI.
  const standaloneDir = path.join(temp, 'standalone-std');
  fs.mkdirSync(standaloneDir, { recursive: true });
  const standaloneFile = path.join(standaloneDir, 'slash_demo.ashfox');
  const standaloneSource = [
    'ashfox 1',
    'vfx slash_demo {',
    '  import "std/vfx/melee/slash" as slash_pal;',
    '  duration = 0.65s;',
    '  fps = 30;',
    '  loop = once;',
    '  palette = slash_pal.CrimsonSlash;',
    '  element arc : slash_arc {',
    '    at = 0.08s..0.38s;',
    '    blend = additive;',
    '    radius = 7u..18u;',
    '    arc = -85deg..105deg;',
    '    pitch = 16deg;',
    '    crossed = true;',
    '    texture slash_streak { posterize = 4; bristles = 60%; seed = 11; }',
    '    dissolve directional_wipe { frames = 9; edge_glow = core; }',
    '    scale = 0.72 -> 1.08 ease_out -> 1.18;',
    '    alpha = 0.4 -> 1.0 snap -> 0.0 ease_in;',
    '  }',
    '  emitter sparks : voxel_burst {',
    '    at = 0.10s..0.60s;',
    '    seed = 42;',
    '    count = 28;',
    '    shape = cone(55deg, 3u);',
    '    particle = shard;',
    '    speed = 18u..34u;',
    '    life = 0.25s..0.52s;',
    '    gravity = -28u;',
    '    drag = 1.4;',
    '    size_over_life = 1.2u -> 0.9u -> 0u;',
    '    color_over_life = core -> mid -> edge;',
    '    blend = additive;',
    '  }',
    '}',
    '',
  ].join('\n');
  fs.writeFileSync(standaloneFile, standaloneSource);
  const checkStd = runCli(['check', standaloneFile], standaloneDir);
  assert.equal(checkStd.status, 0, checkStd.stdout + checkStd.stderr);
  const checkedParsed = JSON.parse(checkStd.stdout) as { ok: boolean; result: { kind: string } };
  assert.equal(checkedParsed.ok, true);
  assert.equal(checkedParsed.result.kind, 'vfx');

  // Stdin standalone check importing "std/..." must also succeed.
  const stdinCheck = spawnSync(
    process.execPath,
    [cli, 'check', '--stdin', '--name', 'slash.ashfox'],
    {
      cwd: standaloneDir,
      input: standaloneSource,
      encoding: 'utf8',
      timeout: 60000,
    },
  );
  assert.equal(stdinCheck.status, 0, stdinCheck.stdout + stdinCheck.stderr);

  // Batch CQRS catalog query: returns all std modules and resolves workspace usedBy in 1 call.
  const catalogStandalone = runCli(['library', 'std', 'catalog', '--json'], temp);
  assert.equal(catalogStandalone.status, 0, catalogStandalone.stderr);
  const catStandaloneParsed = JSON.parse(catalogStandalone.stdout) as {
    ok: boolean;
    result: {
      modules: readonly {
        specifier: string;
        usedBy: readonly unknown[];
        source: string;
      }[];
    };
  };
  assert.equal(catStandaloneParsed.ok, true);
  assert.equal(catStandaloneParsed.result.modules.length, stdNs!.moduleCount);
  assert.ok(catStandaloneParsed.result.modules.every((m) => m.usedBy.length === 0 && m.source));

  const catalogShowcase = runCli(
    ['library', 'std', 'catalog', '--workspace', 'docs/showcase/.ashfoxworkspace', '--json'],
    root,
  );
  assert.equal(catalogShowcase.status, 0, catalogShowcase.stderr);
  const catShowcaseParsed = JSON.parse(catalogShowcase.stdout) as {
    ok: boolean;
    result: {
      modules: readonly {
        specifier: string;
        usedBy: readonly { entryName: string; sourcePath: string }[];
      }[];
    };
  };
  assert.equal(catShowcaseParsed.ok, true);
  const bipedEntry = catShowcaseParsed.result.modules.find(
    (m) => m.specifier === 'std/model/rig/biped',
  );
  assert.ok(bipedEntry, 'catalog must include std/model/rig/biped');
  // These hand-rigged models have no biped imports. The probe below covers transitive usage.
  assert.deepEqual(bipedEntry.usedBy, []);

  assert.equal(
    runCli(['library', 'std', 'list', '--workspace', 'docs/showcase/.ashfoxworkspace'], root)
      .status,
    2,
  );
  assert.equal(
    runCli(['library', 'std', 'catalog', '--workspace', 'missing.ashfoxworkspace'], temp).status,
    2,
  );
};

const runCatalog = (workspace: string, cwd: string) =>
  runCli(['library', 'std', 'catalog', '--workspace', workspace, '--json'], cwd);

const readCatalogUsage = (workspace: string, cwd: string) => {
  const result = runCatalog(workspace, cwd);
  assert.equal(result.status, 0, result.stderr || result.stdout.slice(0, 500));
  const catalog = JSON.parse(result.stdout) as {
    result: {
      modules: readonly {
        specifier: string;
        usedBy: readonly {
          workspace: string;
          packageName: string;
          entryName: string;
          sourcePath: string;
        }[];
      }[];
    };
  };
  return catalog.result.modules.map(({ specifier, usedBy }) => ({ specifier, usedBy }));
};

const assertCatalogConfigFailure = (
  workspace: string,
  cwd: string,
  source: string,
  expectedCode: string,
  expectedMessage: RegExp,
): void => {
  fs.writeFileSync(workspace, source);
  const result = runCatalog(workspace, cwd);
  assert.equal(result.status, 2, result.stderr);
  const report = JSON.parse(result.stdout) as {
    ok: boolean;
    diagnostics: readonly { code: string; message: string }[];
  };
  assert.equal(report.ok, false);
  const [diagnostic] = report.diagnostics;
  assert.equal(diagnostic.code, expectedCode);
  assert.match(diagnostic.message, /\.ashfoxworkspace\.mjs/);
  assert.match(diagnostic.message, expectedMessage);
};

const writeCatalogOverrideFixture = (temp: string) => {
  // Local workspace overrides under packages/library/std/ take precedence over bundled std modules.
  const overrideDir = path.join(temp, 'std-override');
  fs.mkdirSync(path.join(overrideDir, 'assets/models'), { recursive: true });
  fs.mkdirSync(path.join(overrideDir, 'library/std/model/anatomy'), { recursive: true });
  const overrideWsPath = path.join(overrideDir, '.ashfoxworkspace');
  const configuration = JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'std-override',
    packages: [
      {
        name: 'models',
        root: 'assets/models',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: [{ name: 'probe', path: 'probe.ashfox' }],
          modules: [],
          dependencies: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });
  fs.writeFileSync(overrideWsPath, configuration);
  fs.writeFileSync(
    path.join(overrideDir, 'assets/models/probe.ashfox'),
    'ashfox 1\nmodel probe {\n  import "std/model/anatomy/human_body" as body;\n}\n',
  );
  fs.writeFileSync(
    path.join(overrideDir, 'library/std/model/anatomy/human_body.ashfox'),
    'ashfox 1\nmodule human_body {\n  import "std/model/rig/quadruped" as q;\n}\n',
  );
  return { overrideWsPath, configuration };
};

const testCatalogWorkspaceFormats = (temp: string): void => {
  const { overrideWsPath, configuration } = writeCatalogOverrideFixture(temp);
  const jsonUsage = readCatalogUsage(overrideWsPath, temp);
  const usedByNames = (spec: string) =>
    jsonUsage.find((m) => m.specifier === spec)?.usedBy.map((u) => u.entryName) ?? [];
  assert.deepEqual(usedByNames('std/model/anatomy/human_body'), ['probe']);
  assert.deepEqual(usedByNames('std/model/rig/quadruped'), ['probe']);
  assert.deepEqual(usedByNames('std/model/rig/biped'), []);

  // Keep one configuration per workspace root.
  fs.unlinkSync(overrideWsPath);
  const executablePath = overrideWsPath + '.mjs';
  fs.writeFileSync(executablePath, `export default ${configuration};\n`);
  assert.deepEqual(
    readCatalogUsage(executablePath, temp),
    jsonUsage.map(({ specifier, usedBy }) => ({
      specifier,
      usedBy: usedBy.map((ref) => ({ ...ref, workspace: ref.workspace + '.mjs' })),
    })),
  );

  assertCatalogConfigFailure(
    executablePath,
    temp,
    `export default { ...${configuration}, name: 42 };`,
    'workspace.config',
    /\/name/,
  );
  assertCatalogConfigFailure(
    executablePath,
    temp,
    'throw new Error("catalog configuration failed");',
    'workspace.evaluate',
    /catalog configuration failed/,
  );
};

const testAtomicEject = (temp: string): void => {
  const dir = path.join(temp, 'atomic-eject');
  const target = path.join(dir, 'bow.ashfox');
  const source = fs.readFileSync(
    path.join(root, 'packages/library/std/model/weapon/bow.ashfox'),
    'utf8',
  );
  const winner = fs.readFileSync(
    path.join(root, 'packages/library/std/model/motion/humanoid/bow.ashfox'),
  );
  const args = ['library', 'std', 'eject', 'model/weapon/bow', '--to', dir, '--json'];
  const preload = path.join(temp, 'eject-injection.cjs');
  const req = ['--require', preload];
  const installHook = (body: string) =>
    fs.writeFileSync(
      preload,
      `const fs=require('node:fs'),w=fs.writeFileSync;fs.writeFileSync=(f,d,o)=>{if(d!==${JSON.stringify(source)})return w(f,d,o);${body}};`,
    );
  installHook(
    `w(f,d.slice(0,17),o);throw Object.assign(new Error('injected write failure'),{code:'ENOSPC'});`,
  );
  const fail = (flags: string[], expected: Buffer | null, entries: string[]) => {
    if (expected) fs.writeFileSync(target, expected);
    const result = runCli([...args, ...flags], temp, req);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr + result.stdout, /injected write failure/);
    if (expected) assert.deepEqual(fs.readFileSync(target), expected);
    assert.deepEqual(fs.readdirSync(dir), entries);
  };
  fail([], null, []);
  fail(['--force'], Buffer.from([0, 255, 1, 10]), ['bow.ashfox']);
  fs.unlinkSync(target);
  installHook(
    `const r=require('node:child_process').spawnSync(process.execPath,process.argv.slice(1).map(a=>a==='model/weapon/bow'?'model/motion/humanoid/bow':a),{encoding:'utf8',timeout:60000});require('node:assert/strict').equal(r.status,0,r.stderr+r.stdout);return w(f,d,o);`,
  );
  const assertCollision = (stderrMatch?: RegExp) => {
    const res = runCli(args, temp, req);
    assert.equal(res.status, 2, res.stderr + res.stdout);
    assert.equal(JSON.parse(res.stdout).diagnostics[0].code, 'library.eject-exists');
    if (stderrMatch) assert.match(res.stderr, stderrMatch);
    assert.deepEqual(fs.readFileSync(target), winner);
  };
  assertCollision();
  assert.deepEqual(fs.readdirSync(dir), ['bow.ashfox']);
  const rmHook = `const fs=require('node:fs'),rm=fs.rmSync;fs.rmSync=(p,o)=>{if(String(p).includes('.ashfox-eject-'))throw Object.assign(new Error('injected rm failure'),{code:'EACCES'});return rm(p,o);};`;
  fs.writeFileSync(preload, rmHook);
  assertCollision(/injected rm failure/);
  for (const overwritten of [true, false]) {
    if (!overwritten) fs.unlinkSync(target);
    const res = runCli([...args, ...(overwritten ? ['--force'] : [])], temp, req);
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.equal(JSON.parse(res.stdout).result.overwritten, overwritten);
    assert.match(res.stderr, /injected rm failure/);
    assert.equal(fs.readFileSync(target, 'utf8'), source);
  }
};

const main = (): void => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-libdocs-'));
  try {
    testDocsCommand();
    testLibraryAndStandaloneStd(temp);
    testAtomicEject(temp);
    testCatalogWorkspaceFormats(temp);
    process.stdout.write('libdocs: ashfox docs, library, and standalone std imports passed\n');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

main();
