//! Game asset catalog (`manifest.json`) schema, validation, and async `AssetLoader`.

#[path = "impact.rs"]
pub mod impact;
#[path = "sprite.rs"]
pub mod sprite;
#[path = "ui.rs"]
pub mod ui;
use super::{
    AshfoxManifestError, check_non_empty, check_positive_finite, invalid, resolve_manifest_relative,
};
use crate::AssetKey;
use bevy::asset::io::Reader;
use bevy::asset::{Asset, AssetLoader, AssetPath, LoadContext};
use bevy::platform::collections::{HashMap, HashSet};
use bevy::reflect::TypePath;
use serde::Deserialize;
use serde_json::Value;

/// Canonical `manifest.json` format discriminator (`gameManifest.ts`).
pub const GAME_ASSETS_FORMAT: &str = "ashfox-game-assets";
/// Canonical `manifest.json` schema version (`gameManifest.ts`).
pub const GAME_ASSETS_VERSION: u32 = 1;

const SOUND_SAMPLE_RATE: u32 = 48_000;
const SOUND_MAX_FRAMES: u32 = 1_440_000;
const SOUND_MIN_LOOP_FRAMES: u32 = 2_400;
const CROWD_BAT_VERSION: u32 = 2;
const CROWD_TEXELS_PER_BONE: u32 = 3;
const CROWD_MAX_FPS: u32 = 120;

/// File entry shared by `files[]`, `sharedTextures[]`, and `spriteAtlas.*` (`GAME_FILE_WIRE`).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GameFileRecord {
    /// Manifest-relative file path.
    pub path: String,
    /// Hex SHA-256 digest.
    pub sha256: String,
    /// File size in bytes.
    pub byte_length: u64,
}

/// Files owned by the shared sprite atlas.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GameSpriteAtlasWire {
    /// PNG sampled by every visible frame.
    pub image: GameFileRecord,
    /// Frame geometry and clip timing.
    pub manifest: GameFileRecord,
}

/// Borrowed host view of one validated sound variant.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GameSoundVariant<'a> {
    /// Stable authored variant identity.
    pub id: &'a str,
    /// Manifest-relative media path.
    pub file: &'a str,
    /// Duration in seconds.
    pub duration_seconds: f64,
    /// PCM frames per second.
    pub sample_rate: u32,
    /// Mono or stereo.
    pub channels: u8,
    /// Delivered frame count.
    pub frames: u32,
    /// Baked range in the delivered file.
    pub playback: GameSoundPlayback,
    /// Streaming intent resolved by the pack producer.
    pub stream: bool,
    /// Codec override for streamed media.
    #[serde(default, borrow)]
    pub codec: Option<&'a str>,
}

/// Playback bounds in PCM frames.
#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum GameSoundPlayback {
    /// Play once.
    Oneshot {},
    /// Repeat the half-open range.
    #[serde(rename_all = "camelCase")]
    Loop {
        /// First included frame.
        start_frame: u32,
        /// First excluded frame.
        end_frame: u32,
    },
}

/// Enclosing bounds at rest in model metres, for broad rejection only.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GameBounds {
    /// Lower corner.
    pub min: [f64; 3],
    /// Upper corner.
    pub max: [f64; 3],
}

/// Physical material in the named bone's local metres.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "shape", rename_all = "lowercase", deny_unknown_fields)]
pub enum GameSolid {
    /// Axis-aligned box.
    Box {
        /// Owning bone.
        bone: String,
        /// Lower corner.
        min: [f64; 3],
        /// Upper corner.
        max: [f64; 3],
    },
    /// Convex hull of a rotated box or faceted primitive.
    Convex {
        /// Owning bone.
        bone: String,
        /// Hull points.
        vertices: Vec<[f64; 3]>,
    },
}

/// Meaning of an attachment.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SpaceRole {
    /// Seated rider.
    Seat,
    /// Removable cargo.
    Cargo,
}

/// Verified floor and route at a particular authored pose.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GameSpace {
    /// Stable component locator path.
    pub id: String,
    /// Parent bone.
    pub bone: String,
    /// Occupant category.
    pub role: SpaceRole,
    /// Bottom centre in bone-local metres.
    pub origin: [f64; 3],
    /// Local XYZ degrees.
    pub rotation: [f64; 3],
    /// Reflect local X before rotation.
    pub mirror: bool,
    /// Empty dimensions in socket metres.
    pub capacity: [f64; 3],
    /// Supported occupied dimensions.
    pub load: [f64; 3],
    /// Vertical clearance before moving to a port.
    pub lift: f64,
    /// Boarding point relative to the lifted socket in socket axes.
    pub entry: [f64; 3],
    /// Dismount point relative to the lifted socket in socket axes.
    pub exit: [f64; 3],
    /// Held access pose.
    #[serde(default, deserialize_with = "sprite::present")]
    pub state: Option<String>,
    /// Access clip.
    #[serde(default, deserialize_with = "sprite::present")]
    pub clip: Option<String>,
    /// Access time in seconds.
    pub time: f64,
}

impl GameSpace {
    fn port_valid(&self, v: [f64; 3]) -> bool {
        let Some(i) = v.iter().position(|x| *x != 0.) else {
            return false;
        };
        if v.iter().filter(|x| **x != 0.).count() != 1 || v[1] < 0. {
            return false;
        }
        if i == 1 {
            self.lift + v[i] >= self.capacity[i]
        } else {
            v[i].abs() >= (self.capacity[i] + self.load[i]) * 0.5
        }
    }

    pub(crate) fn valid_list(spaces: &[Self]) -> bool {
        let mut ids = HashSet::new();
        spaces
            .iter()
            .all(|space| ids.insert(&space.id) && space.valid())
    }

