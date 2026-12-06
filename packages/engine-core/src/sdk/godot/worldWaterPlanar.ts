import { ASHFOX_REFL_DETAIL_LAYER, WORLD_WATER_TUNING, formatShaderFloat } from '../../settings';

const T = WORLD_WATER_TUNING;
const f = formatShaderFloat;
const UW_TINT_RGB = T.underwaterTint.map(f).join(', ');

/**
 * Godot 4 spatial shader (`ASHFOX_TERRAIN_POM_SHADER`) implementing distance-faded
 * Parallax Occlusion Mapping (`0-18m` smooth fade-out) for terrain materials carrying `heightPng`.
 */
const GD_WORLD_TERRAIN_ARRAY_SHADER = `shader_type spatial;
uniform sampler2DArray base_arr : source_color, filter_linear_mipmap_anisotropic, repeat_enable;
uniform sampler2DArray ormh_arr : hint_default_white, filter_linear_mipmap_anisotropic, repeat_enable;
uniform sampler2DArray norm_arr : hint_normal, filter_linear_mipmap_anisotropic, repeat_enable;
uniform sampler2D ao_lut : hint_default_white, filter_linear, repeat_disable;
uniform float orient_mask[64];
uniform float pom_enable = 1.0;
uniform float pom_scale : hint_range(0.0, 0.1) = ${f(T.pomHeightScale)};
uniform float pom_fade_start = ${f(T.pomFadeStartM)};
uniform float pom_fade_end = ${f(T.pomFadeEndM)};
uniform float pom_mid_max = ${f(T.pomMidTierMaxM)};
uniform vec2 macro_scales = vec2(24.0, 96.0);

varying vec3 v_world_pos;
varying vec3 v_world_norm;

float ashfox_cell_hash(vec2 c) {
\treturn fract(sin(dot(c, vec2(127.1, 311.7))) * 43758.5453123);
}

float ashfox_smooth_noise(vec2 p) {
\tvec2 i = floor(p);
\tvec2 fr = fract(p);
\tvec2 u = fr * fr * (3.0 - 2.0 * fr);
\treturn mix(mix(ashfox_cell_hash(i), ashfox_cell_hash(i + vec2(1.0, 0.0)), u.x), mix(ashfox_cell_hash(i + vec2(0.0, 1.0)), ashfox_cell_hash(i + vec2(1.0, 1.0)), u.x), u.y);
}

mat2 ashfox_cell_dihedral(vec2 cell) {
\tint idx = int(floor(ashfox_cell_hash(cell) * 8.0)) & 7;
\tint rot = idx & 3;
\tmat2 r = mat2(vec2(1.0, 0.0), vec2(0.0, 1.0));
\tif (rot == 1) { r = mat2(vec2(0.0, 1.0), vec2(-1.0, 0.0)); }
\telse if (rot == 2) { r = mat2(vec2(-1.0, 0.0), vec2(0.0, -1.0)); }
\telse if (rot == 3) { r = mat2(vec2(0.0, -1.0), vec2(1.0, 0.0)); }
\treturn (idx & 4) != 0 ? r * mat2(vec2(-1.0, 0.0), vec2(0.0, 1.0)) : r;
}

vec2 ashfox_orient_uv(vec2 uv, vec2 cell, mat2 rot_mat, bool do_orient) {
\tvec2 local_uv = uv - cell;
\treturn do_orient ? (rot_mat * (local_uv - 0.5) + 0.5) : local_uv;
}

void vertex() {
\tv_world_pos = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
\tv_world_norm = normalize((MODEL_MATRIX * vec4(NORMAL, 0.0)).xyz);
}

vec2 ashfox_pom_arr_uv(vec2 base_uv, vec2 ddx_uv, vec2 ddy_uv, vec3 view_dir, vec3 t_vec, vec3 b_vec, vec3 n_vec, float dist, float layer, vec2 cell, mat2 rot_mat, bool do_orient) {
\tfloat fade = 1.0 - smoothstep(pom_fade_start, pom_fade_end, dist);
\tif (pom_enable < 0.5 || fade <= 0.002) {
\t\treturn base_uv;
\t}
\tvec3 t_view = vec3(dot(view_dir, t_vec), dot(view_dir, b_vec), max(abs(dot(view_dir, n_vec)), 0.25));
\tfloat layers = mix(4.0, 8.0, 1.0 - clamp(abs(dot(view_dir, n_vec)), 0.0, 1.0));
\tfloat layer_depth = 1.0 / layers;
\tfloat cur_layer = 0.0;
\tvec2 delta_uv = ((t_view.xy / t_view.z) * (pom_scale * fade)) / layers;
\tvec2 r_ddx = do_orient ? rot_mat * ddx_uv : ddx_uv;
\tvec2 r_ddy = do_orient ? rot_mat * ddy_uv : ddy_uv;
\tvec2 cur_uv = base_uv;
\tfloat cur_h = 1.0 - textureGrad(ormh_arr, vec3(ashfox_orient_uv(cur_uv, cell, rot_mat, do_orient), layer), r_ddx, r_ddy).a;
\tfor (int i = 0; i < 8; i++) {
\t\tif (float(i) >= layers || cur_layer >= cur_h) {
\t\t\tbreak;
\t\t}
\t\tcur_uv -= delta_uv;
\t\tcur_layer += layer_depth;
\t\tcur_h = 1.0 - textureGrad(ormh_arr, vec3(ashfox_orient_uv(cur_uv, cell, rot_mat, do_orient), layer), r_ddx, r_ddy).a;
\t}
\tvec2 prev_uv = cur_uv + delta_uv;
\tfloat after_h = cur_h - cur_layer;
\tfloat before_h = (1.0 - textureGrad(ormh_arr, vec3(ashfox_orient_uv(prev_uv, cell, rot_mat, do_orient), layer), r_ddx, r_ddy).a) - (cur_layer - layer_depth);
\tfloat denom = before_h - after_h;
\tfloat w = clamp(-after_h / max(denom, 0.0001), 0.0, 1.0);
\treturn base_uv + clamp(mix(cur_uv, prev_uv, w) - base_uv, vec2(-0.02), vec2(0.02));
}

void fragment() {
\tfloat layer = clamp(floor(UV2.y * 255.0 + 0.5), 0.0, 63.0);
\tfloat dist = length(CAMERA_POSITION_WORLD - v_world_pos);
\tbool far_tier = dist > pom_mid_max;
\tbool do_orient = !far_tier && (orient_mask[int(layer)] > 0.5) && (abs(v_world_norm.y) > 0.6);
\tvec2 cell = floor(UV + 1e-4);
\tmat2 rot_mat = do_orient ? ashfox_cell_dihedral(cell) : mat2(vec2(1.0, 0.0), vec2(0.0, 1.0));
\tvec2 ddx_uv = dFdx(UV);
\tvec2 ddy_uv = dFdy(UV);
\tvec2 pom_uv = (pom_enable > 0.5 && dist <= pom_fade_end) ? ashfox_pom_arr_uv(UV, ddx_uv, ddy_uv, normalize(VIEW), normalize(TANGENT), normalize(BINORMAL), normalize(NORMAL), dist, layer, cell, rot_mat, do_orient) : UV;
\tvec2 sample_uv = ashfox_orient_uv(pom_uv, cell, rot_mat, do_orient);
\tvec2 gx = do_orient ? rot_mat * ddx_uv : ddx_uv;
\tvec2 gy = do_orient ? rot_mat * ddy_uv : ddy_uv;
\tvec4 ormh = textureGrad(ormh_arr, vec3(sample_uv, layer), gx, gy);
\tfloat m24 = ashfox_smooth_noise(v_world_pos.xz / max(macro_scales.x, 1.0) + v_world_pos.y * 0.015) * 2.0 - 1.0;
\tfloat m96 = ashfox_smooth_noise(v_world_pos.xz / max(macro_scales.y, 1.0) + vec2(17.3, 9.1)) * 2.0 - 1.0;
\tfloat macro = clamp(0.65 * m24 + 0.35 * m96, -1.0, 1.0);
\tvec3 macro_tint = mix(vec3(0.97, 0.99, 1.02), vec3(1.03, 1.00, 0.96), macro * 0.5 + 0.5);
\tALBEDO = textureGrad(base_arr, vec3(sample_uv, layer), gx, gy).rgb * (1.0 + 0.07 * macro) * macro_tint;
\tif (!far_tier) {
\t\tvec3 map_n = textureGrad(norm_arr, vec3(sample_uv, layer), gx, gy).rgb * 2.0 - 1.0;
\t\tif (do_orient) { map_n.xy = transpose(rot_mat) * map_n.xy; }
\t\tNORMAL_MAP = map_n * 0.5 + 0.5;
\t}
\tROUGHNESS = clamp(ormh.g * (1.0 - 0.06 * macro), 0.08, 0.98);
\tMETALLIC = ormh.b;
\tAO = texture(ao_lut, vec2(UV2.x, 0.5)).r * mix(1.0, ormh.r, 0.55);
}
`;

