/**
 * Canonical fail-closed game asset manifest (`ashfox-game-assets`) and sprite
 * atlas (`ashfox-sprite-atlas`) wire schemas. The host-neutral sources live in
 * `packages/library/sdk/spec/` so the SDK generators can project them; the game-pack
 * writer and reader in `@ashfox/asset-build` import them from here through the
 * engine-core barrel.
 */
export {
  GAME_ASSETS_FORMAT,
  GAME_ASSETS_VERSION,
  GAME_NESTED_WIRES,
  GAME_WIRE_LIMITS,
  isStreamedSoundVariant,
  gameModelPayloadError,
  readGameAssetsManifest,
  spriteNineSliceError,
  motionDependency,
  type GameMotionSet,
  type GameAssetWire,
  type GameSoundVariant,
  type SpriteNineSlice,
} from '../../../../packages/library/sdk/spec/gameManifest';
export {
  SPRITE_ATLAS_FORMAT,
  SPRITE_ATLAS_UV_ORIGIN,
  SPRITE_ATLAS_VERSION,
  readSpriteAtlas,
  type SpriteAtlasClip,
  type SpritePoint,
  type SpriteRect,
  type SpriteAtlasFrame,
  type SpriteAtlasWire,
} from '../../../../packages/library/sdk/spec/spriteAtlas';
export type { WireTable } from '../../../../packages/library/sdk/spec/wire';