    fn valid(&self) -> bool {
        !self.id.is_empty()
            && !self.bone.is_empty()
            && self.lift >= 0.
            && self.time >= 0.
            && self
                .state
                .as_ref()
                .is_none_or(|name| !name.is_empty() && self.clip.is_none())
            && self
                .load
                .iter()
                .zip(self.capacity)
                .all(|(&l, c)| l > 0. && l <= c)
            && self.port_valid(self.entry)
            && self.port_valid(self.exit)
            && self
                .clip
                .as_ref()
                .map_or(self.time == 0., |name| !name.is_empty())
    }
}

/// Animation available for access.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GameModelClip {
    /// Authored action.
    pub name: String,
    /// Native animation identifier shared by aliases.
    pub clip_id: String,
    /// Length in seconds.
    pub duration_seconds: f64,
}

/// Shape of a damage region, independent of solid material.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HitShape {
    /// Rectangular damage region.
    Box,
    /// Capsule damage region.
    Capsule,
    /// Spherical damage region.
    Sphere,
}

/// Damage target.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GameHitZone {
    /// Stable zone ID.
    pub id: String,
    /// Owning bone.
    pub bone: String,
    /// Damage geometry.
    pub shape: HitShape,
    /// Damage multiplier.
    pub multiplier: f64,
    /// Category.
    pub tag: String,
    /// Model centre.
    pub center: [f64; 3],
    /// Bone-local centre.
    pub local_center: [f64; 3],
    /// Box size.
    pub size: Option<[f64; 3]>,
    /// Box lower corner.
    pub min: Option<[f64; 3]>,
    /// Box upper corner.
    pub max: Option<[f64; 3]>,
    /// Capsule or sphere radius.
    pub radius: Option<f64>,
    /// Capsule height.
    pub height: Option<f64>,
}

/// Model category.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ColliderProfile {
    /// Creature model.
    Creature,
    /// Prop model.
    Prop,
    /// Block model.
    Block,
}

/// Model collision and verified access.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GameColliderSet {
    /// Model category.
    pub profile: ColliderProfile,
    /// Broad rejection at rest.
    pub aabb: GameBounds,
    /// Exact occupied parts.
    pub colliders: Vec<GameSolid>,
    /// Verified attachment frames.
    #[serde(default)]
    pub spaces: Vec<GameSpace>,
    /// Damage regions.
    #[serde(default)]
    pub hitzones: Vec<GameHitZone>,
}

impl GameColliderSet {
    fn valid(&self, clips: &[GameModelClip]) -> bool {
        self.colliders.iter().all(|part| match part {
            GameSolid::Box { bone, min, max } => {
                !bone.is_empty() && min.iter().zip(max).all(|(a, b)| a < b)
            }
            GameSolid::Convex { bone, vertices } => !bone.is_empty() && vertices.len() >= 4,
        }) && GameSpace::valid_list(&self.spaces)
            && self.spaces.iter().all(|s| {
                s.clip.as_ref().is_none_or(|name| {
                    clips
                        .iter()
                        .any(|c| c.name == *name && s.time <= c.duration_seconds)
                })
            })
            && self.hitzones.iter().all(|z| {
                !z.id.is_empty()
                    && !z.bone.is_empty()
                    && !z.tag.is_empty()
                    && z.multiplier > 0.
                    && z.radius.is_none_or(|v| v > 0.)
                    && z.height.is_none_or(|v| v > 0.)
            })
    }
}

/// A rigid local axis in the skeleton bind frame.
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PartMotion {
    /// Rotate about X.
    HingeX,
    /// Rotate about Y.
    HingeY,
    /// Rotate about Z.
    HingeZ,
    /// Translate along X.
    SlideX,
    /// Translate along Y.
    SlideY,
    /// Translate along Z.
    SlideZ,
}
impl PartMotion {
    /// Axis index and whether the value is a translation in model units.
    pub fn axis(self) -> (usize, bool) {
        use PartMotion::*;
        match self {
            HingeX => (0, false),
            HingeY => (1, false),
            HingeZ => (2, false),
            SlideX => (0, true),
            SlideY => (1, true),
            SlideZ => (2, true),
        }
    }
}
/// One rigid joint.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StatePart {
    /// Stable joint id.
    pub joint: String,
    /// Allowed local motion.
    pub motion: PartMotion,
}
/// One held endpoint.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StatePose {
    /// Local author name.
    pub name: String,
    /// Four-bit state.
    pub code: u8,
    /// In part order.
    pub values: Vec<f64>,
}
/// A one-shot asset binding.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Hash, Copy)]
#[serde(rename_all = "lowercase")]
pub enum StateCueKind {
    /// Audio.
    Sound,
    /// Visual effect.
    Vfx,
}
/// Delivered once when a change commits.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StateCue {
    /// Resource type.
    pub kind: StateCueKind,
    /// Manifest ID.
    pub name: String,
}
/// A directed change.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StateTransition {
    /// Source code.
    pub from: u8,
    /// Destination code.
    pub to: u8,
    /// Linear interpolation in seconds.
    pub duration: f64,
    /// Root-relative point events in declaration order.
    pub cues: Vec<StateCue>,
}
/// Static geometry shared by every cell of a pack model.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ModelBlock {
    /// Bit set for each legal pose.
    pub mask: u16,
    /// Column-major bind frames in part order, with pivots in cell sixteenths.
    pub frames: Vec<[f64; 16]>,
    /// Position decode transforms in distinct mesh order.
    pub meshes: Vec<[f64; 16]>,
    /// Local boxes in ascending code order, in sixteenths.
    pub boxes: Vec<[f64; 6]>,
    /// Mesh, primitive, first index, index count, rigid part (zero is fixed).
    pub runs: Vec<[u32; 5]>,
    /// Pack asset indices for each directed edge, in declaration order.
    pub cues: Vec<Vec<u32>>,
}

