import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ManifestCase } from '../gamecases';

const PREFIX = 'ASHFOX_WIRE_RESULT:';

const probe = (command: string, args: string[]): string | null => {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 10000 });
  if (result.error && (result.error as NodeJS.ErrnoException).code === 'ENOENT') return null;
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${command}: ${result.stderr}`);
  return result.stdout.trim();
};

const run = (
  command: string,
  args: string[],
  cwd: string,
  cases: readonly ManifestCase[],
): void => {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${command}: ${result.stderr}\n${result.stdout}`);
  const output = result.stdout.split('\n').find((line) => line.startsWith(PREFIX));
  assert.ok(
    output,
    `${command} returned no conformance results: ${result.stderr}\n${result.stdout}`,
  );
  const errors: unknown = JSON.parse(output.slice(PREFIX.length));
  assert.ok(Array.isArray(errors));
  assert.equal(errors.length, cases.length);
  cases.forEach(({ label, diagnostic }, i) => {
    const error: unknown = errors[i];
    if (diagnostic) {
      assert.equal(typeof error, 'string', `${command}: ${label}`);
      assert.match(String(error), diagnostic, `${command}: ${label}`);
    } else assert.ok(error === null || error === '', `${command}: ${label}: ${String(error)}`);
  });
};

const requireOnCi = (value: string | undefined, toolchain: string): string | undefined => {
  if (process.env.CI !== undefined)
    assert.ok(value, `CI native wire conformance requires ${toolchain}`);
  return value;
};

const godotCommand = (): string | undefined =>
  ['godot4', 'godot'].find((bin) => probe(bin, ['--version'])?.startsWith('4.'));

const dotnetFramework = (): string | undefined => {
  const sdks = probe('dotnet', ['--list-sdks']);
  const majors = (sdks ?? '')
    .split('\n')
    .map((line) => Number(/^\d+/.exec(line)?.[0]))
    .filter((n) => n >= 6);
  return majors.length ? `net${Math.max(...majors)}.0` : undefined;
};

const godot = (
  root: string,
  command: string,
  source: string,
  cases: readonly ManifestCase[],
): void => {
  const script = `extends SceneTree\n${source}\n\nfunc _initialize():\n\tvar cases = JSON.parse_string(FileAccess.get_file_as_string("res://corpus.json"))\n\tvar results := []\n\tfor wire in cases:\n\t\tresults.append(AshfoxGameWire.manifest_error(JSON.parse_string(wire)))\n\tprint("${PREFIX}" + JSON.stringify(results))\n\tquit()\n`;
  fs.writeFileSync(
    path.join(root, 'project.godot'),
    'config_version=5\n[application]\nconfig/name="Ashfox wire test"\n',
  );
  fs.writeFileSync(path.join(root, 'wire.gd'), script);
  run(command, ['--headless', '--path', root, '--script', 'wire.gd'], root, cases);
};

const unity = (
  root: string,
  framework: string,
  source: string,
  cases: readonly ManifestCase[],
): void => {
  // The emitted wire reader has no UnityEngine dependency: compile and run its actual C# on .NET.
  fs.writeFileSync(
    path.join(root, 'NuGet.Config'),
    '<configuration><packageSources><clear /></packageSources></configuration>',
  );
  fs.writeFileSync(
    path.join(root, 'Wire.csproj'),
    `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>${framework}</TargetFramework><RestoreSources></RestoreSources><NuGetAudit>false</NuGetAudit></PropertyGroup></Project>`,
  );
  fs.writeFileSync(
    path.join(root, 'Wire.cs'),
    `using System;\nusing System.Collections.Generic;\nusing System.Globalization;\nusing System.Text;\nnamespace Ashfox.Runtime {\n${source}\n}\n`,
  );
  fs.writeFileSync(
    path.join(root, 'Program.cs'),
    `using System;\nusing System.IO;\nusing System.Text.Json;\nusing System.Linq;\nusing Ashfox.Runtime;\nvar corpus = JsonSerializer.Deserialize<string[]>(File.ReadAllText("corpus.json"));\nConsole.WriteLine("${PREFIX}" + JsonSerializer.Serialize(corpus.Select(AshfoxGameWire.ManifestError)));\n`,
  );
  run('dotnet', ['run', '--project', 'Wire.csproj'], root, cases);
};

/** Both native readers are required on CI; local runs use the installed toolchains. */
export const checkNativeWire = (gd: string, cs: string, cases: readonly ManifestCase[]): void => {
  const command = requireOnCi(godotCommand(), 'Godot 4');
  const framework = requireOnCi(dotnetFramework(), '.NET SDK 6 or newer');
  if (!command && !framework) return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-native-wire-'));
  try {
    fs.writeFileSync(path.join(root, 'corpus.json'), JSON.stringify(cases.map((c) => c.json)));
    if (command) godot(root, command, gd, cases);
    if (framework) unity(root, framework, cs, cases);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};
