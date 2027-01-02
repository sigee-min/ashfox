//! Bounded eager load for hosts with no streaming scheduler.
use crate::{
    spatial::*,
    voxels::{Cover, Input, Instances, Resident, VoxelRead},
    *,
};
use std::{
    cell::{Cell, RefCell},
    io,
};

impl From<String> for RegionalError {
    fn from(s: String) -> Self {
        Self::Invalid(s)
    }
}
impl From<&str> for RegionalError {
    fn from(s: &str) -> Self {
        Self::Invalid(s.into())
    }
}

/// An exact read into caller-sized storage. Return the length of the entire
/// physical file. Paths are relative to the directory containing current.json.
pub trait RangeSource {
    fn read(&mut self, path: &str, offset: u64, out: &mut [u8]) -> io::Result<u64>;
}

struct Reader<'a> {
    source: RefCell<&'a mut dyn RangeSource>,
    generation: &'a str,
    remaining: Cell<u64>,
    blocks: PackBlocks,
}
impl Reader<'_> {
    fn bytes(
        &self,
        path: &str,
        size: u64,
        offset: u64,
        length: u64,
    ) -> Result<Vec<u8>, RegionalError> {
        index::records::check_path(path)?;
        if offset > size || length > size - offset {
            return fail("invalid file range");
        }
        self.remaining.set(
            self.remaining
                .get()
                .checked_sub(length)
                .ok_or(RegionalError::Budget)?,
        );
        let length = usize::try_from(length).map_err(|_| RegionalError::Budget)?;
        let mut out = Vec::new();
        out.try_reserve_exact(length)
            .map_err(|_| RegionalError::Budget)?;
        out.resize(length, 0);
        let path = format!("generations/{}/{path}", self.generation);
        let actual = self
            .source
            .borrow_mut()
            .read(&path, offset, &mut out)
            .map_err(|e| RegionalError::Unavailable(format!("{path}: {e}")))?;
        if actual != size {
            return fail(format!("{path}: incorrect file length"));
        }
        Ok(out)
    }
    fn file(&self, path: &str, size: u64, hash: &str) -> Result<Vec<u8>, RegionalError> {
        let data = self.bytes(path, size, 0, size)?;
        verify_regional_bytes(&data, hash, path)?;
        Ok(data)
    }
    fn index(&self, dir: &RegionalDirectory) -> Result<RegionalIndex, RegionalError> {
        let size = dir.pages.last().ok_or("missing index pages")?.range().end;
        let bytes = if let (Some(parts), Some(step)) = (&dir.index_parts, dir.part_bytes) {
            let mut bytes = Vec::new();
            for (i, hash) in parts.iter().enumerate() {
                let len = step.min(size - bytes.len());
                bytes.extend(self.file(
                    &format!("{REGIONAL_INDEX_FILE}.part-{i:03}.bin"),
                    len as u64,
                    hash,
                )?);
            }
            bytes
        } else {
            self.bytes(REGIONAL_INDEX_FILE, size as u64, 0, size as u64)?
        };
        dir.decode(&bytes)
    }
}
impl Delivery for &Reader<'_> {
    type Failure = RegionalError;
    fn generation(&self) -> &str {
        self.generation
    }
    fn blocks(&self) -> PackBlocks {
        self.blocks.clone()
    }
    async fn sections(
        &self,
        tile: &RegionalTileRecord,
        names: &[&str],
    ) -> Result<RegionalSections, RegionalError> {
        let (offset, length) = section_span(tile, names);
        let bytes = self.bytes(&tile.pack.path, tile.pack.bytes, offset, length)?;
        RegionalSections::verify(Arc::new(bytes), tile, names)
    }
    async fn read_pack(
        &self,
        file: &RegionalFileRef,
        ranges: &[&RegionalRange],
    ) -> Result<Vec<Arc<Vec<u8>>>, RegionalError> {
        ranges
            .iter()
            .map(|r| {
                let bytes = self.bytes(&file.path, file.bytes, r.offset, r.length)?;
                verify_regional_bytes(&bytes, &r.sha256, &file.path)?;
                Ok(Arc::new(bytes))
            })
            .collect()
    }
}

impl RegionalHeader {
    pub fn game_manifest(&self) -> Result<Option<&RegionalArchetypeFile>, RegionalError> {
        let mut iter = self
            .archetypes
            .iter()
            .flat_map(|a| &a.files)
            .filter(|f| f.role == "game-assets/manifest.json");
        let first = iter.next();
        if first.is_some_and(|f| f.path != f.role) || iter.next().is_some() {
            return fail("ambiguous regional game manifest");
        }
        Ok(first)
    }
}

