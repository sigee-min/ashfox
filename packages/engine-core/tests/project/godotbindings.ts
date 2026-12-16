import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { emitShaderCore } from '../../../library/sdk/shader-core/emit';
import assert from 'node:assert/strict';
import { LOOK_QUALITY_TIERS, type LookQualityTier } from '../../../library/sdk/spec/look';

function shadowModes(runtime: string) {
  const table = runtime.match(/^\tconst SHADOW_MODES := \{([^}]+)\}/m)![1]!;
  const modes = new Map(
    [...table.matchAll(/(\d+): DirectionalLight3D\.(SHADOW_\w+),/g)].map(
      ([, count, mode]) => [Number(count), mode] as const,
    ),
  );
  assert.equal(modes.size, 4);
  assert.match(
    runtime,
    /_sun_light\.directional_shadow_mode = SHADOW_MODES\[_tier\.csmCascades\]$/m,
  );
  const expected: Record<LookQualityTier, string> = {
    mobile: 'SHADOW_ORTHOGONAL',
    balanced: 'SHADOW_PARALLEL_2_SPLITS',
    high: 'SHADOW_PARALLEL_4_SPLITS', // No native three-split mode.
    ultra: 'SHADOW_PARALLEL_4_SPLITS',
  };
  for (const [tier, spec] of Object.entries(LOOK_QUALITY_TIERS))
    assert.equal(modes.get(spec.csmCascades), expected[tier as LookQualityTier], tier);
}

export function verifyGodotBindings(runtime: string) {
  const kernel = emitShaderCore(
    'surface',
    readFileSync(resolve(__dirname, '../../../library/sdk/shader-core/surface.core.glsl'), 'utf8'),
    'gdshader',
  );
  for (const label of ['ASHFOX_TERRAIN_ARRAY_SHADER', 'ASHFOX_WORLD_SCATTER_SHADER']) {
    const line = runtime.split('\n').find((row) => row.startsWith('const ' + label + ' := '))!;
    const shader = JSON.parse(line.slice(line.indexOf(':= ') + 3)) as string;
    assert.ok(shader.includes(kernel));
    if (label === 'ASHFOX_WORLD_SCATTER_SHADER') {
      assert.match(shader, /atlas_slot = CUSTOM2.x;[\s\S]*surfaceAtlas\(atlas_slot,/);
      assert.match(shader, /surfaceRects\[int\(source\)\]/);
      assert.doesNotMatch(shader, /for\s*\([^)]*surfaceCount/);
      for (const map of ['roughness', 'metallic', 'emission', 'ao'])
        assert.ok(shader.includes('layer >= 0.0 ? textureGrad(actor_' + map + '_tex, uv, dx, dy)'));
    } else {
      assert.match(
        shader,
        /dFdx\(uv\)[\s\S]*dFdy\(wp\)[\s\S]*normalize\(v\) \* tilt.y\) \* sign\(det\)/,
      );
      assert.match(shader, /mat3\(VIEW_MATRIX\) \* surfaceTilt\(tilt.xy, UV, v_wet_world_pos\)/);
    }
    assert.equal(shader.match(/void light\(\)/g)?.length, 1);
    assert.match(shader, /surfaceFace\(CUSTOM3.zw, CUSTOM1\)/);
    assert.match(shader, /voxel_optics = optics;/);
    assert.match(shader, /SPECULAR_LIGHT \+= LIGHT_COLOR \* response/);
    assert.match(shader, /surfaceFinish\(v_wet_world_pos/);
    assert.match(shader, /CLEARCOAT = optics.z/);
    assert.match(shader, /CLEARCOAT_ROUGHNESS = optics.w/);
  }
  assert.match(runtime, /get\("ashfoxTerrainArray", \{\}\)/);
  assert.match(runtime, /atlas.get\("layers", \[\]\)/);
  assert.match(runtime, /_bind_surface_layers\(sm, atlas\)/);

  assert.match(runtime, /attrs\["_POM_BOUNDS"\][\s\S]*arrays\[Mesh.ARRAY_CUSTOM2\] = _atlas_slots/);
  shadowModes(runtime);
  assert.match(
    runtime,
    /func apply_glb_look\([\s\S]*?_attach_post\(\)\s+_apply_atmosphere_stage\(\)\s+return true/,
  );
  assert.match(
    runtime,
    /func _apply_atmosphere_stage\([\s\S]*?_bind_lighting\(sun, fill\)\s+_push_aerial_params\(\)/,
  );
}
