import { WORLD_WATER_TUNING, formatShaderFloat } from '../../settings';

const T = WORLD_WATER_TUNING;
const f = formatShaderFloat;
const UW_TINT_RGB = T.underwaterTint.map(f).join(', ');

/**
 * Godot 4 spatial shader (`ASHFOX_TERRAIN_POM_SHADER`) implementing distance-faded
 * Parallax Occlusion Mapping (`0-18m` smooth fade-out) for terrain materials carrying `heightPng`.
 */
const GD_WORLD_TERRAIN_POM_SHADER = `shader_type spatial;
uniform sampler2D albedo_tex : source_color, filter_nearest_mipmap;
uniform sampler2D normal_tex : hint_normal, filter_nearest_mipmap;
uniform sampler2D height_tex : hint_default_white, filter_linear_mipmap;
uniform float pom_scale : hint_range(0.0, 0.1) = ${f(T.pomHeightScale)};
uniform float pom_fade_start = ${f(T.pomFadeStartM)};
uniform float pom_fade_end = ${f(T.pomFadeEndM)};

varying vec3 v_world_pos;

void vertex() {
\tv_world_pos = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
}

vec2 ashfox_pom_uv(vec2 base_uv, vec3 view_dir, vec3 t_vec, vec3 b_vec, vec3 n_vec, float dist) {
\tfloat fade = 1.0 - smoothstep(pom_fade_start, pom_fade_end, dist);
\tif (fade <= 0.002) {
\t\treturn base_uv;
\t}
\tvec3 t_view = vec3(dot(view_dir, t_vec), dot(view_dir, b_vec), max(abs(dot(view_dir, n_vec)), 0.25));
\tfloat layers = 8.0;
\tfloat layer_depth = 1.0 / layers;
\tfloat cur_layer = 0.0;
\tvec2 delta_uv = ((t_view.xy / t_view.z) * (pom_scale * fade)) / layers;
\tvec2 cur_uv = base_uv;
\tfloat cur_h = 1.0 - texture(height_tex, cur_uv).r;
\tfor (int i = 0; i < 8; i++) {
\t\tif (cur_layer >= cur_h) {
\t\t\tbreak;
\t\t}
\t\tcur_uv -= delta_uv;
\t\tcur_layer += layer_depth;
\t\tcur_h = 1.0 - texture(height_tex, cur_uv).r;
\t}
\tvec2 prev_uv = cur_uv + delta_uv;
\tfloat after_h = cur_h - cur_layer;
\tfloat before_h = (1.0 - texture(height_tex, prev_uv).r) - (cur_layer - layer_depth);
\tfloat denom = before_h - after_h;
\tfloat w = clamp(-after_h / max(denom, 0.0001), 0.0, 1.0);
\treturn base_uv + clamp(mix(cur_uv, prev_uv, w) - base_uv, vec2(-0.02), vec2(0.02));
}

void fragment() {
\tfloat dist = length(CAMERA_POSITION_WORLD - v_world_pos);
\tvec3 v_dir = normalize(VIEW);
\tvec2 pom_uv = ashfox_pom_uv(UV, v_dir, normalize(TANGENT), normalize(BINORMAL), normalize(NORMAL), dist);
\tALBEDO = texture(albedo_tex, pom_uv).rgb;
\tNORMAL_MAP = texture(normal_tex, pom_uv).rgb;
}
`;

export const GD_WORLD_WATER_PLANAR_FIELDS: readonly string[] = [
  '\tvar _refl_viewport: SubViewport = null',
  '\tvar _refl_cam: Camera3D = null',
  '\tvar _water_plane_y: float = 0.0',
  '\tvar _refl_downsample: int = 2',
  '\tvar _water_cull_mask: int = 2',
  '\tvar _uw_fog_saved: bool = false',
  '\tvar _saved_fog_enabled: bool = false',
  '\tvar _saved_fog_color: Color = Color.WHITE',
  '\tvar _saved_fog_density: float = 0.0012',
  `\tconst ASHFOX_TERRAIN_POM_SHADER := ${JSON.stringify(GD_WORLD_TERRAIN_POM_SHADER)}`,
];