/// One verified generation. Queries borrow immutable cells and contact trees.
pub struct RegionalSnapshot {
    world: SpatialWorld,
    voxels: VoxelRead,
    placements: BTreeMap<String, Frame>,
    loaded: u64,
}
impl RegionalSnapshot {
    /// World queries in absolute metres.
    pub fn spatial(&self) -> &SpatialWorld {
        &self.world
    }
    /// Shared cell tables in blocks. World::commit returns an independent revision.
    pub fn voxels(&self) -> &VoxelRead {
        &self.voxels
    }
    /// Authored placement roots in absolute metres, keyed by placement ID.
    pub fn placements(&self) -> &BTreeMap<String, Frame> {
        &self.placements
    }
    /// Resolve an authored placement for a static or sampled support.
    pub fn support(&self, id: &str) -> Result<SupportSample<'_>, RegionalError> {
        let (id, &frame) = self
            .placements
            .get_key_value(id)
            .ok_or_else(|| RegionalError::Unavailable(id.into()))?;
        Ok(SupportSample {
            revision: self.world.revision(),
            id,
            frame,
        })
    }
    /// Bytes requested from the source, excluding the supplied descriptor.
    pub fn loaded_bytes(&self) -> u64 {
        self.loaded
    }
    /// Start a new host-defined work interval.
    pub fn next_frame(&mut self) -> SpatialAllowance {
        self.world.next_frame()
    }
}

/// Open every finest leaf of a compiler generation. The host supplies its epoch
/// and a cumulative byte allowance. No partial snapshot is returned on failure.
pub async fn open(
    pointer: &[u8],
    source: &mut dyn RangeSource,
    epoch: u64,
    max_bytes: u64,
) -> Result<RegionalSnapshot, RegionalError> {
    let dir = RegionalDirectory::open_index(pointer)?;
    let mut reader = Reader {
        source: RefCell::new(source),
        generation: &dir.generation,
        remaining: Cell::new(max_bytes),
        blocks: Arc::default(),
    };
    let index = Arc::new(reader.index(&dir)?);
    let h = &index.header;
    let scene = reader.file(&h.scene.path, h.scene.bytes, &h.scene.sha256)?;
    let revision = RegionalRevision {
        world: scene_id(&scene)?,
        base_digest: dir.generation.clone(),
        generation: epoch,
        revision: 0,
    };
    let blocks = h
        .read_blocks(|f| std::future::ready(reader.bytes(&f.path, f.bytes, 0, f.bytes)))
        .await?;
    reader.blocks = h.installed_blocks(blocks)?;
    let frames = Instances::read(&reader, index.clone()).await?;
    let mut rows = BTreeMap::new();
    let mut terrain = BTreeMap::new();
    let mut bodies = BTreeMap::new();
    for (&key, tile) in index.tiles.iter().filter(|(k, _)| h.bounds.contains(**k)) {
        if tile.voxels.is_none() {
            return fail("missing voxel directory");
        }
        let sections = (&reader).sections(tile, &["placements", "spatial"]).await?;
        let list = tile.read_placements(&sections, h)?;
        for p in &list {
            if let std::collections::btree_map::Entry::Vacant(e) = bodies.entry(p.archetype) {
                let a = &h.archetypes[p.archetype];
                let file = a.spatial_file()?;
                e.insert(read_structure(
                    &reader.file(&file.path, file.bytes, &file.sha256)?,
                    a.voxels.is_some(),
                )?);
            }
        }
        rows.insert(key.chunk_key(&revision.world), list);
        terrain.insert(key, read_terrain(&sections, true, None)?);
    }
    let b = h.bounds;
    let count = u64::from(b.max_tx.abs_diff(b.min_tx)) * u64::from(b.max_tz.abs_diff(b.min_tz));
    if terrain.is_empty() || terrain.len() as u64 != count {
        return fail("incomplete spatial coverage");
    }
    let cover = Cover {
        pins: terrain.keys().copied().collect(),
        structures: frames
            .0
            .keys()
            .map(|&id| (id, Default::default()))
            .collect(),
        ..Default::default()
    };
    let input = Input::prepare(
        &reader,
        index.clone(),
        revision.clone(),
        cover,
        frames,
        None,
    )
    .await?;
    let cells = Arc::new(
        Resident::open(input, h, None).map_err(|e| format!("invalid brick product: {e:?}"))?,
    );
    let (mut world, _) = SpatialWorld::new(
        revision.clone(),
        h.block_meters,
        h.tile_blocks,
        Default::default(),
        h.authored_layers.clone(),
    )?;
    world.bind_voxels(cells.pin());
    let mut placements = BTreeMap::new();
    for (key, body) in terrain {
        let items = spatial_leaf(
            &revision,
            key,
            h,
            &body,
            |k| rows.get(k).map(Vec::as_slice),
            |i| bodies.get(&i),
        )
        .ok_or("incomplete spatial leaf")?;
        for item in items.iter().skip(1) {
            placements.insert(item.id.clone(), item.root);
        }
        let ticket = world.request(key);
        if !world.publish(ticket.prepare(&items)) {
            return fail("invalid spatial ticket");
        }
    }
    Ok(RegionalSnapshot {
        world,
        voxels: VoxelRead::capture(cells.live.load_full(), h.block_meters),
        placements,
        loaded: max_bytes - reader.remaining.get(),
    })
}
