'use strict';

const assert = require('node:assert/strict');

function section(text, start, end) {
  const first = text.indexOf(start);
  const last = text.indexOf(end, first + start.length);
  assert.ok(first >= 0 && last > first, start);
  return text.slice(first, last);
}

function expect(text, ...fragments) {
  for (const fragment of fragments)
    assert.ok(text.includes(fragment), 'Missing binding: ' + fragment);
}

function sampling(shader, unity) {
  const sample = shader.slice(shader.indexOf('ashfoxFoliageLevel('));
  const size = unity ? '_MainTex_TexelSize.zw' : 'vec2(textureSize(albedo_tex, 0))';
  const mix = unity ? 'lerp' : 'mix';
  expect(
    sample,
    'scale = exp2(level);',
    'centerUv = (floor(pixels / scale) + 0.5) * scale / ' + size + ';',
    unity
      ? 'return tex2Dlod(_MainTex, float4(centerUv, 0.0, level));'
      : 'return textureLod(albedo_tex, centerUv, level);',
    'pixels = atlasUv * ' + size + ';',
    unity
      ? 'footprint = max(length(ddx(pixels)), length(ddy(pixels)));'
      : 'footprint = max(length(dFdx(pixels)), length(dFdy(pixels)));',
    'lod = min(log2(max(footprint, 1.0)), 4.0);',
    'lo = floor(lod);',
    'a = ashfoxFoliageLevel(pixels, lo);',
    'b = ashfoxFoliageLevel(pixels, ceil(lod));',
    'coverage = ' + mix + '(a.a, b.a, lod - lo);',
    'rgb = ' + mix + '(a.rgb * a.a, b.rgb * b.a, lod - lo);',
    'rgb / max(coverage, 0.00001), coverage);',
  );
}

function unityBindings(files) {
  const cs = files.get('AshfoxRuntime.cs');
  expect(
    section(cs, 'public void RegisterChunk(', 'private void BindStreamedScatter('),
    'AttachNodeMetaFromGlb(chunkGo, glb)',
    'IndexAndShareScopeRenderers(chunkGo, waterOut, floraOut)',
  );
  const bind = section(
    cs,
    'private void IndexAndShareScopeRenderers(',
    'public void ConfigureStaticHierarchy(',
  );
  expect(
    bind,
    'var foliageSh = Shader.Find("Ashfox/WorldFoliageMask");',
    'var leafSh = Shader.Find("Ashfox/WorldLeafBlock");',
    'bool isGround = role == "flora_ground" || matName == "world_flora_mask";',
    'bool isLeafBlock = role == "leaf_shell" || matName == "world_leaf_block";',
    'bool isScatter = matName == "world_scatter";',
    'r.shadowCastingMode = isGround ? UnityEngine.Rendering.ShadowCastingMode.Off : UnityEngine.Rendering.ShadowCastingMode.On;',
    'r.receiveShadows = true;',
    'var targetSh = (isLeafBlock || isScatter) ? leafSh : foliageSh;',
    'dst = src.shader == targetSh ? new Material(src) : new Material(targetSh);',
    'string albedo = src.HasProperty("baseColorTexture") ? "baseColorTexture" : src.HasProperty("_BaseMap") ? "_BaseMap" : "_MainTex";',
    'dst.SetTexture("_MainTex", src.GetTexture(albedo));',
    'else { dst.SetFloat("_IsOpaque", 0f); dst.SetFloat("_Cull", 0f); }',
    'if (!isScatter) dst.SetFloat("_Cutoff", 0.5f);',
    'r.sharedMaterial = dst;',
  );
  const ground = files.get('AshfoxWorldFoliageMask.shader');
  const leaf = files.get('AshfoxWorldLeafBlock.shader');
  sampling(ground, true);
  sampling(leaf, true);
  expect(
    ground,
    'Shader "Ashfox/WorldFoliageMask"',
    'col = ashfoxFoliageSample(i.uv)',
    'clip(col.a - _Cutoff);',
    'float ashfoxFloraFade(float camDist)',
    'return 1.0 - smoothstep(95.0, 130.0, camDist);',
    'float floraCollapse = ashfoxFloraFade(length(_WorldSpaceCameraPos - baseWorld));',
    'o.vFloraFade = floraCollapse;',
    'ashfoxFloraWindDisp(',
    'ashfoxFloraLocalDisp(',
    'if (i.vFloraFade <= 0.002) discard;',
    'TRANSFER_SHADOW(o);',
    'ambient + direct * SHADOW_ATTENUATION(i)',
  );
  expect(
    leaf,
    'Shader "Ashfox/WorldLeafBlock"',
    '!actor && _IsOpaque < 0.5 ? ashfoxFoliageSample(baseUv)',
    '_IsOpaque < 0.5) clip(c.a - _Cutoff);',
    '#pragma surface surf Standard fullforwardshadows',
    'float2(-baseWorld.x, baseWorld.z)',
    'fixed facing : VFACE;',
  );
  assert.doesNotMatch(leaf, /float3\(0\.58,\s*0\.74,\s*0\.24\)/);
  assert.doesNotMatch(ground, /float3\(0\.58,\s*0\.74,\s*0\.24\)/);
}

