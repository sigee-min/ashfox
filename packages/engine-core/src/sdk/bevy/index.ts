import regionalVectors from '../../../../library/sdk/spec/regionalVectors.json';
import { compareText } from '@ashfox/internal-contracts';
import { WORLD_LIGHT_BINDINGS } from '../../../../library/sdk/spec/lightBake';
import { INSPECTION_PLANET } from '../../../../library/sdk/spec/atmo';
import { STOCK_ART_TARGETS } from '../../../../library/sdk/spec/artDirection';
import { POST_BLOOM, STOCK_QUALITY } from '../../../../library/sdk/spec/quality';
import type { HookAstValue, HookSchemaDecl, HookSchemaField } from '../../hooks/contract';
import { resolveSdkMajor, type GeneratedSdkFile, type SdkGenerationOptions } from '../contract';
import {
  escapeDouble,
  prepareHookSchemas,
  safeRustField,
  sortedTargets,
  toEnumMemberPascal,
  toPascalCase,
  type PreparedHookSchema,
} from '../hookSchemaBase';
import { readEmbeddedSource } from '../library';

/** Explicit allowlist of Bevy `=0.20.1` workspace files shipped in SDK and game bundles. */
export const BEVY_WORKSPACE_FILES: readonly string[] = Object.freeze([
  '../spatial/Cargo.lock',
  '../spatial/Cargo.toml',
  '../spatial/README.md',
  '../spatial/examples/regional.rs',
  '../spatial/src/arrays.rs',
  '../spatial/src/directory.rs',
  '../spatial/src/game.rs',
  '../spatial/src/glb.rs',
  '../spatial/src/index.rs',
  '../spatial/src/index/archetype.rs',
  '../spatial/src/index/decode.rs',
  '../spatial/src/index/interior.rs',
  '../spatial/src/index/records.rs',
  '../spatial/src/index/validate.rs',
  '../spatial/src/lib.rs',
  '../spatial/src/movement.rs',
  '../spatial/src/open.rs',
  '../spatial/src/sha256.rs',
  '../spatial/src/spatial.rs',
  '../spatial/src/spatial/read.rs',
  '../spatial/src/spatial/world.rs',
  '../spatial/src/voxels.rs',
  '../spatial/src/voxels/cells.rs',
  '../spatial/src/voxels/resident.rs',
  '../spatial/src/voxels/trim.rs',
  '../voxel-core/Cargo.toml',
  '../voxel-core/pose/Cargo.toml',
  '../voxel-core/pose/src/lib.rs',
  '../voxel-core/pose/src/reader.rs',
  '../voxel-core/pose/src/hits.rs',
  '../voxel-core/pose/src/controls.rs',

  '../voxel-core/README.md',
  '../voxel-core/examples/vectors.rs',
  '../voxel-core/examples/web/contact.rs',
  '../voxel-core/examples/web/main.rs',
  '../voxel-core/examples/web/pose.rs',
  '../voxel-core/examples/web/query.rs',
  '../voxel-core/examples/web/records.rs',
  '../voxel-core/src/aperture.rs',
  '../voxel-core/src/batch.rs',
  '../voxel-core/src/compact.rs',
  '../voxel-core/src/contact.rs',
  '../voxel-core/src/delta.rs',
  '../voxel-core/src/ground.rs',
  '../voxel-core/src/lattice.rs',
  '../voxel-core/src/lib.rs',
  '../voxel-core/src/light.rs',
  '../voxel-core/src/mesh.rs',
  '../voxel-core/src/navigation.rs',
  '../voxel-core/src/residency.rs',
  '../voxel-core/src/projection.rs',
  '../voxel-core/src/query.rs',
  '../voxel-core/src/shade.rs',
  '../voxel-core/src/sky.rs',
  '../voxel-core/src/snapshot.rs',
  '../voxel-core/src/sprigs.rs',
  '../voxel-core/src/subscriber.rs',
  '../voxel-core/src/transaction.rs',
  '../voxel-core/src/visibility.rs',
  '../voxel-core/src/wire.rs',
  'Cargo.lock',
  'Cargo.toml',
  'animation/Cargo.toml',
  'animation/src/actor.rs',
  'animation/src/cues.rs',
  'animation/src/cursor.rs',
  'animation/src/gltf.rs',
  'animation/src/graph.rs',
  'animation/src/lib.rs',
  'animation/src/pose.rs',
  'animation/src/schema.rs',
  'animation/src/sockets.rs',
  'animation/src/state.rs',
  'animation/src/travel.rs',
  'examples/Cargo.lock',
  'examples/Cargo.toml',
  'examples/combat/mod.rs',
  'examples/combat/sweep.rs',
  'examples/control/mod.rs',
  'examples/delta.rs',
  'examples/harbor.json',
  'examples/image_node.rs',
  'examples/headless.rs',
  'examples/interact/mod.rs',
  'examples/mount/mod.rs',
  'examples/navigation/mod.rs',
  'examples/navigation/steering.rs',
  'examples/navigation/terrain.rs',
  'examples/session.rs',
  'examples/skins.json',
  'examples/skins.rs',
  'examples/ux/feedback/entry.rs',
  'examples/ux/feedback/mod.rs',
  'examples/ux/focus/mod.rs',
  'examples/ux/grid/mod.rs',
  'examples/ux/grid/traces.json',
  'examples/ux/grid/types.rs',
  'examples/ux/mod.rs',
  'examples/ux/workflows/mod.rs',
  'examples/view/input.rs',
  'examples/view/mod.rs',
  'examples/world.rs',
  'foundation/Cargo.toml',
  'foundation/src/assets.rs',
  'foundation/src/assets/game.rs',
  'foundation/src/assets/motion.rs',
  'foundation/src/assets/regional.rs',
  'foundation/src/assets/impact.rs',
  '../spec/bitmap.rs',
  'foundation/src/assets/ui.rs',
  'foundation/src/assets/sprite.rs',
  'foundation/src/assets/sprite_control.rs',
  'foundation/src/assets/sprite_draw.rs',
  'foundation/src/assets/sprite_layout.rs',
  'foundation/src/assets/sprite_playback.rs',
  'foundation/src/assets/tracker.rs',
  'foundation/src/glb.rs',
  'foundation/src/glb/instances.rs',
  'foundation/src/glb/material.rs',
  'foundation/src/glb/mesh.rs',
  'foundation/src/lib.rs',
  'foundation/src/origin.rs',
  'foundation/src/regional.rs',
  'foundation/src/regional/movement.rs',
  'foundation/src/regional/ray.rs',
  'foundation/src/regional/select.rs',
  'foundation/src/regional/acoustics.rs',
  'foundation/src/regional/spatial.rs',
  'look/Cargo.toml',
  'look/src/aerial_agx.wgsl',
  'look/src/agx.wgsl',
  'look/src/bloom.rs',
  'look/src/channel_bind.rs',
  'look/src/channels.rs',
  'look/src/art_direction.rs',
  'look/src/art_direction/validation.rs',
  'look/src/atmosphere.rs',
  'look/src/atmosphere.wgsl',
  'look/src/cloud_shade.rs',
  'look/src/cloud_shade.wgsl',
  'look/src/effect_controls.rs',
  'look/src/effects.rs',
  'look/src/effects.wgsl',
  'look/src/outline.wgsl',
  'look/src/glass.wgsl',
  'look/src/glass_material.rs',
  'look/src/interiors.rs',
  'look/src/interiors.wgsl',
  'look/src/layers.rs',
  'look/src/lib.rs',
  'look/src/materials.rs',
  'look/src/post.rs',
  'look/src/post/sky.rs',
  'look/src/impact_lights.rs',
  'look/src/render.rs',
  'look/src/water.wgsl',
  'look/src/water_material.rs',
  'look/src/voxel_shade.wgsl',
  'look/src/shore.wgsl',
  'look/src/wet.wgsl',
  'look/src/wet_material.rs',
  'src/audio/graph.rs',
  'src/audio/room.rs',
  'src/audio/mod.rs',
  'src/audio/playback.rs',
  'src/audio/policy.rs',
  'src/lib.rs',
  'src/gameplay/mod.rs',
  'src/gameplay/control/mod.rs',
  'src/gameplay/entities/mod.rs',
  'src/gameplay/feedback/mod.rs',
  'src/impact/mod.rs',
  'streaming/src/delta/mod.rs',
  'streaming/src/delta/codec.rs',
  'src/gameplay/navigation/mod.rs',
  'src/gameplay/entities/collision.rs',
  'src/vfx.rs',
  'src/vfx/draw.rs',
  'src/vfx/effect.wgsl',
  'streaming/Cargo.toml',
  'streaming/src/batch.rs',
  'streaming/src/lib.rs',
  'streaming/src/regional.rs',
  'streaming/src/regional/light.rs',
  'streaming/src/regional/draw.rs',
  'streaming/src/regional/draw/visibility.rs',
  'streaming/src/regional/draw/voxel.rs',
  'streaming/src/regional/draw/voxel.wgsl',
  'streaming/src/regional/draw/voxel_material.rs',
  'streaming/src/regional/voxels.rs',
  'streaming/src/regional/voxels/operations.rs',
  'streaming/src/regional/draw/trim.rs',
  'streaming/src/regional/draw/trim.wgsl',
  'streaming/src/regional/draw/actors.rs',
  'streaming/src/regional/draw/actors/bat.rs',
  'streaming/src/regional/draw/actors/gpu.rs',
  'streaming/src/regional/draw/actors/vertex.wgsl',
  'streaming/src/regional/draw/cluster_shape.rs',
  'streaming/src/regional/draw/cluster_vertex.wgsl',
  'streaming/src/regional/draw/clusters.rs',
  'streaming/src/regional/draw/interiors.rs',
  'streaming/src/regional/draw/lamps.rs',
  'streaming/src/regional/draw/look.rs',
  'streaming/src/regional/draw/maps.rs',
  'streaming/src/regional/draw/material.rs',
  'streaming/src/regional/draw/mesh.rs',
  'streaming/src/regional/draw/models.rs',
  'streaming/src/regional/draw/playback.rs',
  'streaming/src/regional/draw/ready.rs',
  'streaming/src/regional/draw/shore.rs',
  'streaming/src/regional/draw/spawn.rs',
  'streaming/src/regional/draw/terrain.wgsl',
  'streaming/src/regional/draw/terrain_crevice.wgsl',
  'streaming/src/regional/draw/terrain_vertex.wgsl',
  'streaming/src/regional/draw/textures.rs',
  'streaming/src/regional/plugin.rs',
  'streaming/src/regional/query.rs',
  'streaming/src/regional/source.rs',
  'streaming/src/regional/spatial.rs',
  'streaming/src/regional/stream.rs',
  'streaming/src/regional/tile.rs',
  'streaming/src/regional/world.rs',
]);

