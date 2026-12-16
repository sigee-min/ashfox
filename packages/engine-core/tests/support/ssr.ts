import assert from 'node:assert/strict';

export function checkSsrResources(ssr: string) {
  assert.match(ssr, /rd = RenderingServer.get_rendering_device\(\)\s+if rd == null:\s+return/);
  assert.match(
    ssr,
    /func _notification\(what: int\) -> void:\s+if what == NOTIFICATION_PREDELETE:\s+release\(\)/,
  );
  assert.match(
    ssr,
    /func release\(\) -> void:\s+if rd == null:\s+return\s+_release_targets\(\)\s+sync\(\[\], Vector3.ZERO\)/,
  );
  for (const id of [
    'pipeline',
    'raster',
    'shader',
    'receiver',
    'sampler',
    'repeat_sampler',
    'neutral_ripple',
    'hierarchy',
    'reflection',
    'frame',
  ]) {
    assert.ok(ssr.includes('rd.free_rid(' + id + ')\n\t\t\t' + id + ' = RID()'), id);
  }
  assert.match(
    ssr,
    /texture_get_rd_texture\(entry.ripple.get_rid\(\)\) if entry.ripple != null else depth\s+if not ripple.is_valid\(\):\s+ripple = _neutral_ripple\(\)\s+var bindings := _bindings\(receiver, \[surfaces\[entry\], depth, ripple, normals\]\)/,
  );
  assert.match(
    ssr,
    /if not ids\[i\].is_valid\(\):\s+return RID\(\)[\s\S]*?UniformSetCacheRD.get_cache/,
  );
  assert.match(
    ssr,
    /DATA_FORMAT_R16G16_SFLOAT[\s\S]*?pixels.encode_half\(0, 0.5\)\s+pixels.encode_half\(2, 0.5\)/,
  );
  assert.ok(ssr.includes('sampler = rd.sampler_create(RDSamplerState.new())'));
  assert.match(
    ssr,
    /state.mag_filter = RenderingDevice.SAMPLER_FILTER_LINEAR\s+state.min_filter = RenderingDevice.SAMPLER_FILTER_LINEAR\s+repeat_sampler = rd.sampler_create\(state\)/,
  );
  assert.match(
    ssr,
    /var has_ripple: bool = program == receiver and i == 2 and ids\[i\] != ids\[1\][\s\S]*?u.add_id\(repeat_sampler if has_ripple else sampler\)/,
  );
  assert.doesNotMatch(ssr, /params.encode_s32/);
}

export function checkSsrPacking(runtime: string, emitted: (key: string) => string) {
  const water = emitted('WATER_SHADER');
  const surface = runtime.split('class WaterSurface:')[1]!.split('\nclass ')[0]!;
  const uniforms = [...surface.matchAll(/_water_float\("(\w+)", (ASHFOX_WATER_\w+)\)/g)];
  assert.deepEqual(
    uniforms.map((m) => m[1]),
    ['flow_speed', 'wave_height', 'uChoppiness', 'toksvig_m', 'ggx_roughness'],
  );
  for (const [, name, key] of uniforms) {
    assert.match(water, new RegExp('uniform float ' + name + '[^;]*= ' + key + ';'));
    const fallback = Number(emitted(key!));
    assert.ok(fallback > 0);
    assert.equal(Number(water.split('#define ' + key + ' ')[1]!.split('\n')[0]), fallback);
  }
  assert.doesNotMatch(surface, /\.slice\(|\.append/);
  assert.equal(surface.match(/values.resize/g)?.length, 1);
}