export const GD_WORLD_WATER_PLANAR_FIELDS: readonly string[] = [
  '\tvar _refl_viewport: SubViewport = null',
  '\tvar _refl_cam: Camera3D = null',
  '\tvar _water_plane_y: float = 0.0',
  '\tvar _refl_downsample: int = 2',
  '\tvar _water_cull_mask: int = 2',
  `\tconst ASHFOX_REFL_DETAIL_MASK: int = 1 << ${ASHFOX_REFL_DETAIL_LAYER}`,
  `\tconst ASHFOX_REFL_MAX_FAR_M: float = ${f(T.reflMaxFarM)}`,
  `\tconst ASHFOX_REFL_MAX_RES_PX: int = ${T.reflMaxResolutionPx}`,
  `\tconst ASHFOX_REFL_MICRO_PROP_RADIUS_M: float = ${f(T.reflMicroPropRadiusM)}`,
  '\tvar _uw_fog_saved: bool = false',
  '\tvar _saved_fog_enabled: bool = false',
  '\tvar _saved_fog_color: Color = Color.WHITE',
  '\tvar _saved_fog_density: float = 0.0012',
  `\tconst ASHFOX_TERRAIN_ARRAY_SHADER := ${JSON.stringify(GD_WORLD_TERRAIN_ARRAY_SHADER)}`,
  '\tconst ASHFOX_TERRAIN_POM_SHADER := ASHFOX_TERRAIN_ARRAY_SHADER',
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
  '\t\t\t_refl_cam.cull_mask = 0x7FFFFFFF & ~_water_cull_mask & ~ASHFOX_REFL_DETAIL_MASK',
  '\t\t\t_refl_viewport.add_child(_refl_cam)',
  '\t\t\troot.add_child(_refl_viewport)',
  '\t\tif _refl_cam != null and main_cam != null:',
  '\t\t\tmain_cam.cull_mask |= ASHFOX_REFL_DETAIL_MASK',
  '\t\t\t_refl_cam.fov = main_cam.fov',
  '\t\t\t_refl_cam.near = main_cam.near',
  '\t\t\t_refl_cam.far = minf(main_cam.far, ASHFOX_REFL_MAX_FAR_M)',
  '\t\t\t_refl_cam.cull_mask = main_cam.cull_mask & ~_water_cull_mask & ~ASHFOX_REFL_DETAIL_MASK',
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
  '\tfunc _has_visible_water_in_frustum(main_cam: Camera3D) -> bool:',
  '\t\tif root == null:',
  '\t\t\treturn false',
  '\t\tvar planes: Array[Plane] = main_cam.get_frustum()',
  '\t\tvar stack: Array = [root]',
  '\t\twhile not stack.is_empty():',
  '\t\t\tvar cur: Node = stack.pop_back()',
  '\t\t\tif cur is MeshInstance3D and _is_water_mesh(cur):',
  '\t\t\t\tvar mi := cur as MeshInstance3D',
  '\t\t\t\tif mi.is_visible_in_tree():',
  '\t\t\t\t\tvar aabb: AABB = mi.global_transform * mi.get_aabb()',
  '\t\t\t\t\tvar inside := true',
  '\t\t\t\t\tfor p in planes:',
  '\t\t\t\t\t\tif p.is_point_over(aabb.get_support(-p.normal)):',
  '\t\t\t\t\t\t\tinside = false',
  '\t\t\t\t\t\t\tbreak',
  '\t\t\t\t\tif inside:',
  '\t\t\t\t\t\treturn true',
  '\t\t\tfor child in cur.get_children():',
  '\t\t\t\tstack.append(child)',
  '\t\treturn false',
  '',
  '\tfunc update_planar_reflection(main_cam: Camera3D) -> void:',
  '\t\tif _disposed or main_cam == null:',
  '\t\t\t_push_water_param("has_planar_refl", 0.0)',
  '\t\t\treturn',
  '\t\tmain_cam.cull_mask |= ASHFOX_REFL_DETAIL_MASK',
  '\t\tvar uw: float = update_underwater_optics(main_cam)',
  '\t\tif uw > 0.5 or main_cam.global_position.y < _water_plane_y + 0.02 or not _has_visible_water_in_frustum(main_cam):',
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
  '\t\t\tvar vrect := vp.get_visible_rect().size',
  '\t\t\tvar scale_f := minf(1.0 / float(_refl_downsample), float(ASHFOX_REFL_MAX_RES_PX) / maxf(1.0, maxf(vrect.x, vrect.y)))',
  '\t\t\tvar sz := Vector2i(maxi(2, int(vrect.x * scale_f)), maxi(2, int(vrect.y * scale_f)))',
  '\t\t\tif _refl_viewport.size != sz:',
  '\t\t\t\t_refl_viewport.size = sz',
  '\t\t_refl_viewport.render_target_update_mode = SubViewport.UPDATE_ALWAYS',
  '\t\t_refl_cam.fov = main_cam.fov',
  '\t\t_refl_cam.near = main_cam.near',
  '\t\t_refl_cam.far = minf(main_cam.far, ASHFOX_REFL_MAX_FAR_M)',
  '\t\t_refl_cam.cull_mask = main_cam.cull_mask & ~_water_cull_mask & ~ASHFOX_REFL_DETAIL_MASK',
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
  '\tstatic func build_terrain_texture_array(atlas_tex: Texture2D, cols: int, rows: int, tile_px: int, layer_count: int) -> Texture2DArray:',
  '\t\tif atlas_tex == null or cols <= 0 or tile_px <= 0 or layer_count <= 0:',
  '\t\t\treturn null',
  '\t\tvar src := atlas_tex.get_image()',
  '\t\tif src == null:',
  '\t\t\treturn null',
  '\t\tsrc.decompress()',
  '\t\tvar slices: Array[Image] = []',
  '\t\tfor l in range(layer_count):',
  '\t\t\tvar x0 := (l % cols) * tile_px',
  '\t\t\tvar y0 := int(l / cols) * tile_px',
  '\t\t\tvar tile := Image.create(tile_px, tile_px, true, src.get_format())',
  '\t\t\tif x0 + tile_px <= src.get_width() and y0 + tile_px <= src.get_height():',
  '\t\t\t\ttile.blit_rect(src, Rect2i(x0, y0, tile_px, tile_px), Vector2i.ZERO)',
  '\t\t\ttile.generate_mipmaps()',
  '\t\t\tslices.append(tile)',
  '\t\tvar arr := Texture2DArray.new()',
  '\t\tarr.create_from_images(slices)',
  '\t\treturn arr',
  '',
  `\tstatic func bind_terrain_array(scope: Node, base_arr: Texture2DArray, ormh_arr: Texture2DArray, norm_arr: Texture2DArray, orient_mask: Array = [], pom_scale: float = ${f(T.pomHeightScale)}, fade_end: float = ${f(T.pomFadeEndM)}) -> void:`,
  '\t\tif scope == null or base_arr == null:',
  '\t\t\treturn',
  '\t\tvar stack: Array = [scope]',
  '\t\twhile not stack.is_empty():',
  '\t\t\tvar cur: Node = stack.pop_back()',
  '\t\t\tif cur is MeshInstance3D and not _is_water_mesh(cur):',
  '\t\t\t\tvar mat := (cur as MeshInstance3D).get_active_material(0)',
  '\t\t\t\tif mat is ShaderMaterial:',
  '\t\t\t\t\tvar sm := mat as ShaderMaterial',
  '\t\t\t\t\tsm.set_shader_parameter("base_arr", base_arr)',
  '\t\t\t\t\tif ormh_arr != null:',
  '\t\t\t\t\t\tsm.set_shader_parameter("ormh_arr", ormh_arr)',
  '\t\t\t\t\tif norm_arr != null:',
  '\t\t\t\t\t\tsm.set_shader_parameter("norm_arr", norm_arr)',
  '\t\t\t\t\tif not orient_mask.is_empty():',
  '\t\t\t\t\t\tsm.set_shader_parameter("orient_mask", orient_mask)',
  '\t\t\t\t\tsm.set_shader_parameter("pom_scale", pom_scale)',
  '\t\t\t\t\tsm.set_shader_parameter("pom_fade_end", fade_end)',
  '\t\t\tfor child in cur.get_children():',
  '\t\t\t\tstack.append(child)',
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
