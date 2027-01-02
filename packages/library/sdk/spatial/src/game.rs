use crate::{
    RegionalArchetypeFile, RegionalError, RegionalHeader, fail, glb, index::records::check_path,
    sha256_hex, verify_regional_bytes,
};
use serde::{Deserialize, Deserializer};
use std::collections::HashSet;
use std::sync::Arc;
pub fn present<'de, T: Deserialize<'de>, D: Deserializer<'de>>(
    d: D,
) -> std::result::Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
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
    #[serde(default, deserialize_with = "present")]
    pub state: Option<String>,
    /// Access clip.
    #[serde(default, deserialize_with = "present")]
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

    pub fn valid_list(spaces: &[Self]) -> bool {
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

use serde_json::Value;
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
impl StateCueKind {
    /// A loop cannot be bound as an edge-triggered cue.
    pub fn one_shot(variants: &[Value]) -> bool {
        !variants.is_empty() && variants.iter().all(|v| v["playback"]["kind"] == "oneshot")
    }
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
    fn valid(&self, states: Option<&ModelStates>, matches: impl Fn(usize, &str) -> bool) -> bool {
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
                || edge
                    .cues
                    .iter()
                    .zip(ids)
                    .any(|(c, &i)| !matches(i as usize, &c.name))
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
    pub definition: Arc<ModelBlock>,
    switch_bound: bool,
    /// Shared held endpoints.
    pub states: Option<Arc<ModelStates>>,
}
impl PackBlock {
    /// Resolve a model against the same ordered pack used by the compiler.
    fn resolve(
        name: &str,
        model: &str,
        profile: &ColliderProfile,
        definition: Option<&Arc<ModelBlock>>,
        states: Option<&Arc<ModelStates>>,
        matches: impl Fn(usize, &str) -> bool,
        bound: impl Fn(&StateCue) -> bool,
    ) -> Result<Option<Self>, RegionalError> {
        if states.is_some_and(|table| !table.valid()) {
            return fail(format!("{name} invalid held pose table"));
        }
        if let Some(table) = states {
            for edge in &table.transitions {
                if let Some(cue) = edge.cues.iter().find(|c| !bound(c)) {
                    let pose = |code| &table.poses.iter().find(|p| p.code == code).unwrap().name;
                    let kind = match cue.kind {
                        StateCueKind::Sound => "sound",
                        StateCueKind::Vfx => "vfx",
                    };
                    return fail(format!(
                        "{} {} -> {}: unresolved one-shot {kind} {}",
                        name,
                        pose(edge.from),
                        pose(edge.to),
                        cue.name
                    ));
                }
            }
        }
        let required = states.is_some() || matches!(profile, ColliderProfile::Block);
        if required != definition.is_some() {
            return fail("Missing or unexpected block definition");
        }
        let Some(definition) = definition else {
            return Ok(None);
        };
        if !definition.valid(states.map(Arc::as_ref), matches) {
            return fail("Invalid block definition");
        }
        Ok(Some(Self {
            name: name.to_owned(),
            model: model.to_owned(),
            definition: definition.clone(),
            states: states.cloned(),
            switch_bound: false,
        }))
    }
    fn bind_switch(&mut self, bytes: &[u8]) -> Result<(), RegionalError> {
        self.switch_bound = false;
        let (doc, _) = glb::parse_glb(bytes, glb::MAX_INPUT_BYTES, glb::MAX_JSON_BYTES)
            .map_err(|e| RegionalError::Invalid(format!("{} ({}): {e}", self.name, self.model)))?;
        if !self
            .states
            .as_ref()
            .is_some_and(|s| switch_matches(&doc, s.initial))
        {
            return fail(format!("invalid switch binding {}", self.name));
        }
        self.switch_bound = true;
        Ok(())
    }
    /// A bare state table cannot authorize a switch without the model's light hook.
    pub fn ready(&self) -> bool {
        self.states.as_ref().is_none_or(|s| !s.parts.is_empty()) || self.switch_bound
    }
}
/// Immutable block definitions shared by the worlds of a pack.
pub type PackBlocks = Arc<[PackBlock]>;

impl RegionalHeader {
    /// The blocks of a world: those of its packs and the variants its index defines.
    pub fn installed_blocks(&self, blocks: PackBlocks) -> Result<PackBlocks, RegionalError> {
        let mut all = blocks.to_vec();
        for archetype in &self.archetypes {
            let Some(proxy) = &archetype.proxy else {
                continue;
            };
            let base = blocks.iter().find(|b| b.name == proxy.block);
            let mut block = base.ok_or("variant of no block")?.clone();
            let mut definition = (*block.definition).clone();
            definition.boxes = proxy.boxes.repeat(definition.mask.count_ones() as usize);
            block.definition = Arc::new(definition);
            block.name.clone_from(&archetype.id);
            all.push(block);
        }
        Ok(all.into())
    }
}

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

fn switch_matches(doc: &Value, initial: u8) -> bool {
    let Some(anchors) = doc
        .pointer("/extras/ashfox/hooks/anchors")
        .and_then(Value::as_array)
    else {
        return false;
    };
    let mut lights = anchors
        .iter()
        .filter(|a| a["capability"]["kind"] == "ownership");
    lights
        .next()
        .is_some_and(|a| a["capability"]["initial"].as_bool() == Some(initial == 1))
        && lights.next().is_none()
}
/// Canonical `manifest.json` format discriminator (`gameManifest.ts`).
pub const GAME_ASSETS_FORMAT: &str = "ashfox-game-assets";
/// Canonical `manifest.json` schema version (`gameManifest.ts`).
pub const GAME_ASSETS_VERSION: u32 = 1;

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

/// The blocks one pack manifest defines, before any switch model is read.
pub struct PackManifest {
    files: Vec<GameFileRecord>,
    blocks: Vec<(PackBlock, GameFileRecord)>,
}
impl PackManifest {
    /// Apply the manifest rules that decide block definitions.
    pub fn read(bytes: &[u8]) -> Result<Self, RegionalError> {
        #[derive(Deserialize)]
        struct Manifest {
            format: String,
            version: u32,
            assets: Vec<Asset>,
        }
        #[derive(Deserialize)]
        struct Collision {
            profile: ColliderProfile,
            #[serde(default)]
            spaces: Vec<Space>,
        }
        #[derive(Deserialize)]
        struct Space {
            state: Option<String>,
        }
        #[derive(Deserialize)]
        struct Asset {
            id: String,
            kind: String,
            #[serde(rename = "loop")]
            loop_mode: Option<String>,
            #[serde(default)]
            variants: Vec<Value>,
            files: Vec<GameFileRecord>,
            colliders: Option<Collision>,
            model: Option<String>,
            block: Option<Arc<ModelBlock>>,
            states: Option<Arc<ModelStates>>,
        }
        let m: Manifest = serde_json::from_slice(bytes)?;
        if m.format != GAME_ASSETS_FORMAT || m.version != GAME_ASSETS_VERSION {
            return fail("invalid game manifest");
        }
        let mut ids = std::collections::HashMap::new();
        for asset in &m.assets {
            if asset.id.is_empty() || ids.insert(asset.id.as_str(), asset).is_some() {
                return fail("invalid asset id");
            }
        }
        let mut blocks = Vec::new();
        for asset in &m.assets {
            if asset.kind != "model" {
                if asset.block.is_some() || asset.states.is_some() {
                    return fail("unexpected block on non-model");
                }
                continue;
            }
            let model = asset.model.as_deref().ok_or("missing block model")?;
            let file = asset.files.iter().find(|file| file.path == model);
            let file = file.ok_or("missing model file")?;
            let colliders = asset.colliders.as_ref().ok_or("missing model colliders")?;
            let block = PackBlock::resolve(
                &asset.id,
                model,
                &colliders.profile,
                asset.block.as_ref(),
                asset.states.as_ref(),
                |i, n| m.assets.get(i).is_some_and(|a| a.id == n),
                |cue| {
                    ids.get(cue.name.as_str()).is_some_and(|a| match cue.kind {
                        StateCueKind::Sound => {
                            a.kind == "sound" && StateCueKind::one_shot(&a.variants)
                        }
                        StateCueKind::Vfx => {
                            a.kind == "vfx" && a.loop_mode.as_deref() == Some("once")
                        }
                    })
                },
            )?;
            let states = asset.states.as_ref();
            if colliders
                .spaces
                .iter()
                .filter_map(|s| s.state.as_ref())
                .any(|name| !states.is_some_and(|t| t.poses.iter().any(|p| p.name == *name)))
            {
                return fail("Unknown access state");
            }
            blocks.extend(block.map(|block| (block, file.clone())));
        }
        Ok(Self {
            files: m.assets.into_iter().flat_map(|a| a.files).collect(),
            blocks,
        })
    }
    /// The definitions so far. A switch stays unready until its model is bound.
    pub fn blocks(&self) -> PackBlocks {
        self.blocks.iter().map(|(block, _)| block.clone()).collect()
    }
    /// The model file of the next switch to bind.
    pub fn pending(&self) -> Option<&GameFileRecord> {
        let next = self.blocks.iter().find(|(block, _)| !block.ready());
        next.map(|(_, file)| file)
    }
    /// Check and bind the bytes of the [`Self::pending`] file.
    pub fn bind(&mut self, data: &[u8]) -> Result<(), RegionalError> {
        let next = self.blocks.iter_mut().find(|(block, _)| !block.ready());
        let (block, file) = next.ok_or("no switch to bind")?;
        if data.len() as u64 != file.byte_length || sha256_hex(data) != file.sha256 {
            let reason = format!("{}: model integrity", file.path);
            return Err(RegionalError::Stale(reason));
        }
        block.bind_switch(data)
    }
}

impl RegionalHeader {
    /// The pack blocks of this world with every switch bound, empty without a game
    /// manifest. `read` returns the whole bytes of the file it is given; only the
    /// manifest and the switch models are asked for.
    pub async fn read_blocks<F: Future<Output = Result<Vec<u8>, RegionalError>>>(
        &self,
        mut read: impl FnMut(RegionalArchetypeFile) -> F,
    ) -> Result<PackBlocks, RegionalError> {
        let Some(file) = self.game_manifest()? else {
            return Ok(Arc::default());
        };
        check_path(&file.path)?;
        let data = read(file.clone()).await?;
        if data.len() as u64 != file.bytes {
            return fail(format!("{}: incorrect file length", file.path));
        }
        verify_regional_bytes(&data, &file.sha256, &file.path)?;
        let mut manifest = PackManifest::read(&data)?;
        self.verify_pack_files(manifest.files.iter())?;
        let files = || self.archetypes.iter().flat_map(|a| &a.files);
        while let Some(record) = manifest.pending() {
            let path = format!("game-assets/{}", record.path);
            let file = files()
                .find(|f| f.path == path)
                .ok_or("missing switch model")?;
            check_path(&file.path)?;
            manifest.bind(&read(file.clone()).await?)?;
        }
        Ok(manifest.blocks())
    }
    /// A bound manifest must name the exact files in this generation.
    fn verify_pack_files<'a>(
        &self,
        records: impl Iterator<Item = &'a GameFileRecord>,
    ) -> Result<(), RegionalError> {
        let files = self
            .archetypes
            .iter()
            .flat_map(|a| &a.files)
            .map(|file| (file.path.as_str(), file))
            .collect::<std::collections::HashMap<_, _>>();
        for record in records {
            let path = format!("game-assets/{}", record.path);
            if files.get(path.as_str()).is_none_or(|file| {
                file.bytes != record.byte_length
                    || file.sha256.strip_prefix("sha256:") != Some(&record.sha256)
            }) {
                return fail(format!("invalid regional game file {path}"));
            }
        }
        Ok(())
    }
}