impl ModelBlock {
    fn valid(&self, states: Option<&ModelStates>, assets: &[GameAssetEntry]) -> bool {
        let mask = states.map_or(1, |s| s.poses.iter().fold(0u16, |m, p| m | (1 << p.code)));
        let parts = states.map_or(0, |s| s.parts.len());
        let count = mask.count_ones() as usize;
        let edges = states.map_or(&[][..], |s| s.transitions.as_slice());
        if self.mask != mask
            || self.frames.len() != parts
            || !(self.boxes.len() == count || self.boxes.len() == 2 * count)
            || self.boxes.iter().any(|b| (0..3).any(|i| b[i] >= b[i + 3]))
            || !(1..=65535).contains(&self.runs.len())
            || edges.len() != self.cues.len()
        {
            return false;
        }
        for (edge, ids) in edges.iter().zip(&self.cues) {
            if edge.cues.len() != ids.len()
                || edge.cues.iter().zip(ids).any(|(c, &i)| {
                    assets
                        .get(i as usize)
                        .is_none_or(|a| a.id().as_str() != c.name)
                })
            {
                return false;
            }
        }
        let mut meshes = 0;
        let mut used = 0u32;
        let mut last = None;
        let mut end = 0;
        for &[mesh, primitive, start, n, id] in &self.runs {
            let key = Some((mesh, primitive));
            if key != last {
                if key < last {
                    return false;
                }
                if last.map(|(m, _)| m) != Some(mesh) {
                    meshes += 1;
                }
                last = key;
                end = 0;
            }
            if start != end || n == 0 || n % 3 != 0 || id as usize > parts {
                return false;
            }
            let Some(next) = start.checked_add(n) else {
                return false;
            };
            end = next;
            used |= 1 << id;
        }
        meshes == self.meshes.len() && used >> 1 == (1 << parts) - 1
    }
}

/// A model resolved by the pack, independent of the current resident bricks.
#[derive(Clone, Debug)]
pub struct PackBlock {
    /// Pack ID.
    pub name: String,
    /// File within the pack.
    pub model: String,
    /// Resolved geometry.
    pub definition: std::sync::Arc<ModelBlock>,
    switch_bound: bool,
    /// Shared held endpoints.
    pub states: Option<std::sync::Arc<ModelStates>>,
}
impl PackBlock {
    /// A bare state table cannot authorize a switch without the model's light hook.
    pub fn ready(&self) -> bool {
        self.states.as_ref().is_none_or(|s| !s.parts.is_empty()) || self.switch_bound
    }
}
/// Immutable block definitions shared by the worlds of a pack.
pub type PackBlocks = std::sync::Arc<[PackBlock]>;

/// Immutable model state definition.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ModelStates {
    /// Initial code.
    pub initial: u8,
    /// Rigid targets.
    pub parts: Vec<StatePart>,
    /// Legal states.
    pub poses: Vec<StatePose>,
    /// Only explicitly declared edges.
    pub transitions: Vec<StateTransition>,
}
impl ModelStates {
    /// Validate the local definition before binding.
    pub fn valid(&self) -> bool {
        let mut joints = HashSet::new();
        let mut names = HashSet::new();
        let mut codes = HashSet::new();
        let mut edges = HashSet::new();
        self.parts.len() <= 16
            && (!self.parts.is_empty()
                || (self.poses.len() == 2
                    && self
                        .poses
                        .iter()
                        .all(|p| matches!((p.name.as_str(), p.code), ("off", 0) | ("on", 1)))))
            && self
                .parts
                .iter()
                .all(|p| !p.joint.is_empty() && joints.insert(&p.joint))
            && self.poses.iter().all(|p| {
                p.code < 16
                    && codes.insert(p.code)
                    && !p.name.is_empty()
                    && names.insert(&p.name)
                    && p.values.len() == self.parts.len()
                    && p.values
                        .iter()
                        .zip(&self.parts)
                        .all(|(v, part)| v.abs() <= if part.motion.axis().1 { 256. } else { 180. })
            })
            && codes.contains(&self.initial)
            && self.transitions.iter().all(|e| {
                let mut kinds = HashSet::new();
                e.from != e.to
                    && codes.contains(&e.from)
                    && codes.contains(&e.to)
                    && edges.insert((e.from, e.to))
                    && (0.0..=10.).contains(&e.duration)
                    && e.cues
                        .iter()
                        .all(|c| !c.name.is_empty() && kinds.insert(c.kind))
            })
    }
}

