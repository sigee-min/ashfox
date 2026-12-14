import assert from 'node:assert/strict';

export function verifyPointDepth(runtime: string, body: (name: string) => string) {
  const shader = (name: string): string =>
    JSON.parse(runtime.match(new RegExp('^const ' + name + ' := (.*)$', 'm'))![1]!);

  const depth = shader('POINT_DEPTH');
  const scatter = shader('ASHFOX_WORLD_SCATTER_SHADER');
  assert.match(depth, /#ifdef ACTOR_SCISSOR[\s\S]*discard;[\s\S]*#endif\s+float distance_m/);
  const opaque = depth.replace(/#ifdef ACTOR_SCISSOR[\s\S]*?#endif/g, '');
  assert.doesNotMatch(opaque, /uniform|texture|discard|ALPHA/);
  assert.match(
    opaque,
    /float distance_m = length\(VERTEX\);\s+ALBEDO = vec3\(floor\(distance_m\) \/ 255\.0, fract\(distance_m\), 1\.0\);/,
  );

  verifyCoverage(depth, scatter);
  verifyBindings(runtime, body, depth);
  assert.match(body('unbind_actor'), /_release_actor_mesh\(mi\)/);
  const release = body('_release_actor_mesh');
  assert.ok(release.includes('_release_point_receiver(entry.get("material") as ShaderMaterial)'));
  assert.match(
    body('_release_point_receiver'),
    /_receivers.erase\(mat\)[\s\S]+"point_faces", null/,
  );
}

function verifyCoverage(depth: string, scatter: string) {
  // Execute the generated coverage expressions, including the strict discard boundary.
  // Each UV component uses the same affine transform. Probe a two-texel strip along U.
  assert.match(scatter, /actor_material \? UV \* actor_uv_scale \+ actor_uv_offset : UV/);
  assert.match(
    scatter,
    /\(has_albedo \? texture\(albedo_tex, uv\) : vec4\(1\.0\)\) \* albedo_col;/,
  );
  assert.match(scatter, /if \(!actor_material \|\| actor_vertex_color\) \{ c \*= COLOR; \}/);
  const fragment = depth.slice(depth.indexOf('void fragment()'));
  const coverage = fragment.match(/#ifdef ACTOR_SCISSOR\s+([\s\S]*?)#endif/)![1]!;
  const casts = new Function(
    'UV',
    'actor_uv_scale',
    'actor_uv_offset',
    'actor_alpha_cutoff',
    'albedo_tex',
    'albedo_col',
    'actor_vertex_color',
    'COLOR',
    'const has_albedo = albedo_tex !== null, texture = (tex, u) => tex[Math.floor(2 * u)];\n' +
      coverage.replace(/\b(vec2|float) /g, 'let ').replace('discard;', 'return false;') +
      '\nreturn true;',
  ) as (
    u: number,
    scale: number,
    offset: number,
    cutoff: number,
    tex: { a: number }[] | null,
    tint: { a: number },
    vertex: boolean,
    color: { a: number },
  ) => boolean;
  const strip = [{ a: 0 }, { a: 1 }];
  for (const [alpha, expected] of [
    [0.499, false],
    [0.5, true],
    [0.501, true],
  ] as const) {
    assert.equal(casts(0.15, 2, 0.25, 0.5, strip, { a: alpha }, false, { a: 0 }), expected);
    assert.equal(casts(0.05, 2, 0.25, 0.5, strip, { a: alpha }, false, { a: 1 }), false);
    assert.equal(casts(0, 1, 0, 0.25, null, { a: 0.5 }, true, { a: alpha }), expected);
  }
}

function verifyBindings(runtime: string, body: (name: string) => string, depth: string) {
  const bind = body('_bind_actor_coverage');
  for (const name of [
    'albedo_tex',
    'has_albedo',
    'albedo_col',
    'actor_vertex_color',
    'actor_uv_scale',
    'actor_uv_offset',
    'actor_alpha_cutoff',
  ]) {
    assert.ok(bind.includes('set_shader_parameter("' + name + '"'));
    assert.match(depth, new RegExp('uniform \\w+ ' + name + '\\b'));
  }
  assert.match(bind, /"actor_alpha_cutoff", bm.alpha_scissor_threshold/);
  assert.match(bind, /"albedo_tex", bm.albedo_texture/);
  assert.match(bind, /"actor_uv_scale", Vector2\(bm.uv1_scale.x,\s*bm.uv1_scale.y\)/);
  assert.match(bind, /"actor_uv_offset", Vector2\(bm.uv1_offset.x,\s*bm.uv1_offset.y\)/);
  assert.equal(runtime.split('set_shader_parameter("actor_alpha_cutoff"').length, 2);
  assert.match(body('_build_actor_shader_mat'), /_bind_actor_coverage\(sm, bm\)/);
  verifySelection(body);
}

function verifySelection(body: (name: string) => string) {
  const actor = body('_build_actor_shader_mat');
  assert.match(
    body('_is_scissor'),
    /return bm.transparency == BaseMaterial3D.TRANSPARENCY_ALPHA_SCISSOR/,
  );
  assert.match(actor, /ScissorMaterial.new\(\) if _is_scissor\(bm\) else ShaderMaterial.new\(\)/);
  assert.match(
    actor,
    /if sm is ScissorMaterial:\s+sm.depth = _build_scissor_depth\(bm\)\s+code = .*ALPHA_SCISSOR_THRESHOLD = actor_alpha_cutoff/,
  );
  assert.match(actor, /_actor_sampler\(code, bm\)/);
  assert.match(
    body('_actor_sampler'),
    /filters\[bm.texture_filter\][\s\S]+if not bm.texture_repeat:/,
  );
  assert.match(
    body('_surface_depth'),
    /if mat is ScissorMaterial:\s+return mat.depth\s+if mat is BaseMaterial3D and _is_scissor\(mat\):\s+return _build_scissor_depth\(mat\)\s+return _depth_material/,
  );
  assert.match(
    body('_bind_depth_surfaces'),
    /proxy.material_override = _surface_depth\(source.material_override\)\s+return\s+proxy.material_override = null\s+for surface in range\(source.mesh.get_surface_count\(\)\):/,
  );
  assert.match(
    body('_build_scissor_depth'),
    /_actor_sampler\("#define ACTOR_SCISSOR\\n" \+ POINT_DEPTH[\s\S]+_bind_actor_coverage\(depth, bm\)/,
  );
  assert.match(body('_ensure_depth_world'), /_depth_material.shader.code = POINT_DEPTH/);
  assert.match(body('_sync_batch'), /proxy.material_override = _depth_material/);
  assert.match(
    body('_sync_caster'),
    /proxy.mesh = source.mesh\s+_bind_depth_surfaces\(source, proxy\)/,
  );
  assert.doesNotMatch(body('_sync_caster'), /proxy.material_override = _depth_material/);
  assert.match(
    body('_bind_depth_surfaces'),
    /source.get_active_material\(surface\)[\s\S]+proxy.set_surface_override_material\(surface, _surface_depth\(mat\)\)/,
  );
  assert.match(body('_bind_actor_mesh_wetness'), /_release_caster\(mi.get_instance_id\(\)\)/);
}