function godotBindings(gd) {
  expect(
    section(gd, 'func register_chunk(', 'func update_collider_ring('),
    'bind_sky_exposure_from_glb(node, glb)',
    '_index_and_share_scope(node, water_out, flora_out, caster_ids)',
  );
  const bind = section(gd, 'func _index_and_share_scope(', 'func bind_crowd(');
  expect(
    bind,
    '_bind_chunk_mesh(mi, scope, flora_out)',
    'var is_ground_flora := role == "flora_ground" or mat_name == "world_flora_mask"',
    'var is_leaf_block := role == "leaf_shell" or mat_name == "world_leaf_block"',
    'has_shadow_surface = has_shadow_surface or not is_ground_flora',
    'if scatter or is_ground_flora or is_leaf_block:',
    '_bind_flora_surface(mi, s, mat, scatter, is_ground_flora, is_leaf_block)',
    'shader_mat = _build_scatter_shader_mat(mat) if scatter else _build_flora_shader_mat(mat, ground, leaf, _flora_sun_dir)',
    'mi.set_surface_override_material(s, shader_mat)',
    'if not has_shadow_surface and not _is_under_interior_props(mi, scope):',
    'mi.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF',
  );
  const builder = section(gd, 'func _build_flora_shader_mat(', 'return sm');
  expect(
    builder,
    'var code := ASHFOX_WORLD_FLORA_SHADER',
    'if _tier.msaaSamples >= 2 and _tier.alphaToCoverage:',
    'sh.code = code',
    'sm.shader = sh',
    'sm.set_shader_parameter("albedo_tex", bm.albedo_texture)',
    'sm.set_shader_parameter("alpha_cut", 0.5)',
    'sm.set_shader_parameter("flora_freq", WEATHER_TUNING.floraGroundFreq if is_ground else WEATHER_TUNING.floraCanopyFreq)',
  );
  const shader = JSON.parse(gd.match(/^const ASHFOX_WORLD_FLORA_SHADER := (.+)$/m)[1]);
  sampling(shader, false);
  expect(
    shader,
    'shader_type spatial;',
    'render_mode cull_disabled',
    'filter_nearest_mipmap, repeat_disable',
    'c = ashfoxFoliageSample(UV)',
    'ALPHA = c.a;',
    'ALPHA_SCISSOR_THRESHOLD = alpha_cut;',
    'float ashfoxFloraFade(float camDist)',
    'return 1.0 - smoothstep(95.0, 130.0, camDist);',
    'float flora_collapse = flora_freq > 1.3 ? ashfoxFloraFade(cam_dist) : 1.0;',
    'ashfoxFloraWindDisp(UV2, base_world.xz,',
    'ashfoxFloraLocalDisp(',
    'v_flora_fade = flora_collapse;',
    'if (v_flora_fade <= 0.002) {\n\t\tdiscard;',
    'ALBEDO = ',
  );
  assert.doesNotMatch(
    shader,
    /shadows_disabled|unshaded|void light\(|vec3\(0\.58,\s*0\.74,\s*0\.24\)/,
  );
}

module.exports = function verifyNativeBindings(sdks) {
  unityBindings(new Map(sdks.unity.map((file) => [file.fileName, file.content])));
  godotBindings(sdks.godot.find((file) => file.fileName === 'ashfox_runtime.gd').content);
};