const RESERVED_RUST_TYPES = new Set([
  'AshfoxPlugins',
  'AshfoxRuntimePlugin',
  'AshfoxInstance',
  'AshfoxInstanceMap',
  'AshfoxChangeQueue',
  'AshfoxPostSet',
]);

const rustFloat = (n: number): string => {
  const s = String(n);
  return s.includes('.') || /[eE]/.test(s) ? `${s}_f32` : `${s}.0_f32`;
};

const rustFieldType = (field: HookSchemaField, enumType: string): string => {
  const base =
    field.type.kind === 'union'
      ? enumType
      : field.type.kind === 'string' || field.type.kind === 'asset'
        ? 'String'
        : field.type.kind === 'int'
          ? 'i32'
          : field.type.kind === 'float'
            ? 'f32'
            : field.type.kind === 'bool'
              ? 'bool'
              : field.type.kind === 'vec2'
                ? '[f32; 2]'
                : '[f32; 3]';
  return field.optional && field.defaultValue === undefined ? `Option<${base}>` : base;
};

const rustDefaultValue = (
  value: HookAstValue,
  field: HookSchemaField,
  enumType: string,
): string => {
  if (value.kind === 'string' || value.kind === 'ref') {
    return field.type.kind === 'union'
      ? `${enumType}::${toEnumMemberPascal(value.value)}`
      : `String::from("${escapeDouble(value.value)}")`;
  }
  if (value.kind === 'number') {
    return field.type.kind === 'int' ? `${Math.trunc(value.value)}_i32` : rustFloat(value.value);
  }
  if (value.kind === 'bool') return String(value.value);
  if (value.kind === 'vec2') return `[${rustFloat(value.value[0])}, ${rustFloat(value.value[1])}]`;
  return `[${rustFloat(value.value[0])}, ${rustFloat(value.value[1])}, ${rustFloat(value.value[2])}]`;
};