/// Closed per-kind entry inside `manifest.json` (`GAME_ASSET_WIRES`).
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum GameAssetEntry {
    /// Exported glTF model asset.
    #[serde(rename_all = "camelCase")]
    Model {
        /// Unique asset identifier.
        id: AssetKey,
        /// Owned file records.
        files: Vec<GameFileRecord>,
        /// Relative glTF/GLB path.
        model: String,
        /// Must be `"gltf2"`.
        coordinate_system: String,
        /// Must be finite and `> 0`.
        units_per_meter: f64,
        /// Held local poses with directed one-shots.
        #[serde(default, deserialize_with = "sprite::present")]
        states: Option<std::sync::Arc<ModelStates>>,
        /// Static rigid mesh ranges and committed collision shapes.
        #[serde(default, deserialize_with = "sprite::present")]
        block: Option<std::sync::Arc<ModelBlock>>,
        /// Baked clip descriptors.
        clips: Vec<GameModelClip>,
        /// Required glTF extension names.
        required_extensions: Vec<String>,
        /// Optional collider payload.
        #[serde(default)]
        colliders: Option<Box<GameColliderSet>>,
        /// Optional damage state payload.
        #[serde(default)]
        damage_state: Option<Value>,
        /// Optional rig contract payload.
        #[serde(default)]
        rig: Option<Value>,
        /// Optional armor slot payload.
        #[serde(default)]
        armor: Option<Value>,
        /// Optional crowd BAT payload.
        #[serde(default)]
        crowd: Option<Value>,
    },
    /// Exported structure asset.
    #[serde(rename_all = "camelCase")]
    Structure {
        /// Unique asset identifier.
        id: AssetKey,
        /// Owned file records.
        files: Vec<GameFileRecord>,
        /// Relative glTF/GLB path.
        model: String,
        /// Relative structure metadata path.
        meta: String,
        /// Must be `"gltf2"`.
        coordinate_system: String,
        /// Must be `1`.
        units_per_block: u32,
        /// Required glTF extension names.
        required_extensions: Vec<String>,
        /// Positive integer 3-tuple `[x, y, z]`.
        size: [u32; 3],
        /// Number of interior zones.
        zone_count: u32,
        /// Number of lights.
        light_count: u32,
        /// Number of interactables.
        interactable_count: u32,
    },
    /// Exported sprite asset.
    #[serde(rename_all = "camelCase")]
    Sprite {
        /// Unique asset identifier.
        id: AssetKey,
        /// Owned file records.
        files: Vec<GameFileRecord>,
        /// Relative image path.
        #[serde(default, deserialize_with = "sprite::present")]
        image: Option<String>,
        /// Pixel width (`>= 1`).
        width: u32,
        /// Pixel height (`>= 1`).
        height: u32,
        /// Pixels per world meter (`> 0`).
        pixels_per_unit: f64,
        /// `"nearest"` or `"linear"`.
        #[serde(default, deserialize_with = "sprite::present")]
        filter: Option<String>,
        /// Optional 9-slice margins.
        #[serde(default)]
        nine_slice: Option<Value>,
    },
    /// Exported VFX asset.
    #[serde(rename_all = "camelCase")]
    Vfx {
        /// Unique asset identifier.
        id: AssetKey,
        /// Owned file records.
        files: Vec<GameFileRecord>,
        /// Relative glTF/GLB path.
        model: String,
        /// Client model loaded from the verified GLB of this entry.
        #[cfg(feature = "client")]
        #[serde(skip)]
        loaded: bevy::asset::Handle<bevy::gltf::Gltf>,
        /// Relative VFX spec path.
        vfx_spec: String,
        /// Must be `"gltf2"`.
        coordinate_system: String,
        /// Required glTF extension names.
        required_extensions: Vec<String>,
        /// `"once"` or `"loop"`.
        #[serde(rename = "loop")]
        loop_mode: String,
        /// Duration in seconds (`> 0`).
        duration_seconds: f64,
        /// Receiver mark onset in seconds from effect start.
        mark_start_seconds: f64,
    },
    /// A published regional world.
    #[serde(rename_all = "camelCase")]
    World {
        /// Unique asset identifier.
        id: AssetKey,
        /// The one record of the world's `current.json`; the index of the generation it names
        /// lists every other file.
        files: Vec<GameFileRecord>,
        /// Relative path of `current.json`.
        meta: String,
        /// Must be `"gltf2"`.
        coordinate_system: String,
    },
    /// Exported sound asset.
    #[serde(rename_all = "camelCase")]
    Sound {
        /// Unique asset identifier.
        id: AssetKey,
        /// Owned file records.
        files: Vec<GameFileRecord>,
        /// `"wav"` or `"ogg"`.
        codec: String,
        /// Non-empty variants array.
        variants: Vec<Value>,
    },
}

