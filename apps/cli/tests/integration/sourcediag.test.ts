'use strict';
import { commandOutput } from './support/observecheck';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Source typos in every domain are author errors: exit 1, the domain's own code, the owning
// source file and a structured file:line:col location; never build.failure/exit 3 and never
// blamed on .ashfoxworkspace. Also covers per-verb --help and accurate argument errors.
const root = path.resolve(__dirname, '../../../..');
const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-sourcediag-'));

interface Diagnostic {
  readonly code: string;
  readonly file?: string;
  readonly message: string;
  readonly location?: { readonly file: string; readonly line: number; readonly column: number };
}

void (async () => {
  try {
    const assets = path.join(temp, 'assets');
    fs.cpSync(path.join(root, 'docs/showcase/assets'), assets, { recursive: true });
    for (const [rel, domain] of [
      ['models/tideline_heron.ashfox', 'model'],
      ['sprites/column_basalt.ashfox', 'sprite'],
      ['sounds/wind_tunnel.ashfox', 'sound'],
      ['vfx/sand_eddy.ashfox', 'vfx'],
      ['structures/kiln_hall.ashfox', 'structure'],
      ['worlds/floating_orchard.ashfox', 'world'],
    ] as const) {
      const file = path.join(assets, rel);
      const original = fs.readFileSync(file, 'utf8');
      const lines = original.split('\n');
      lines.splice(2, 0, '  @@ typo @@');
      fs.writeFileSync(file, lines.join('\n'));
      for (const verb of ['check', 'build']) {
        const result = await commandOutput([verb, file, '--json']);
        assert.equal(result.status, 1, `${domain} ${verb}: ${result.stdout}${result.stderr}`);
        const envelope = JSON.parse(result.stdout) as { ok: boolean; diagnostics: Diagnostic[] };
        assert.equal(envelope.ok, false);
        const first = envelope.diagnostics[0]!;
        assert.notEqual(first.code, 'build.failure', `${domain}: ${JSON.stringify(first)}`);
        assert.notEqual(first.code, 'workspace.compile', `${domain}: ${JSON.stringify(first)}`);
        assert.ok(first.file?.endsWith(path.basename(rel)), `${domain}: ${JSON.stringify(first)}`);
        assert.doesNotMatch(first.message, /^\[\{/, `${domain}: message must not be JSON text`);
        assert.equal(first.location?.line, 3, `${domain}: ${JSON.stringify(first)}`);
      }
      const human = await commandOutput(['check', file]);
      assert.equal(human.status, 1);
      assert.match(human.stderr, new RegExp(`${path.basename(rel)}:3:\\d+: `), human.stderr);
      fs.writeFileSync(file, original);
    }

    const vfx = path.join(assets, 'vfx/sand_eddy.ashfox');
    const valid = fs.readFileSync(vfx, 'utf8');
    const invalid = valid.replace('duration =', 'duraton =');
    fs.writeFileSync(vfx, invalid);
    for (const command of ['check', 'build']) {
      const runResult = await commandOutput([command, vfx, '--json']);
      assert.equal(runResult.status, 1, runResult.stderr);
      const [issue] = JSON.parse(runResult.stdout).diagnostics;
      assert.equal(issue.severity, 'error');
      assert.equal(issue.actual, 'duraton');
      assert.ok(issue.expected.fields.includes('duration'));
      assert.equal(issue.suggestions[0], 'duration');
      assert.equal(issue.location.span.start.offset, invalid.indexOf('duraton'));
      assert.equal(issue.fix.replacement, 'duration');
      assert.equal(issue.docs, 'ashfox docs vfx');
    }
    fs.writeFileSync(vfx, valid);
    for (const args of [
      ['build', '--help'],
      ['help', 'render'],
      ['--help', 'check'],
    ]) {
      const help = await commandOutput([...args]);
      assert.equal(help.status, 0, `${args.join(' ')}: ${help.stderr}`);
      assert.match(help.stdout, /^Usage: ashfox /);
    }
    const doctor = JSON.parse((await commandOutput(['doctor', '--json'])).stdout).result as {
      usage: string;
    };
    assert.match(doctor.usage, /ashfox build <input> \[--json\] \[--no-cache\]/);
    const missing = await commandOutput(['build', '--json']);
    assert.equal(missing.status, 2);
    assert.match(JSON.parse(missing.stdout).diagnostics[0].message, /^Missing <input>/);
    const typo = await commandOutput(['bild', 'x']);
    assert.equal(typo.status, 2);
    assert.match(typo.stdout + typo.stderr, /Did you mean "build"\?/);

    const badSprite = path.join(temp, 'bad_hint.ashfox');
    fs.writeFileSync(
      badSprite,
      'ashfox 1\nsprite bad {\n  canvs = (16, 16);\n  rect r { from = (0px, 0px); to = (16px, 16px); color = #ffffff; }\n}\n',
    );
    const hintText = await commandOutput(['check', badSprite]);
    assert.notEqual(hintText.status, 0);
    assert.match(hintText.stderr, /Did you mean "canvas"\?/);
    assert.match(hintText.stderr, /Hint: run 'ashfox docs sprite'/);
    const hintJson = await commandOutput(['check', badSprite, '--json']);
    assert.notEqual(hintJson.status, 0);
    const hintParsed = JSON.parse(hintJson.stdout) as {
      ok: boolean;
      diagnostics: readonly { hint?: string }[];
    };
    assert.equal(hintParsed.ok, false);
    assert.equal(hintParsed.diagnostics[0]?.hint, "Hint: run 'ashfox docs sprite'");

    const cliDocs = fs.readFileSync(path.join(root, 'docs/guides/cli.md'), 'utf8');
    const { CLI_USAGE } =
      require('../../src/commands/usage') as typeof import('../../src/commands/usage');
    for (const usage of Object.values(CLI_USAGE)) {
      assert.ok(
        cliDocs.includes(`\`${usage.synopsis.replaceAll('|', '\\|')}\``),
        `docs/guides/cli.md must list ${usage.synopsis}`,
      );
    }
    // A model whose GLB export throws must fail check, not report a 0-draw-call budget.
    const { inspect } =
      require('../../src/observe/inspect') as typeof import('../../src/observe/inspect');
    const brokenModel: Parameters<typeof inspect>[0] = JSON.parse(
      JSON.stringify({
        kind: 'model',
        revision: 'r',
        declarations: { outputs: [], previews: [] },
        document: { id: 'm', scene: { nodes: {} }, textures: {}, animations: {}, settings: {} },
        product: { kind: 'model', sourcePath: 'models/m.ashfox', model: { profile: 'prop' } },
        project: {},
      }),
    );

    await assert.rejects(
      () => inspect(brokenModel),
      (error: { code?: string; exitCode?: number; message?: string }) =>
        error.code === 'observe.export' &&
        error.exitCode === 1 &&
        /^GLB export failed: /.test(String(error.message)),
    );
    console.log(
      'CLI source diagnostics: six domains exit 1 with file:line:col; verb help and args ok',
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
})();