const rustImplicitDefault = (field: HookSchemaField, enumType: string): string => {
  if (field.optional) return 'None';
  if (field.type.kind === 'union') {
    const first = field.type.values[0];
    return first !== undefined ? `${enumType}::${toEnumMemberPascal(first)}` : `${enumType}`;
  }
  if (field.type.kind === 'string' || field.type.kind === 'asset') return 'String::new()';
  if (field.type.kind === 'int') return '0_i32';
  if (field.type.kind === 'float') return '0.0_f32';
  if (field.type.kind === 'bool') return 'false';
  if (field.type.kind === 'vec2') return '[0.0_f32, 0.0_f32]';
  return '[0.0_f32, 0.0_f32, 0.0_f32]';
};

const emitRustSchema = ({ schema, typeName, fields }: PreparedHookSchema): readonly string[] => {
  const lines: string[] = [];
  for (const field of fields) {
    if (field.type.kind !== 'union') continue;
    const enumType = `${typeName}${toPascalCase(field.name)}`;
    lines.push(
      `/// Generated enum for \`${schema.id}.${field.name}\`.`,
      '#[derive(Debug, Clone, Copy, PartialEq, Eq)]',
      `pub enum ${enumType} {`,
      ...field.type.values
        .map((v) => `    /// Literal value \`${v}\`.`)
        .flatMap((doc, i) => [
          doc,
          `    ${toEnumMemberPascal(field.type.kind === 'union' ? field.type.values[i]! : '')},`,
        ]),
      '}',
      '',
    );
  }
  const targets = sortedTargets(schema.targets)
    .map((t) => `"${escapeDouble(t)}"`)
    .join(', ');
  lines.push(
    `/// Generated hook schema for \`${schema.id}\`.`,
    '#[derive(Debug, Clone, PartialEq)]',
    `pub struct ${typeName} {`,
    ...fields.flatMap((field) => {
      const enumType = `${typeName}${toPascalCase(field.name)}`;
      return [
        `    /// Authored field \`${field.name}\`.`,
        `    pub ${safeRustField(field.name)}: ${rustFieldType(field, enumType)},`,
      ];
    }),
    '}',
    '',
    `impl ${typeName} {`,
    `    /// Stable authored hook schema identifier.`,
    `    pub const SCHEMA_ID: &'static str = "${escapeDouble(schema.id)}";`,
    `    /// Allowed hook target kinds.`,
    `    pub const TARGETS: &'static [&'static str] = &[${targets}];`,
    '}',
    '',
    `impl Default for ${typeName} {`,
    '    fn default() -> Self {',
    '        Self {',
    ...fields.map((field) => {
      const enumType = `${typeName}${toPascalCase(field.name)}`;
      const def =
        field.defaultValue !== undefined
          ? rustDefaultValue(field.defaultValue, field, enumType)
          : rustImplicitDefault(field, enumType);
      return `            ${safeRustField(field.name)}: ${def},`;
    }),
    '        }',
    '    }',
    '}',
  );
  return lines;
};

