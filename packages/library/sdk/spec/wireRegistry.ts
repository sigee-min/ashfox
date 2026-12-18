/**
 * Single ordered portable wire schema registry (Layer 1 SSOT).
 *
 * Three.js reuses the wire tables directly; Godot and Unity SDK generators
 * project this ordered registry into one compact schema table and shared
 * traversal per engine.
 */

import { WORLD_AMBIENCE_WIRES } from './ambienceWire.ts';
import { WORLD_AMBIENT_WIRES } from './ambientWire.ts';
import { CAMERA_WIRES } from './camera.ts';
import {
  GAME_ASSETS_WIRE,
  GAME_ASSET_WIRES,
  GAME_FILE_WIRE,
  GAME_NESTED_WIRES,
  GAME_SPRITE_ATLAS_WIRE,
} from './gameManifest.ts';
import { LOOK_WIRES } from './lookWire.ts';
import { WORLD_WATER_WIRE } from './waterWire.ts';
import { wireRegistryError, type WireRegistry } from './wire.ts';
import {
  WORLD_CHUNK_WIRE,
  WORLD_HEIGHT_BIN_WIRE,
  WORLD_LIFE_WIRE,
  WORLD_LIGHT_BOX_WIRE,
  WORLD_LIGHT_WIRE,
  WORLD_MANIFEST_WIRE,
  WORLD_PREVIEW_WIRE,
  WORLD_SPAWN_WIRE,
} from './worldManifest.ts';

export const PORTABLE_WIRE_SCHEMAS = {
  WorldManifest: WORLD_MANIFEST_WIRE,
  HeightBin: WORLD_HEIGHT_BIN_WIRE,
  Chunk: WORLD_CHUNK_WIRE,
  WorldLife: WORLD_LIFE_WIRE,
  WorldLight: WORLD_LIGHT_WIRE,
  WorldLightBox: WORLD_LIGHT_BOX_WIRE,
  Water: WORLD_WATER_WIRE,
  CameraSpawn: WORLD_SPAWN_WIRE,
  CameraPreview: WORLD_PREVIEW_WIRE,
  ...CAMERA_WIRES,
  ...LOOK_WIRES,
  ...WORLD_AMBIENT_WIRES,
  ...WORLD_AMBIENCE_WIRES,
  GameManifest: GAME_ASSETS_WIRE,
  GameFile: GAME_FILE_WIRE,
  GameSpriteAtlas: GAME_SPRITE_ATLAS_WIRE,
  ...GAME_NESTED_WIRES,
} as const satisfies WireRegistry;

/** Validates that `PORTABLE_WIRE_SCHEMAS` and `GAME_ASSET_WIRES` are complete and well-formed. */
export const assertValidPortableWireSchemas = (): void => {
  const merged: WireRegistry = {
    ...PORTABLE_WIRE_SCHEMAS,
    ...Object.fromEntries(
      Object.entries(GAME_ASSET_WIRES).map(([kind, table]) => [`GameAsset:${kind}`, table]),
    ),
  };
  const err = wireRegistryError(merged);
  if (err !== null) throw new Error(`Invalid portable wire schema: ${err}`);
};