export const GD_WORLD_WATER_PLANAR_METHODS: readonly string[] = [
  '\tfunc _push_water_param(param: String, val: Variant) -> void:',
  '\t\tif _water_material is ShaderMaterial:',
  '\t\t\t(_water_material as ShaderMaterial).set_shader_parameter(param, val)',
  '\t\tif root == null:',
  '\t\t\treturn',
  '\t\tvar stack: Array = [root]',
  '\t\twhile not stack.is_empty():',
  '\t\t\tvar cur: Node = stack.pop_back()',
  '\t\t\tif cur is MeshInstance3D and _is_water_mesh(cur):',
  '\t\t\t\tvar m := (cur as MeshInstance3D).get_active_material(0)',
  '\t\t\t\tif m is ShaderMaterial:',
  '\t\t\t\t\t(m as ShaderMaterial).set_shader_parameter(param, val)',
  '\t\t\tfor child in cur.get_children():',
  '\t\t\t\tstack.append(child)',
  '',
  '\tfunc _bind_water_layers(scope: Node) -> void:',
  '\t\tif scope == null:',
  '\t\t\treturn',
  '\t\tvar stack: Array = [scope]',
  '\t\twhile not stack.is_empty():',
  '\t\t\tvar cur: Node = stack.pop_back()',
  '\t\t\tif cur is MeshInstance3D and _is_water_mesh(cur):',
  '\t\t\t\t(cur as VisualInstance3D).layers = _water_cull_mask',
  '\t\t\tfor child in cur.get_children():',
  '\t\t\t\tstack.append(child)',
  '',
  '\tfunc configure_planar_reflection(main_cam: Camera3D, water_y: float = 0.0, downsample: int = 2, water_cull_mask: int = 2) -> void:',
  '\t\t_water_plane_y = water_y',
  '\t\t_refl_downsample = clampi(downsample, 1, 4)',
  '\t\t_water_cull_mask = water_cull_mask if water_cull_mask != 0 else 2',
  '\t\t_bind_water_layers(root)',
  '\t\tif _refl_viewport == null and root != null:',
  '\t\t\t_refl_viewport = SubViewport.new()',
  '\t\t\t_refl_viewport.render_target_update_mode = SubViewport.UPDATE_ALWAYS',
  '\t\t\t_refl_cam = Camera3D.new()',
  '\t\t\t_refl_cam.cull_mask = 0x7FFFFFFF & ~_water_cull_mask',
  '\t\t\t_refl_viewport.add_child(_refl_cam)',
  '\t\t\troot.add_child(_refl_viewport)',
  '\t\tif _refl_cam != null and main_cam != null:',
  '\t\t\t_refl_cam.fov = main_cam.fov',
  '\t\t\t_refl_cam.near = main_cam.near',
  '\t\t\t_refl_cam.far = main_cam.far',
  '\t\t\t_refl_cam.cull_mask = main_cam.cull_mask & ~_water_cull_mask',
  '',
  '\tfunc update_underwater_optics(main_cam: Camera3D, water_y: float = NAN) -> float:',
  '\t\tif not is_nan(water_y):',
  '\t\t\t_water_plane_y = water_y',
  '\t\tif main_cam == null:',
  '\t\t\treturn 0.0',
  '\t\tvar t: float = clampf((_water_plane_y + 0.08 - main_cam.global_position.y) / 0.20, 0.0, 1.0)',
  '\t\tvar uw: float = t * t * (3.0 - 2.0 * t)',
  '\t\t_push_water_param("water_plane_y", _water_plane_y)',
  '\t\t_push_water_param("underwater_factor", uw)',
  '\t\tif _world_env != null and _world_env.environment != null:',
  '\t\t\tvar env := _world_env.environment',
  '\t\t\tif uw > 0.01:',
  '\t\t\t\tif not _uw_fog_saved:',
  '\t\t\t\t\t_saved_fog_enabled = env.fog_enabled',
  '\t\t\t\t\t_saved_fog_color = env.fog_light_color',
  '\t\t\t\t\t_saved_fog_density = env.fog_density',
  '\t\t\t\t\t_uw_fog_saved = true',
  `\t\t\t\tenv.fog_enabled = true`,
  `\t\t\t\tenv.fog_light_color = _saved_fog_color.lerp(Color(${UW_TINT_RGB}), uw)`,
  '\t\t\t\tenv.fog_density = lerpf(_saved_fog_density, 0.055, uw)',
  '\t\t\telif _uw_fog_saved:',
  '\t\t\t\tenv.fog_enabled = _saved_fog_enabled',
  '\t\t\t\tenv.fog_light_color = _saved_fog_color',
  '\t\t\t\tenv.fog_density = _saved_fog_density',
  '\t\t\t\t_uw_fog_saved = false',
  '\t\treturn uw',
  '',
  '\tfunc update_planar_reflection(main_cam: Camera3D) -> void:',
  '\t\tif _disposed or main_cam == null:',
  '\t\t\t_push_water_param("has_planar_refl", 0.0)',
  '\t\t\treturn',
  '\t\tvar uw: float = update_underwater_optics(main_cam)',
  '\t\tif uw > 0.5 or main_cam.global_position.y < _water_plane_y + 0.02:',
  '\t\t\tif _refl_viewport != null:',
  '\t\t\t\t_refl_viewport.render_target_update_mode = SubViewport.UPDATE_DISABLED',
  '\t\t\t_push_water_param("has_planar_refl", 0.0)',
  '\t\t\treturn',
  '\t\tif _refl_viewport == null:',
  '\t\t\tconfigure_planar_reflection(main_cam, _water_plane_y, _refl_downsample)',
  '\t\tif _refl_viewport == null or _refl_cam == null:',
  '\t\t\treturn',
  '\t\tvar vp := main_cam.get_viewport()',
  '\t\tif vp != null:',
  '\t\t\tvar sz := Vector2i(maxi(2, int(vp.get_visible_rect().size.x) / _refl_downsample), maxi(2, int(vp.get_visible_rect().size.y) / _refl_downsample))',
  '\t\t\tif _refl_viewport.size != sz:',
  '\t\t\t\t_refl_viewport.size = sz',
  '\t\t_refl_viewport.render_target_update_mode = SubViewport.UPDATE_ALWAYS',
  '\t\t_refl_cam.fov = main_cam.fov',
  '\t\t_refl_cam.near = main_cam.near',
  '\t\t_refl_cam.far = main_cam.far',
  '\t\t_refl_cam.cull_mask = main_cam.cull_mask & ~_water_cull_mask',
  '\t\tvar mp := main_cam.global_position',
  '\t\tvar mf := -main_cam.global_transform.basis.z',
  '\t\tvar mu := main_cam.global_transform.basis.y',
  '\t\tvar r_pos := Vector3(mp.x, 2.0 * _water_plane_y - mp.y, mp.z)',
  '\t\tvar r_tgt := Vector3(mp.x + mf.x, 2.0 * _water_plane_y - (mp.y + mf.y), mp.z + mf.z)',
  '\t\tvar r_up := Vector3(mu.x, -mu.y, mu.z).normalized()',
  '\t\t_refl_cam.look_at_from_position(r_pos, r_tgt, r_up)',
  '\t\tvar refl_vp: Projection = _refl_cam.get_camera_projection() * Projection(_refl_cam.global_transform.affine_inverse())',
  '\t\t_push_water_param("reflection_tex", _refl_viewport.get_texture())',
  '\t\t_push_water_param("refl_vp", refl_vp)',
  '\t\t_push_water_param("has_planar_refl", 1.0)',
  '',
  `\tstatic func bind_terrain_pom(scope: Node, height_tex: Texture2D, pom_scale: float = ${f(T.pomHeightScale)}, fade_end: float = ${f(T.pomFadeEndM)}) -> void:`,
  '\t\tif scope == null or height_tex == null:',
  '\t\t\treturn',
  '\t\tvar stack: Array = [scope]',
  '\t\twhile not stack.is_empty():',
  '\t\t\tvar cur: Node = stack.pop_back()',
  '\t\t\tif cur is MeshInstance3D and not _is_water_mesh(cur):',
  '\t\t\t\tvar mat := (cur as MeshInstance3D).get_active_material(0)',
  '\t\t\t\tif mat is BaseMaterial3D:',
  '\t\t\t\t\tvar bm := mat as BaseMaterial3D',
  '\t\t\t\t\tbm.heightmap_enabled = true',
  '\t\t\t\t\tbm.heightmap_deep_parallax = true',
  '\t\t\t\t\tbm.heightmap_texture = height_tex',
  '\t\t\t\t\tbm.heightmap_scale = pom_scale',
  '\t\t\t\telif mat is ShaderMaterial:',
  '\t\t\t\t\tvar sm := mat as ShaderMaterial',
  '\t\t\t\t\tsm.set_shader_parameter("height_tex", height_tex)',
  '\t\t\t\t\tsm.set_shader_parameter("pom_scale", pom_scale)',
  '\t\t\t\t\tsm.set_shader_parameter("pom_fade_end", fade_end)',
  '\t\t\tfor child in cur.get_children():',
  '\t\t\t\tstack.append(child)',
  '',
  '\tfunc _dispose_planar_water() -> void:',
  '\t\tif _uw_fog_saved and _world_env != null and _world_env.environment != null:',
  '\t\t\t_world_env.environment.fog_enabled = _saved_fog_enabled',
  '\t\t\t_world_env.environment.fog_light_color = _saved_fog_color',
  '\t\t\t_world_env.environment.fog_density = _saved_fog_density',
  '\t\t\t_uw_fog_saved = false',
  '\t\tif _refl_viewport != null and is_instance_valid(_refl_viewport):',
  '\t\t\t_refl_viewport.queue_free()',
  '\t\t_refl_viewport = null',
  '\t\t_refl_cam = null',
];