const normalizeAssetIds = (assetIds?: readonly string[]): readonly string[] => {
  if (!assetIds) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of assetIds) {
    const id = raw.trim();
    if (!id) throw new Error('Bevy SDK asset ID must be non-empty.');
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out.sort(compareText);
};

const emitBevyHookSchemas = (
  schemas: readonly HookSchemaDecl[],
  options?: { readonly classPrefix?: string; readonly includeNamespaceInType?: boolean },
): string => {
  const prepared = prepareHookSchemas('bevy', schemas, options, RESERVED_RUST_TYPES);
  return prepared
    .flatMap((entry, idx) => (idx === 0 ? emitRustSchema(entry) : ['', ...emitRustSchema(entry)]))
    .join('\n');
};

const renderHooksModule = (
  assetIds: readonly string[],
  hookSchemas: readonly HookSchemaDecl[],
  options?: { readonly classPrefix?: string },
): string => {
  const idsList =
    assetIds.length === 0
      ? '&[]'
      : `&[\n${assetIds.map((id) => `    "${escapeDouble(id)}",`).join('\n')}\n]`;
  const schemaIds = [...new Set(hookSchemas.map((s) => s.id))].sort(compareText);
  const schemaIdsList =
    schemaIds.length === 0
      ? '&[]'
      : `&[\n${schemaIds.map((id) => `    "${escapeDouble(id)}",`).join('\n')}\n]`;
  const body = emitBevyHookSchemas(hookSchemas, options);
  return [
    '//! Generated Ashfox asset IDs and typed hook schemas for Bevy 0.20.1.',
    '',
    '/// Sorted list of asset IDs declared in the emitted bundle manifest.',
    `pub const ASHFOX_ASSET_IDS: &[&str] = ${idsList};`,
    '',
    '/// Sorted list of hook schema IDs declared in the emitted workspace.',
    `pub const ASHFOX_HOOK_SCHEMA_IDS: &[&str] = ${schemaIdsList};`,
    ...(body ? ['', body] : []),
    '',
  ].join('\n');
};