impl GameAssetEntry {
    /// Read the selected variant by manifest index. With native audio enabled, observe
    /// the admission decision without starting a second player. Otherwise the host
    /// owns playback, cancellation and teardown.
    pub fn sound_variant(&self, index: usize) -> Option<GameSoundVariant<'_>> {
        let Self::Sound { variants, .. } = self else {
            return None;
        };
        GameSoundVariant::deserialize(variants.get(index)?).ok()
    }

    /// Untrimmed dimensions in metres for host placement, independent of the block grid.
    pub fn sprite_world_size(&self) -> Option<[f64; 2]> {
        let Self::Sprite {
            width,
            height,
            pixels_per_unit,
            ..
        } = self
        else {
            return None;
        };
        Some([
            f64::from(*width) / pixels_per_unit,
            f64::from(*height) / pixels_per_unit,
        ])
    }

    /// Returns the asset's typed [`AssetKey`].
    pub fn id(&self) -> &AssetKey {
        match self {
            Self::Model { id, .. }
            | Self::Structure { id, .. }
            | Self::Sprite { id, .. }
            | Self::Vfx { id, .. }
            | Self::World { id, .. }
            | Self::Sound { id, .. } => id,
        }
    }

    /// Returns the asset's owned file records.
    pub fn files(&self) -> &[GameFileRecord] {
        match self {
            Self::Model { files, .. }
            | Self::Structure { files, .. }
            | Self::Sprite { files, .. }
            | Self::Vfx { files, .. }
            | Self::World { files, .. }
            | Self::Sound { files, .. } => files,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GameAssetsWire {
    format: String,
    version: u32,
    #[serde(default)]
    shared_textures: Option<Vec<GameFileRecord>>,
    #[serde(default)]
    sprite_atlas: Option<GameSpriteAtlasWire>,
    #[serde(default, deserialize_with = "sprite::present")]
    impacts: Option<GameFileRecord>,
    #[serde(default, deserialize_with = "sprite::present")]
    ui_tokens: Option<GameFileRecord>,
    assets: Vec<GameAssetEntry>,
}

/// Where the manifest says a regional world is published.
#[derive(Debug, Clone)]
pub struct AshfoxWorldEntry {
    /// Pack models, including those absent at spawn.
    pub blocks: PackBlocks,
    /// The world's `current.json`.
    pub current: AssetPath<'static>,
    /// Digest the manifest records for it; other bytes are a newer or a broken world.
    pub sha256: String,
}

/// Validated `manifest.json` (`ashfox-game-assets`) asset with resolved dependency paths.
#[derive(Asset, TypePath, Debug, Clone)]
pub struct AshfoxGameManifest {
    /// Owning manifest format discriminator (`"ashfox-game-assets"`).
    pub format: String,
    /// Schema version (`1`).
    pub version: u32,
    /// All validated block models, even for packs without a world entry.
    pub blocks: PackBlocks,
    /// Validated asset entries.
    pub assets: Vec<GameAssetEntry>,
    /// Optional lazy response table relative to this manifest.
    pub impacts: Option<GameFileRecord>,
    /// Optional UI sidecar, relative to this manifest.
    pub ui_tokens: Option<GameFileRecord>,
    /// File records for shared textures, including baked font pages.
    pub shared_textures: Vec<GameFileRecord>,
    /// Atlas files relative to this manifest.
    pub sprite_atlas: Option<GameSpriteAtlasWire>,
    /// Shared texture dependency paths resolved relative to the owning manifest.
    pub shared_texture_paths: Vec<AssetPath<'static>>,
    /// All asset dependency paths resolved relative to the owning manifest.
    pub resolved_dependencies: HashMap<AssetKey, Vec<AssetPath<'static>>>,
    /// The regional worlds of the pack; loading the manifest loads none of them.
    pub worlds: HashMap<AssetKey, AshfoxWorldEntry>,
}

impl AshfoxGameManifest {
    /// Look up a dependency by its manifest-relative name, including for labeled assets.
    pub fn file(&self, entry: &GameAssetEntry, name: &str) -> Option<AssetPath<'static>> {
        let i = entry.files().iter().position(|file| file.path == name)?;
        self.resolved_dependencies.get(entry.id())?.get(i).cloned()
    }
}

fn validate_files(
    owner: &AssetPath<'_>,
    files: &[GameFileRecord],
    label: &str,
) -> Result<Vec<AssetPath<'static>>, AshfoxManifestError> {
    if files.is_empty() {
        return Err(invalid(format!("{label} must be non-empty")));
    }
    let mut out = Vec::with_capacity(files.len());
    for (i, rec) in files.iter().enumerate() {
        check_non_empty(&rec.sha256, &format!("{label}[{i}].sha256"))?;
        out.push(resolve_manifest_relative(owner, &rec.path)?);
    }
    Ok(out)
}

fn validate_crowd(raw: &Value, label: &str) -> Result<(), AshfoxManifestError> {
    let obj = raw
        .as_object()
        .ok_or_else(|| invalid(format!("{label} must be an object")))?;
    if obj.get("schemaVersion").and_then(Value::as_u64) != Some(u64::from(CROWD_BAT_VERSION)) {
        return Err(invalid(format!(
            "{label}.schemaVersion must be {CROWD_BAT_VERSION}"
        )));
    }
    let bone_count = obj.get("boneCount").and_then(Value::as_u64).unwrap_or(0);
    let texels = obj
        .get("texelsPerBone")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let width = obj.get("width").and_then(Value::as_u64).unwrap_or(0);
    let height = obj.get("height").and_then(Value::as_u64).unwrap_or(0);
    let fps = obj.get("fps").and_then(Value::as_u64).unwrap_or(0);
    if bone_count == 0
        || texels != u64::from(CROWD_TEXELS_PER_BONE)
        || width != bone_count * u64::from(CROWD_TEXELS_PER_BONE)
        || height == 0
        || fps == 0
        || fps > u64::from(CROWD_MAX_FPS)
    {
        return Err(invalid(format!(
            "{label} has invalid BAT dimensions or fps"
        )));
    }
    let clips = obj
        .get("clips")
        .and_then(Value::as_object)
        .ok_or_else(|| invalid(format!("{label}.clips must be an object")))?;
    for (name, clip) in clips {
        let start = clip
            .get("startRow")
            .and_then(Value::as_u64)
            .unwrap_or(u64::MAX);
        let frames = clip.get("frameCount").and_then(Value::as_u64).unwrap_or(0);
        if frames == 0 || start > height.saturating_sub(frames) {
            return Err(invalid(format!(
                "{label}.clips.{name} exceeds BAT height {height}"
            )));
        }
    }
    Ok(())
}

fn validate_sound_variants(
    owner: &AssetPath<'_>,
    codec: &str,
    variants: &[Value],
    label: &str,
) -> Result<(), AshfoxManifestError> {
    if !matches!(codec, "wav" | "ogg") {
        return Err(invalid(format!("{label}.codec must be 'wav' or 'ogg'")));
    }
    if variants.is_empty() {
        return Err(invalid(format!("{label}.variants must be non-empty")));
    }
    let mut seen = HashSet::new();
    for (i, raw) in variants.iter().enumerate() {
        let v = GameSoundVariant::deserialize(raw)?;
        check_non_empty(v.id, &format!("{label}.variants[{i}].id"))?;
        if !seen.insert(v.id) {
            return Err(invalid(format!(
                "{label}.variants[{i}] duplicates id '{}'",
                v.id
            )));
        }
        resolve_manifest_relative(owner, v.file)?;
        if v.sample_rate != SOUND_SAMPLE_RATE
            || !matches!(v.channels, 1 | 2)
            || v.frames == 0
            || v.frames > SOUND_MAX_FRAMES
        {
            return Err(invalid(format!(
                "{label}.variants[{i}] has invalid PCM bounds"
            )));
        }
        check_positive_finite(
            v.duration_seconds,
            &format!("{label}.variants[{i}].durationSeconds"),
        )?;
        if (v.duration_seconds * f64::from(SOUND_SAMPLE_RATE)).round() as u32 != v.frames {
            return Err(invalid(format!(
                "{label}.variants[{i}].durationSeconds disagrees with frames"
            )));
        }
        if let GameSoundPlayback::Loop {
            start_frame,
            end_frame,
        } = v.playback
            && (start_frame != 0 || end_frame != v.frames || v.frames < SOUND_MIN_LOOP_FRAMES)
        {
            return Err(invalid(format!(
                "{label}.variants[{i}].playback loop bounds invalid"
            )));
        }
        if let Some(ov) = v.codec
            && (ov != "ogg" || codec != "wav" || !v.stream)
        {
            return Err(invalid(format!(
                "{label}.variants[{i}].codec override invalid"
            )));
        }
    }
    Ok(())
}

