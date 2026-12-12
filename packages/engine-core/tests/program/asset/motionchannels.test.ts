import assert from 'node:assert/strict';
import { compileWorkspace, rig, root } from './parserfixture';

const rotation = (degrees: number) => `(${degrees}deg, 0deg, 0deg)`;
const track = (degrees: number) =>
  `track chest.rotation { key 0s = ${rotation(degrees)} linear; key 1s = ${rotation(degrees)} step; }`;
const entry = (degrees: number) => `chest.rotation = ${rotation(degrees)};`;
const sourceWith = (body: string) =>
  rig.replace('    track chest.rotation', `${body}\n    track chest.rotation`);

const valid = compileWorkspace(root, {
  rig: sourceWith(`
    layer first : override { ${track(1)} }
    layer second : additive { ${track(2)} }
    pose start { ${entry(1)} root.rotation = ${rotation(3)}; root.scale = (1, 1, 1); }
    pose end { ${entry(2)} }
  `),
});
assert.ok(valid.ok, valid.ok ? '' : valid.diagnostics.map((d) => d.message).join('\n'));

for (const [body, duplicate] of [
  [`layer first : override { ${track(1)} ${track(2)} }`, track(2)],
  [`pose start { ${entry(1)} root.rotation = ${rotation(3)}; ${entry(2)} }`, entry(2)],
  [track(1), 'track chest.rotation {\n'],
]) {
  const source = sourceWith(body);
  const result = compileWorkspace(root, { rig: source });
  assert.ok(!result.ok, body);
  assert.deepEqual(
    result.diagnostics.map(({ code, path, span }) => [code, path, span.start.offset]),
    [['asset.duplicate-motion-track', 'dragon/rig.ashfox', source.indexOf(duplicate)]],
  );
}