const lightSpecRs = [
  '// Generated from spec/lightBake.ts by emitBevySdk.',
  ...Object.entries(WORLD_LIGHT_BINDINGS)
    .filter(([, entry]) => entry.engines.bevy === 'required')
    .flatMap(([group, entry]) =>
      Object.entries(entry.values).map(([key, value]) => {
        const name = safeRustField(`${group}_${key}`).toUpperCase();
        const literal = Number.isInteger(value) ? `u8 = ${value}` : `f32 = ${rustFloat(value)}`;
        return `pub(super) const ${name}: ${literal};`;
      }),
    ),
  '',
].join('\n');

const qualityRs = `// Generated from spec/quality.ts, spec/atmo.ts and spec/artDirection.ts by emitBevySdk.
use super::{BloomPlan, QualityLevel};
pub(super) const INSPECTION_PLANET: super::PlanetProfile = super::PlanetProfile {
${Object.entries(INSPECTION_PLANET)
  .map(([key, v]) => {
    const literal = typeof v === 'number' ? rustFloat(v) : '[' + v.map(rustFloat).join(', ') + ']';
    return '    ' + safeRustField(key) + ': ' + literal + ',';
  })
  .join('\n')}
};
pub(super) const CLEAR_AIR_M: f32 = ${STOCK_ART_TARGETS.clearAirMinM}_f32;
impl Default for BloomPlan {
    fn default() -> Self {
        Self {
            onset: ${POST_BLOOM.onset}_f32,
            knee: ${POST_BLOOM.knee}_f32,
            energy: ${POST_BLOOM.energy}_f32,
        }
    }
}
impl QualityLevel {
    pub(super) fn settings(self) -> super::NativeSettings {
        match self {
${Object.entries(STOCK_QUALITY)
  .map(
    ([name, row]) => `            Self::${toPascalCase(name)} => super::NativeSettings {
                lights: (${row.maxPointLights}, ${row.shadowedPointLights}),
                #[cfg(feature = "render")]
                bloom_size: ${row.native.bloomSize},
                #[cfg(feature = "render")]
                occlusion: bevy::pbr::ScreenSpaceAmbientOcclusionQualityLevel::${row.native.occlusion},
                #[cfg(feature = "render")]
                reconstruction: bevy::anti_alias::smaa::SmaaPreset::${row.native.reconstruction},
            },`,
  )
  .join('\n')}
        }
    }
}
`;

/** Emit the validated Bevy `=0.20.1` workspace with allowlisted relative paths and generated hooks. */
export const emitBevySdk = (options?: SdkGenerationOptions): readonly GeneratedSdkFile[] => {
  resolveSdkMajor('bevy', options?.major);
  const assetIds = normalizeAssetIds(options?.assetIds);
  const hookSchemas = options?.hookSchemas ?? [];
  const hooksRs = renderHooksModule(
    assetIds,
    hookSchemas,
    options?.classPrefix ? { classPrefix: options.classPrefix } : undefined,
  );
  const files: GeneratedSdkFile[] = BEVY_WORKSPACE_FILES.map((rel) => {
    const fileName = rel.startsWith('../') ? rel.slice(3) : `bevy/${rel}`;
    const raw = readEmbeddedSource(fileName);
    const content = rel === 'src/lib.rs' ? `${raw}\npub mod hooks;\n` : raw;
    return Object.freeze({ target: 'bevy' as const, fileName, content });
  });
  files.push(
    Object.freeze({
      target: 'bevy' as const,
      fileName: 'bevy/streaming/src/regional/light_spec.rs',
      content: lightSpecRs,
    }),
    Object.freeze({
      target: 'bevy' as const,
      fileName: 'bevy/look/src/stock.rs',
      content: qualityRs,
    }),
    Object.freeze({
      target: 'bevy' as const,
      fileName: 'spec/regionalVectors.json',
      content: JSON.stringify(regionalVectors),
    }),
    Object.freeze({ target: 'bevy' as const, fileName: 'bevy/src/hooks.rs', content: hooksRs }),
  );
  return Object.freeze(files.sort((a, b) => compareText(a.fileName, b.fileName)));
};