fn validate_entry(
    owner: &AssetPath<'_>,
    entry: &GameAssetEntry,
    label: &str,
    worlds: &mut HashMap<AssetKey, AshfoxWorldEntry>,
) -> Result<(), AshfoxManifestError> {
    match entry {
        GameAssetEntry::Model {
            model,
            coordinate_system,
            units_per_meter,
            required_extensions,
            clips,
            colliders,
            crowd,
            ..
        } => {
            if coordinate_system != "gltf2" {
                return Err(invalid(format!("{label}.coordinateSystem must be 'gltf2'")));
            }
            check_positive_finite(*units_per_meter, &format!("{label}.unitsPerMeter"))?;
            if clips
                .iter()
                .any(|c| c.name.is_empty() || c.clip_id.is_empty() || c.duration_seconds < 0.)
                || colliders.as_ref().is_some_and(|set| !set.valid(clips))
            {
                return Err(invalid(format!(
                    "{label} invalid clip or collision geometry"
                )));
            }
            resolve_manifest_relative(owner, model)?;
            for ext in required_extensions {
                check_non_empty(ext, &format!("{label}.requiredExtensions[]"))?;
            }
            if let Some(c) = crowd {
                validate_crowd(c, &format!("{label}.crowd"))?;
            }
        }
        GameAssetEntry::Structure {
            model,
            meta,
            coordinate_system,
            units_per_block,
            size,
            ..
        } => {
            if coordinate_system != "gltf2" || *units_per_block != 1 {
                return Err(invalid(format!("{label} invalid gltf2/unitsPerBlock")));
            }
            if size.contains(&0) {
                return Err(invalid(format!("{label}.size dimensions must be >= 1")));
            }
            resolve_manifest_relative(owner, model)?;
            resolve_manifest_relative(owner, meta)?;
        }
        GameAssetEntry::Sprite {
            image,
            width,
            height,
            pixels_per_unit,
            filter,
            nine_slice,
            ..
        } => {
            if *width == 0
                || *height == 0
                || !matches!(
                    (image, filter.as_deref()),
                    (Some(_), Some("nearest" | "linear")) | (None, None)
                )
            {
                return Err(invalid(format!("{label} invalid sprite bounds or filter")));
            }
            check_positive_finite(*pixels_per_unit, &format!("{label}.pixelsPerUnit"))?;
            if let Some(path) = image {
                resolve_manifest_relative(owner, path)?;
            }
            if let Some(ns) = nine_slice {
                let obj = ns
                    .as_object()
                    .ok_or_else(|| invalid(format!("{label}.nineSlice must be an object")))?;
                let get_side = |k: &str| obj.get(k).and_then(Value::as_u64).unwrap_or(u64::MAX);
                if get_side("left").saturating_add(get_side("right")) >= u64::from(*width)
                    || get_side("top").saturating_add(get_side("bottom")) >= u64::from(*height)
                {
                    return Err(invalid(format!(
                        "{label}.nineSlice exceeds sprite dimensions"
                    )));
                }
            }
        }
        GameAssetEntry::Vfx {
            model,
            vfx_spec,
            coordinate_system,
            loop_mode,
            duration_seconds,
            mark_start_seconds,
            ..
        } => {
            if coordinate_system != "gltf2" || !matches!(loop_mode.as_str(), "once" | "loop") {
                return Err(invalid(format!(
                    "{label} invalid vfx coordinateSystem or loop"
                )));
            }
            check_positive_finite(*duration_seconds, &format!("{label}.durationSeconds"))?;
            if !mark_start_seconds.is_finite() || *mark_start_seconds < 0. {
                return Err(invalid(format!("{label} invalid markStartSeconds")));
            }
            resolve_manifest_relative(owner, model)?;
            resolve_manifest_relative(owner, vfx_spec)?;
        }
        GameAssetEntry::World {
            id,
            files,
            meta,
            coordinate_system,
        } => {
            if coordinate_system != "gltf2" {
                return Err(invalid(format!("{label}.coordinateSystem must be 'gltf2'")));
            }
            let [record] = files.as_slice() else {
                return Err(invalid(format!("{label}.files must record meta alone")));
            };
            if record.path != *meta || !meta.ends_with("current.json") {
                return Err(invalid(format!(
                    "{label}.meta must be its recorded current.json"
                )));
            }
            let current = resolve_manifest_relative(owner, meta)?;
            let sha256 = record.sha256.clone();
            worlds.insert(
                id.clone(),
                AshfoxWorldEntry {
                    current,
                    sha256,
                    blocks: Default::default(),
                },
            );
        }
        GameAssetEntry::Sound {
            codec, variants, ..
        } => validate_sound_variants(owner, codec, variants, label)?,
    }
    Ok(())
}

