import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  SHADER_CORE_MODULES,
  emitShaderCore,
  spliceGeneratedBlocks,
  type ShaderCoreDialect,
  type ShaderCoreModule,
} from '../../../../library/sdk/shader-core/emit';

const CORE_DIR = path.resolve(__dirname, '../../../../library/sdk/shader-core');
const source = (module: ShaderCoreModule): string =>
  fs.readFileSync(path.join(CORE_DIR, `${module}.core.glsl`), 'utf8');
const DIALECTS: readonly ShaderCoreDialect[] = ['glsl', 'gdshader', 'hlsl'];

// 1. All six kernels exist and emit deterministically in every dialect.
assert.deepEqual(
  [...SHADER_CORE_MODULES],
  ['noise', 'sky', 'aerial', 'waterOptics', 'wetness', 'terrainPom'],
);
const balanced = (text: string, open: string, close: string): boolean => {
  let depth = 0;
  for (const ch of text) {
    depth += ch === open ? 1 : ch === close ? -1 : 0;
    if (depth < 0) return false;
  }
  return depth === 0;
};
for (const module of SHADER_CORE_MODULES) {
  const kernel = source(module);
  assert.ok(/\bashfox\w+\s*\(/.test(kernel), `${module} declares ashfox kernels`);
  for (const dialect of DIALECTS) {
    const first = emitShaderCore(module, kernel, dialect);
    assert.equal(
      emitShaderCore(module, kernel, dialect),
      first,
      `${module}/${dialect} deterministic`,
    );
    assert.equal(
      emitShaderCore(module, kernel.replace(/\n/g, '\r\n'), dialect),
      first,
      'EOL agnostic',
    );
    assert.ok(
      first.startsWith(
        `// Generated from library/sdk/shader-core/${module}.core.glsl (${dialect})`,
      ),
    );
    assert.ok(
      balanced(first, '(', ')') && balanced(first, '{', '}'),
      `${module}/${dialect} balanced`,
    );
    assert.ok(!/ashfoxVec3|[ \t]+$/m.test(first), `${module}/${dialect} fully lowered`);
    if (dialect === 'hlsl') {
      assert.ok(
        !/\b(vec[234]|ivec[234]|mat[234]|mix|fract|mod)\b/.test(first),
        `${module} HLSL tokens`,
      );
    } else {
      assert.ok(
        !/\b(saturate|float[234]|lerp|frac)\b/.test(first),
        `${module}/${dialect} GLSL tokens`,
      );
    }
  }
  assert.equal(
    emitShaderCore(module, kernel, 'glsl').split('\n').slice(1).join('\n'),
    emitShaderCore(module, kernel, 'gdshader').split('\n').slice(1).join('\n'),
    'GLSL ES 300 and GDShader share one lowering',
  );
}

// 2. Mechanical translation rules.
const probe =
  'vec3 f(ivec2 c, mat3 m) { return mix(ashfoxVec3(saturate(fract(mod(1.0, 2.0)))), vec3(0.0), 0.5); }';
assert.equal(
  emitShaderCore('noise', probe, 'hlsl').split('\n')[1],
  'float3 f(int2 c, float3x3 m) { return lerp(((float3)(saturate(frac(fmod(1.0, 2.0))))), float3(0.0), 0.5); }',
);
assert.equal(
  emitShaderCore('noise', probe, 'glsl').split('\n')[1],
  'vec3 f(ivec2 c, mat3 m) { return mix(vec3(clamp(fract(mod(1.0, 2.0)), 0.0, 1.0)), vec3(0.0), 0.5); }',
);
assert.match(
  emitShaderCore('noise', 'float g(float x) { return saturate(saturate(x)); }', 'gdshader'),
  /clamp\(clamp\(x, 0\.0, 1\.0\), 0\.0, 1\.0\)/,
);
assert.throws(
  () => emitShaderCore('noise', 'float x() { return 1.0; }', 'wgsl'),
  /no registered translator/,
);
for (const impure of [
  'uniform float u;',
  'varying vec2 v;',
  'float s() { return texture(t, v).r; }',
  '#define X 1',
]) {
  assert.throws(() => emitShaderCore('noise', impure, 'glsl'), /pure subset/);
}

// 3. Wetness gating: _SKY_EXPOSURE dry gate with early-out, never the cave-only _SKY_ACCESS.
const wetness = source('wetness');
assert.match(wetness, /ashfoxWetSkyMask\(float skyExposure,/);
assert.match(wetness, /skyExposure <= dryCutoff\) \{\n\s*return 0\.0;/);
assert.ok(
  !/skyAccess/i.test(wetness.replace(/^\/\/.*$/gm, '')),
  'wetness kernels never read _SKY_ACCESS',
);
assert.match(
  wetness,
  /void ashfoxApplyWetnessPbr\([^)]*\) \{\n\s*if \(wetMask <= 0\.0 && puddleMask <= 0\.0\) \{\n\s*return;/,
);

// 4. Marker splicing preserves outside bytes and indentation, and validates structure.
const emit = (module: ShaderCoreModule): string => `// ${module}\nbody();`;
const host =
  'pre\n  // @ashfox:generated-start noise\n  old\n  // @ashfox:generated-end noise\n\n// @ashfox:generated-start sky\n// @ashfox:generated-end sky\npost';
const spliced = spliceGeneratedBlocks(host, emit);
assert.equal(
  spliced,
  'pre\n  // @ashfox:generated-start noise\n  // noise\n  body();\n  // @ashfox:generated-end noise\n\n// @ashfox:generated-start sky\n// sky\nbody();\n// @ashfox:generated-end sky\npost',
);
assert.equal(spliceGeneratedBlocks(spliced, emit), spliced, 'splicing is idempotent');
assert.equal(spliceGeneratedBlocks('no markers', emit), 'no markers');
assert.throws(
  () => spliceGeneratedBlocks('// @ashfox:generated-end noise', emit),
  /stray end marker/,
);
assert.throws(
  () =>
    spliceGeneratedBlocks(
      '// @ashfox:generated-start wetness\n// @ashfox:generated-end wetness',
      emit,
    ),
  /requires an earlier 'noise'/,
);
assert.throws(
  () =>
    spliceGeneratedBlocks('// @ashfox:generated-start noise\n// @ashfox:generated-start sky', emit),
  /nested block/,
);
assert.throws(
  () =>
    spliceGeneratedBlocks('// @ashfox:generated-start noise\n// @ashfox:generated-end sky', emit),
  /closed by 'sky'/,
);
