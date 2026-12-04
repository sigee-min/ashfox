/**
 * GDScript VFX blend pass: maps each `.vfx.json` element/burst blend mode onto the imported
 * glTF materials (named by the shared material prefixes) from the one engine-core blend table.
 */
import {
  VFX_BURST_MATERIAL_PREFIX,
  VFX_ELEMENT_MATERIAL_PREFIX,
  VFX_RUNTIME_BLEND,
} from '../../vfx/blendRuntime';

const blendEntries = Object.entries(VFX_RUNTIME_BLEND)
  .map(([mode, blend]) => `"${mode}": BaseMaterial3D.${blend.godot}`)
  .join(', ');

export const GD_VFX_BLEND_FIELDS: readonly string[] = [
  `const VFX_BLEND_MODES := { ${blendEntries} }`,
  'var _manifest_dir: String = ""',
  'var _vfx_blend_applied: Dictionary = {}',
];

export const GD_VFX_BLEND_LINES: readonly string[] = [
  '# Material name -> blend mode for one VFX, read from its manifest `.vfx.json`.',
  'func _vfx_material_blends(vfx_id: String) -> Dictionary:',
  '\tvar rel: String = str(_assets_by_id.get(vfx_id, {}).get("vfxSpec", ""))',
  '\tvar table := {}',
  '\tif rel.is_empty() or _manifest_dir.is_empty():',
  '\t\tpush_warning("Ashfox: no .vfx.json for %s (load_manifest first); VFX blend modes not applied" % vfx_id)',
  '\t\treturn table',
  '\tvar spec := load_json_doc(_manifest_dir.path_join(rel))',
  '\tfor el in spec.get("elements", []):',
  `\t\ttable["${VFX_ELEMENT_MATERIAL_PREFIX}" + str(el.get("id", ""))] = str(el.get("blendMode", ""))`,
  '\tfor burst in spec.get("bursts", []):',
  `\t\ttable["${VFX_BURST_MATERIAL_PREFIX}" + str(burst.get("id", ""))] = str(burst.get("blendMode", ""))`,
  '\treturn table',
  '',
  '# Straight-alpha texels: alpha is applied once by the blend mode, never premultiplied again.',
  'func apply_vfx_materials(vfx_id: String, root: Node) -> void:',
  '\tvar table := _vfx_material_blends(vfx_id)',
  '\tvar meshes: Array = root.find_children("*", "MeshInstance3D", true, false)',
  '\tif root is MeshInstance3D:',
  '\t\tmeshes.append(root)',
  '\tfor node in meshes:',
  '\t\tvar mi := node as MeshInstance3D',
  '\t\tif mi.mesh == null:',
  '\t\t\tcontinue',
  '\t\tfor s in range(mi.mesh.get_surface_count()):',
  '\t\t\tvar mat := mi.get_active_material(s) as BaseMaterial3D',
  '\t\t\tif mat == null or not table.has(mat.resource_name):',
  '\t\t\t\tcontinue',
  '\t\t\tvar mode: String = table[mat.resource_name]',
  '\t\t\tif not VFX_BLEND_MODES.has(mode):',
  '\t\t\t\tpush_error("Ashfox: unknown VFX blend mode \\"%s\\" on %s" % [mode, mat.resource_name])',
  '\t\t\t\tcontinue',
  '\t\t\tmat.blend_mode = VFX_BLEND_MODES[mode]',
  '\t\t\tmat.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA',
  '\t\t\tmat.depth_draw_mode = BaseMaterial3D.DEPTH_DRAW_DISABLED',
  '\t\t\tmat.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED',
  '',
  '# Instantiate one pooled VFX; materials are shared per scene, so the blend pass runs once.',
  'func _instantiate_vfx(vfx_id: String, scene_res: PackedScene) -> Node3D:',
  '\tvar node := scene_res.instantiate() as Node3D',
  '\tif node != null and not _vfx_blend_applied.has(vfx_id):',
  '\t\tapply_vfx_materials(vfx_id, node)',
  '\t\t_vfx_blend_applied[vfx_id] = true',
  '\treturn node',
];