fn check_state_links(assets: &[GameAssetEntry]) -> Result<PackBlocks, AshfoxManifestError> {
    let mut blocks = Vec::new();
    let mut bindings = HashMap::new();
    for a in assets {
        let kind = match a {
            GameAssetEntry::Sound { variants, .. }
                if variants.iter().all(|v| v["playback"]["kind"] == "oneshot") =>
            {
                StateCueKind::Sound
            }
            GameAssetEntry::Vfx { loop_mode, .. } if loop_mode == "once" => StateCueKind::Vfx,
            _ => continue,
        };
        bindings.insert(a.id().as_str(), kind);
    }
    for asset in assets {
        let GameAssetEntry::Model {
            states,
            colliders,
            block,
            model,
            ..
        } = asset
        else {
            continue;
        };
        if let Some(table) = states {
            if !table.valid() {
                return Err(invalid(format!("{} invalid held pose table", asset.id())));
            }
            for edge in &table.transitions {
                if let Some(cue) = edge
                    .cues
                    .iter()
                    .find(|c| bindings.get(c.name.as_str()) != Some(&c.kind))
                {
                    let pose = |code| &table.poses.iter().find(|p| p.code == code).unwrap().name;
                    let kind = match cue.kind {
                        StateCueKind::Sound => "sound",
                        StateCueKind::Vfx => "vfx",
                    };
                    return Err(invalid(format!(
                        "{} {} -> {}: unresolved one-shot {kind} {}",
                        asset.id(),
                        pose(edge.from),
                        pose(edge.to),
                        cue.name
                    )));
                }
            }
        }
        let required = states.is_some()
            || colliders
                .as_ref()
                .is_some_and(|c| matches!(c.profile, ColliderProfile::Block));
        if required != block.is_some() {
            return Err(invalid("Missing or unexpected block definition"));
        }
        if let Some(definition) = block {
            if !definition.valid(states.as_deref(), assets) {
                return Err(invalid("Invalid block definition"));
            }
            blocks.push(PackBlock {
                switch_bound: false,
                name: asset.id().as_str().to_owned(),
                model: model.clone(),
                definition: definition.clone(),
                states: states.clone(),
            });
        }
        for name in colliders
            .iter()
            .flat_map(|c| &c.spaces)
            .filter_map(|s| s.state.as_ref())
        {
            if !states
                .as_ref()
                .is_some_and(|t| t.poses.iter().any(|p| p.name == *name))
            {
                return Err(invalid("Unknown access state"));
            }
        }
    }
    Ok(blocks.into())
}

/// Decode and validate a game product relative to its manifest path.
pub fn parse_game_manifest(
    bytes: &[u8],
    owner: &AssetPath<'_>,
) -> Result<AshfoxGameManifest, AshfoxManifestError> {
    if owner.path().file_name().and_then(|n| n.to_str()) != Some("manifest.json") {
        return Err(invalid(format!(
            "AshfoxGameManifestLoader only accepts 'manifest.json', got '{}'",
            owner.path().display()
        )));
    }
    let wire: GameAssetsWire = serde_json::from_slice(bytes)?;
    if wire.format != GAME_ASSETS_FORMAT {
        return Err(invalid(format!(
            "manifest format must be '{GAME_ASSETS_FORMAT}', got '{}'",
            wire.format
        )));
    }
    if wire.version != GAME_ASSETS_VERSION {
        return Err(invalid(format!(
            "manifest version must be {GAME_ASSETS_VERSION}, got {}",
            wire.version
        )));
    }
    let shared_texture_paths = match wire.shared_textures {
        Some(ref list) => validate_files(owner, list, "sharedTextures")?,
        None => Vec::new(),
    };
    if let Some(ref atlas) = wire.sprite_atlas {
        atlas.validate_paths()?;
        let mut owned = wire
            .assets
            .iter()
            .flat_map(GameAssetEntry::files)
            .chain(wire.shared_textures.iter().flatten());
        if owned.any(|f| {
            f.path.eq_ignore_ascii_case(&atlas.image.path)
                || f.path.eq_ignore_ascii_case(&atlas.manifest.path)
        }) {
            return Err(invalid("conflicting sprite atlas file ownership"));
        }
        check_non_empty(&atlas.image.sha256, "spriteAtlas.image.sha256")?;
        check_non_empty(&atlas.manifest.sha256, "spriteAtlas.manifest.sha256")?;
        resolve_manifest_relative(owner, &atlas.image.path)?;
        resolve_manifest_relative(owner, &atlas.manifest.path)?;
    }
    for (record, path) in [
        (&wire.impacts, "impacts.json"),
        (&wire.ui_tokens, "ui/tokens.json"),
    ] {
        let Some(file) = record else { continue };
        if file.path != path
            || (path == "ui/tokens.json"
                && (wire.sprite_atlas.is_none()
                    || file.byte_length == 0
                    || file.byte_length > 9_007_199_254_740_991))
            || file.sha256.len() != 64
            || !file
                .sha256
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            || wire
                .assets
                .iter()
                .flat_map(GameAssetEntry::files)
                .chain(wire.shared_textures.iter().flatten())
                .any(|f| f.path.eq_ignore_ascii_case(&file.path))
        {
            return Err(invalid("invalid or conflicting sidecar file"));
        }
        resolve_manifest_relative(owner, &file.path)?;
    }
    if wire.assets.is_empty() {
        return Err(invalid("manifest.assets must be non-empty"));
    }
    let mut seen_ids = HashSet::new();
    let mut resolved_dependencies = HashMap::new();
    let mut worlds = HashMap::new();
    for (i, entry) in wire.assets.iter().enumerate() {
        let label = format!("assets[{i}]");
        let id = entry.id();
        if !seen_ids.insert(id.clone()) {
            return Err(invalid(format!("{label} duplicates asset id '{id}'")));
        }
        let deps = if let GameAssetEntry::Sprite {
            image: None,
            nine_slice,
            files,
            ..
        } = entry
        {
            if wire.sprite_atlas.is_none() || nine_slice.is_some() || !files.is_empty() {
                return Err(invalid("invalid atlas sprite"));
            }
            Vec::new()
        } else {
            validate_files(owner, entry.files(), &format!("{label}.files"))?
        };
        validate_entry(owner, entry, &label, &mut worlds)?;
        resolved_dependencies.insert(id.clone(), deps);
    }
    let blocks = check_state_links(&wire.assets)?;
    for entry in worlds.values_mut() {
        entry.blocks = blocks.clone();
    }
    Ok(AshfoxGameManifest {
        blocks,
        format: wire.format,
        version: wire.version,
        assets: wire.assets,
        impacts: wire.impacts,
        ui_tokens: wire.ui_tokens,
        shared_textures: wire.shared_textures.unwrap_or_default(),
        sprite_atlas: wire.sprite_atlas,
        shared_texture_paths,
        resolved_dependencies,
        worlds,
    })
}

fn switch_matches(bytes: &[u8], initial: u8) -> bool {
    let Some(header) = bytes.get(..20) else {
        return false;
    };
    let word = |i| u32::from_le_bytes(header[i..i + 4].try_into().unwrap()) as usize;
    if &header[..4] != b"glTF" || word(4) != 2 || word(8) != bytes.len() || &header[16..] != b"JSON"
    {
        return false;
    }
    let Some(json) = bytes[20..].get(..word(12)) else {
        return false;
    };
    let Ok(doc) = serde_json::from_slice::<Value>(json) else {
        return false;
    };
    let Some(anchors) = doc
        .pointer("/extras/ashfox/hooks/anchors")
        .and_then(Value::as_array)
    else {
        return false;
    };
    let mut lights = anchors.iter().filter(|a| a["schema"] == "std.toggle_light");
    lights
        .next()
        .is_some_and(|a| a["props"]["default_on"].as_bool() == Some(initial == 1))
        && lights.next().is_none()
}

async fn verified_model(
    context: &mut LoadContext<'_>,
    path: &AssetPath<'_>,
    record: &GameFileRecord,
) -> Result<Vec<u8>, AshfoxManifestError> {
    let bytes = context
        .read_asset_bytes(path.clone_owned())
        .await
        .map_err(|e| invalid(format!("{path}: {e}")))?;
    if bytes.len() as u64 != record.byte_length
        || super::sha256::sha256_hex(&bytes) != record.sha256
    {
        return Err(invalid(format!("{path}: model integrity")));
    }
    Ok(bytes)
}

#[cfg(feature = "client")]
async fn bind_effects(
    pack: &mut AshfoxGameManifest,
    context: &mut LoadContext<'_>,
) -> Result<(), AshfoxManifestError> {
    for entry in &mut pack.assets {
        let GameAssetEntry::Vfx {
            id,
            model,
            files,
            loaded,
            ..
        } = entry
        else {
            continue;
        };
        let i = files
            .iter()
            .position(|f| &f.path == model)
            .ok_or_else(|| invalid(format!("missing effect {model}")))?;
        let path = &pack.resolved_dependencies[id][i];
        let bytes = verified_model(context, path, &files[i]).await?;
        let normalized = crate::normalize_glb(&bytes, &path.to_string(), &Default::default())
            .map_err(|e| invalid(e.to_string()))?;
        let mut reader = bevy::asset::io::VecReader::new(normalized.bytes);
        let asset = context
            .load_builder()
            .load_value_from_reader::<bevy::gltf::Gltf>(path.clone_owned(), &mut reader)
            .await
            .map_err(|e| invalid(format!("{path}: {e}")))?;
        *loaded = context.add_loaded_labeled_asset(format!("effect/{}", id.as_str()), asset);
    }
    Ok(())
}

pub(super) async fn load_bound_pack(
    bytes: &[u8],
    owner: &AssetPath<'_>,
    context: &mut LoadContext<'_>,
) -> Result<AshfoxGameManifest, AshfoxManifestError> {
    let mut pack = parse_game_manifest(bytes, owner)?;
    #[cfg(feature = "client")]
    bind_effects(&mut pack, context).await?;
    if pack.blocks.iter().all(PackBlock::ready) {
        return Ok(pack);
    }
    let mut blocks = pack.blocks.to_vec();
    for block in blocks.iter_mut().filter(|b| !b.ready()) {
        let missing = || invalid(format!("invalid switch binding {}", block.name));
        let entry = pack
            .assets
            .iter()
            .find(|a| a.id().as_str() == block.name)
            .ok_or_else(missing)?;
        let path = pack.file(entry, &block.model).ok_or_else(missing)?;
        let file = entry
            .files()
            .iter()
            .find(|f| f.path == block.model)
            .ok_or_else(missing)?;
        let model = verified_model(context, &path, file).await?;
        if !switch_matches(&model, block.states.as_ref().unwrap().initial) {
            return Err(missing());
        }
        block.switch_bound = true;
    }
    pack.blocks = blocks.into();
    for entry in pack.worlds.values_mut() {
        entry.blocks = pack.blocks.clone();
    }
    Ok(pack)
}

/// Custom async [`AssetLoader`] for `manifest.json` (`ashfox-game-assets`).
///
/// Registers no bare `.json` extension so unrelated JSON files are never captured.
#[derive(Default, TypePath)]
pub struct AshfoxGameManifestLoader;

impl AssetLoader for AshfoxGameManifestLoader {
    type Asset = AshfoxGameManifest;
    type Settings = ();
    type Error = AshfoxManifestError;

    async fn load(
        &self,
        reader: &mut dyn Reader,
        _settings: &Self::Settings,
        load_context: &mut LoadContext<'_>,
    ) -> Result<Self::Asset, Self::Error> {
        let mut bytes = Vec::new();
        reader.read_to_end(&mut bytes).await?;
        load_bound_pack(&bytes, &load_context.path().clone_owned(), load_context).await
    }

    fn extensions(&self) -> &[&str] {
        &[]
    }
}
