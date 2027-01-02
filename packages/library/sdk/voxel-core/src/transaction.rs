use crate::snapshot::{Charge, Lease, Patch, Pool};
use crate::*;
use alloc::{
    collections::{BTreeMap, BTreeSet},
    vec::Vec,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Revision<'a> {
    pub world: &'a str,
    pub digest: &'a str,
    pub generation: u64,
    pub revision: u64,
}
#[derive(Clone, Copy)]
pub struct Command<'a> {
    pub expected: Revision<'a>,
    pub sequence: u64,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Edit {
    pub cell: Cell,
    pub before: u16,
    pub after: u16,
}
#[derive(Clone, Copy)]
pub struct Block<'a> {
    pub(crate) name: &'a str,
    pub(crate) palette: Option<&'a Palette>,
    pub(crate) state: u16,
    pub(crate) mask: u32,
    pub(crate) boxes: &'a [[f64; 6]],
    #[cfg(feature = "projection")]
    pub(crate) light: Light,
    pub(crate) surface: Surface,
    #[cfg(feature = "projection")]
    pub(crate) halves: u8,
    pub(crate) openings: u8,
    pub(crate) navigation: u8,
}

impl<'a> Block<'a> {
    /// The packed facing and state for a custom variant.
    pub fn pose(&self) -> Option<u8> {
        self.palette.is_none().then_some(self.state as u8)
    }
    /// Resolve the two external table references once at generation link time.
    pub fn link(
        name: &'a str,
        palette: &'a Palette,
        state: u16,
        collision: &[u32],
        transmission: &[Light],
        [openings, navigation]: [u8; 2],
    ) -> Result<Self, Error> {
        let row = palette.state(state).ok_or(Error::Palette)?;
        let mask = *collision
            .get(row.collision as usize)
            .ok_or(Error::Palette)?;
        let light = *transmission
            .get(row.transmission as usize)
            .ok_or(Error::Palette)?;
        Self::resolved(
            name,
            palette,
            state,
            mask,
            light,
            [openings, navigation],
            Surface::default(),
        )
    }
    /// A product linker can resolve each row directly when emitters share opacity.
    pub fn resolved(
        name: &'a str,
        palette: &'a Palette,
        state: u16,
        mask: u32,
        light: Light,
        [openings, navigation]: [u8; 2],
        surface: Surface,
    ) -> Result<Self, Error> {
        let shape = palette.state(state).ok_or(Error::Palette)?;
        if palette.crossed(shape)
            && (mask != 0
                || light.loss != 1
                || surface.flags != 0
                || openings != 63
                || navigation != 63)
        {
            return Err(Error::Palette);
        }
        if shape.boxes().is_empty() {
            return Err(Error::Palette);
        }
        #[cfg(feature = "projection")]
        let mut halves = 0;
        #[cfg(feature = "projection")]
        for b in shape.boxes() {
            let low = fraction(palette, b.low[1]);
            let high = fraction(palette, b.high[1]);
            halves |= u8::from((low..high).contains(&0.25))
                | (u8::from((low..high).contains(&0.75)) << 1);
        }
        if name.is_empty()
            || name.len() > 1024
            || surface.flags > 127
            || !surface.albedo.iter().all(|c| c.is_finite())
            || light.loss == 0
            || openings > 63
            || navigation > 63
        {
            return Err(Error::Invalid);
        }
        Ok(Self {
            name,
            palette: Some(palette),
            state,
            mask,
            boxes: &[],
            surface,
            #[cfg(feature = "projection")]
            halves: if palette.crossed(shape) { 0 } else { halves },
            #[cfg(feature = "projection")]
            light,
            openings,
            navigation,
        })
    }

    /// Link each legal pose once. All four facings share the same proxy slice.
    pub fn custom(
        name: &'a str,
        codes: u16,
        boxes: &'a [[f64; 6]],
    ) -> Result<impl Iterator<Item = Self> + 'a, Error> {
        let count = codes.count_ones() as usize;
        if name.is_empty() || name.len() > 1024 || count == 0 || !boxes.len().is_multiple_of(count)
        {
            return Err(Error::Palette);
        }
        let model = Self {
            name,
            palette: None,
            state: 0,
            mask: 1,
            boxes: &[],
            #[cfg(feature = "projection")]
            light: Light {
                emission: 0,
                loss: 1,
            },
            surface: Surface::default(),
            #[cfg(feature = "projection")]
            halves: 0,
            openings: 0,
            navigation: 0,
        }
        .with_boxes(boxes)?;
        let width = boxes.len() / count;
        Ok((0..16)
            .filter(move |i| codes & (1 << i) != 0)
            .enumerate()
            .flat_map(move |(pose, code)| {
                let boxes = &boxes[pose * width..][..width];
                (0..4).map(move |turn| {
                    let mut b = Self {
                        state: code * 4 + turn,
                        boxes,
                        ..model
                    };
                    let mut ports = 63;
                    for i in 0..boxes.len() {
                        let bounds = b.bounds(i).unwrap();
                        for axis in 0..3 {
                            if (0..3)
                                .filter(|&a| a != axis)
                                .all(|a| bounds.min[a] <= 0.5 && bounds.max[a] >= 0.5)
                            {
                                if bounds.min[axis] <= 0.5 && bounds.max[axis] > 0. {
                                    ports &= !(1 << (axis * 2));
                                }
                                if bounds.max[axis] >= 0.5 && bounds.min[axis] < 1. {
                                    ports &= !(2 << (axis * 2));
                                }
                            }
                        }
                    }
                    b.openings = ports;
                    b.navigation = ports;
                    b
                })
            }))
    }

    fn extend_reach(&self, reach: &mut Bounds) {
        for index in 0..self.boxes.len() {
            let b = self.bounds(index).unwrap();
            for i in 0..3 {
                reach.min[i] = reach.min[i].min(b.min[i]);
                reach.max[i] = reach.max[i].max(b.max[i] - 1.);
            }
        }
    }

    pub fn with_boxes(mut self, boxes: &'a [[f64; 6]]) -> Result<Self, Error> {
        if self.palette.is_none() && !self.boxes.is_empty()
            || !boxes.is_empty()
                && (self.mask == 0
                    || self.surface.flags & 32 != 0
                    || boxes.iter().any(|b| {
                        !(0..3).all(|i| b[i].is_finite() && b[i + 3].is_finite() && b[i] < b[i + 3])
                    }))
        {
            return Err(Error::Palette);
        }
        self.boxes = boxes;
        Ok(self)
    }
}
#[derive(Clone, Copy)]
pub struct Tile<'a> {
    pub key: [i32; 3],
    pub placement: Placement,
    /// Halo data participates in queries and lighting but owns no draw.
    pub demand: Demand,
    pub base: Option<&'a [u16; CELLS]>,
    pub lighting: Lighting<'a>,
}
#[derive(Clone, Copy)]
pub struct Budget {
    /// Includes both covers during a handoff. Transaction scratch is separate.
    pub resident: usize,
    pub pages: usize,
    /// Shared by live and pending meshes. Only actual records are charged.
    pub records: usize,
    pub edits: usize,
    pub steps: usize,
}
/// One verified leaf, including leaves with no occupied bricks.
#[derive(Clone, Copy)]
pub struct GroundLeaf {
    pub at: [i32; 2],
    pub side: i32,
    pub demand: Demand,
}

pub(crate) fn adjacent(mut p: Cell, d: usize) -> Result<Cell, Error> {
    let v = &mut p.1[d / 2];
    *v = v
        .checked_add(if d.is_multiple_of(2) { -1 } else { 1 })
        .ok_or(Error::Coordinate)?;
    Ok(p)
}

// World-space brick columns, including the fractional Y translation of each
// placement. Keys are independent of draw ownership and directory order.
#[derive(Default)]
pub(crate) struct Occluders {
    pub(crate) placed: BTreeMap<[i32; 2], Vec<usize>>,
    /// Every placement but the terrain, in frame order, with the lowest and highest
    /// `[x, z]` column of `placed` that lists one of its bricks.
    pub(crate) spans: Vec<(Placement, [[i32; 2]; 2])>,
    placement_bytes: usize,
    pub(crate) decks: BTreeMap<[i32; 2], [i32; 2]>,
}
impl Occluders {
    pub(crate) fn index(tiles: &[Tile]) -> Result<Self, Error> {
        let mut result = Self::default();
        for (i, t) in tiles.iter().enumerate() {
            if t.placement.id == 0 {
                continue;
            }
            let [x, _, z] = t.placement.world_cell(t.key.map(|v| v * 16))?;
            let [u, _, w] = t.placement.world_cell(t.key.map(|v| v * 16 + 15))?;
            let low = [x.min(u) >> 4, z.min(w) >> 4];
            let high = [x.max(u) >> 4, z.max(w) >> 4];
            match result.spans.last_mut() {
                Some((p, [a, b])) if p.id == t.placement.id => {
                    *a = [a[0].min(low[0]), a[1].min(low[1])];
                    *b = [b[0].max(high[0]), b[1].max(high[1])];
                }
                _ => result.spans.push((t.placement, [low, high])),
            }
            for bx in low[0]..=high[0] {
                for bz in low[1]..=high[1] {
                    result.placed.entry([bx, bz]).or_default().push(i);
                }
            }
        }
        result.placement_bytes = result
            .placed
            .values()
            .map(|v| 32 + v.capacity() * size_of::<usize>())
            .sum::<usize>()
            + result.spans.capacity() * size_of::<(Placement, [[i32; 2]; 2])>();
        Ok(result)
    }
    fn bytes(&self) -> usize {
        size_of::<Self>() + self.decks.len() * 16 + self.placement_bytes
    }
}

#[derive(Clone)]
pub struct Directory<'a> {
    /// Extra cell reach for boxes crossing their owner's boundary.
    pub(crate) overhang: Bounds,
    terrain_base: Bounds,
    pub(crate) fence: f64,
    pub(crate) blocks: &'a [Block<'a>],
    pub(crate) definitions: Vec<u16>,
    pub(crate) frames: Vec<Placement>,
    pub(crate) occluders: Arc<Occluders>,
    pub(crate) tiles: Vec<Tile<'a>>,
    pub(crate) baked: usize,
    // Indexed by X,Z,Y for vertical successor queries independent of empty height.
    pub(crate) terrain: BTreeMap<[i32; 3], Option<usize>>,
    pub(crate) leaves: Vec<GroundLeaf>,

    cover: Arc<Charge>,
    slots: Vec<u32>,
    model_counts: Vec<u16>,
    resident: usize,
}
#[derive(Clone)]
struct Cells {
    ids: [u16; CELLS],
    models: u16,
    changed: u16,
}
type Shard = Arc<[Option<Arc<Cells>>; SHARD]>;
pub struct World<'a> {
    pub(crate) directory: Arc<Directory<'a>>,
    pub(crate) budget: Budget,
    revision: Revision<'a>,
    pub(crate) cut: u64,
    pub(crate) patch: Patch,
    pub(crate) terrain_reach: Bounds,
    models: Arc<BTreeMap<u16, usize>>,
    grids: Vec<Shard>,
    detached: usize,
    lease: Lease,
}
impl<'a> core::ops::Deref for World<'a> {
    type Target = Directory<'a>;
    fn deref(&self) -> &Self::Target {
        &self.directory
    }
}
impl<'a> Directory<'a> {
    /// Edits preserve a cover. Reloading it invalidates jobs even at the same edit ordinal.
    pub fn same_cover(&self, other: &Directory<'_>) -> bool {
        Arc::ptr_eq(&self.cover, &other.cover)
    }

    /// Includes holes so live draw ordinals stay stable through retirement.
    pub fn tile_count(&self) -> usize {
        self.tiles.len()
    }
    pub fn tile(&self, i: usize) -> Option<&Tile<'a>> {
        self.tiles.get(i).filter(|t| t.base.is_some())
    }
    pub(crate) fn lookup(&self, key: Cell) -> Result<Option<usize>, Error> {
        if let Cell(0, [x, y, z]) = key
            && let Some(&i) = self.terrain.get(&[x, z, y])
        {
            let i = i.ok_or(Error::Unavailable)?;
            return self.tiles[i]
                .base
                .map(|_| Some(i))
                .ok_or(Error::Unavailable);
        }
        match self.tiles[..self.baked].binary_search_by_key(&key, |t| t.index()) {
            Ok(i) if self.tiles[i].base.is_none() => Err(Error::Unavailable),
            Ok(i) => Ok(Some(i)),
            Err(_) => Ok(None),
        }
    }
    pub(crate) fn air_owner(&self, key: Cell) -> Option<Demand> {
        let Cell(0, [x, _, z]) = key else { return None };
        let side = self.leaves.first()?.side / 16;
        let at = [x.div_euclid(side), z.div_euclid(side)];
        let i = self.leaves.binary_search_by_key(&at, |l| l.at).ok()?;
        Some(self.leaves[i].demand)
    }

    pub fn resident(&self) -> usize {
        self.resident
    }
    fn insert(&mut self, key: Cell, demand: Demand) -> Result<usize, Error> {
        let i = self.tiles[self.baked..]
            .iter()
            .position(|t| t.base.is_none())
            .map_or(self.tiles.len(), |n| n + self.baked);
        self.insert_at(key, demand, i)?;
        Ok(i)
    }
    pub(crate) fn insert_at(&mut self, key: Cell, demand: Demand, i: usize) -> Result<(), Error> {
        let [x, y, z] = key.1;
        y.checked_mul(32).ok_or(Error::Coordinate)?;
        let tile = Tile {
            key: key.1,
            placement: self.frame(0)?,
            demand,
            base: Some(&[0; CELLS]),
            lighting: Lighting::Ground(&[0, 0]),
        };
        if i >= self.tiles.len() {
            self.tiles.resize(
                i + 1,
                Tile {
                    base: None,
                    demand: Demand::Absent,
                    ..tile
                },
            );
            self.slots.resize(i + 1, u32::MAX);
            self.model_counts.resize(i + 1, 0);
        }
        self.tiles[i] = tile;
        self.slots[i] = self.resident as u32;
        self.resident += 1;
        self.terrain.insert([x, z, y], Some(i));
        Ok(())
    }
    pub(crate) fn release(&mut self, i: usize) {
        let [x, y, z] = self.tiles[i].key;
        self.terrain.remove(&[x, z, y]);
        self.tiles[i].base = None;
        self.tiles[i].demand = Demand::Absent;
        self.resident -= 1;
        let slot = core::mem::replace(&mut self.slots[i], u32::MAX);
        if slot as usize != self.resident {
            let moved = self
                .slots
                .iter_mut()
                .find(|s| **s as usize == self.resident)
                .unwrap();
            *moved = slot;
        }
    }
    pub(crate) fn slot(&self, i: usize) -> usize {
        self.slots[i] as usize
    }
}
/// Cell reads over one borrowed world. Consecutive cells of a brick resolve it once.
pub(crate) struct Reader<'w, 'a> {
    world: &'w World<'a>,
    last: Option<(Cell, Resolved<'w>)>,
}
/// Known empty bricks are `None`. Unavailable bricks keep their error.
type Resolved<'w> = Result<Option<&'w [u16; CELLS]>, Error>;
impl Reader<'_, '_> {
    pub(crate) fn cell(&mut self, p: Cell) -> Result<u16, Error> {
        let (key, j) = p.address();
        let ids = match self.last {
            Some((last, ids)) if last == key => ids,
            _ => {
                let ids = self.world.lookup(key).map(|i| i.map(|i| self.world.ids(i)));
                self.last = Some((key, ids));
                ids
            }
        };
        Ok(ids?.map_or(0, |ids| ids[j]))
    }
}
const SHARD: usize = 64;
const SHARD_BYTES: usize = SHARD * size_of::<usize>() + 64;
const GRID_BYTES: usize = size_of::<Cells>() + 16;
impl<'a> World<'a> {
    pub fn open(
        revision: Revision<'a>,
        blocks: &'a [Block<'a>],
        tiles: &[Tile<'a>],
        budget: Budget,
    ) -> Result<Self, Error> {
        Self::limited(revision, blocks, tiles, budget, Limits::default())
    }
    pub fn limited(
        revision: Revision<'a>,
        blocks: &'a [Block<'a>],
        tiles: &[Tile<'a>],
        budget: Budget,
        limits: Limits,
    ) -> Result<Self, Error> {
        Self::build(
            revision,
            blocks,
            tiles,
            budget,
            Pool::new(limits).reserve(0)?,
        )
    }
    /// Link a replacement cover under the same generation's live storage ceiling.
    pub fn reopen<'b>(
        &self,
        revision: Revision<'b>,
        blocks: &'b [Block<'b>],
        tiles: &[Tile<'b>],
        budget: Budget,
    ) -> Result<World<'b>, Error> {
        if revision != self.revision {
            return Err(Error::Stale);
        }
        World::build(revision, blocks, tiles, budget, self.lease.reserve(0)?)
    }
    fn build(
        revision: Revision<'a>,
        blocks: &'a [Block<'a>],
        tiles: &[Tile<'a>],
        budget: Budget,
        mut lease: Lease,
    ) -> Result<Self, Error> {
        if revision.revision >= 1 << 53
            || revision.world.is_empty()
            || revision.digest.is_empty()
            || blocks.len() > u16::MAX as usize
            || blocks.windows(2).any(|w| w[0].name > w[1].name)
            || tiles.windows(2).any(|w| w[0].index() >= w[1].index())
            || tiles
                .iter()
                .any(|t| t.key.iter().any(|k| k.checked_mul(16).is_none()))
        {
            return Err(Error::Invalid);
        }
        let mut definitions = Vec::new();
        for (i, b) in blocks.iter().enumerate() {
            if i == 0 || blocks[i - 1].name != b.name {
                definitions.push(i as u16);
            } else if b.palette.is_none() != blocks[i - 1].palette.is_none()
                || b.palette.is_none() && blocks[i - 1].state >= b.state
            {
                return Err(Error::Palette);
            }
        }
        let count = tiles.iter().filter(|t| t.base.is_some()).count();
        if count > budget.resident || count >= u32::MAX as usize {
            return Err(Error::Capacity);
        }

        lease.resize(tiles.len().saturating_mul(size_of::<Tile>() + 128))?;
        let mut slots = Vec::with_capacity(tiles.len());
        let mut model_counts = Vec::with_capacity(tiles.len());
        let mut resident = 0;
        let mut terrain_base = Bounds {
            min: [0.; 3],
            max: [0.; 3],
        };
        let mut frames: Vec<Placement> = Vec::new();
        for tile in tiles {
            for end in [0, 15] {
                tile.placement.world_cell(tile.key.map(|k| k * 16 + end))?;
            }
            if let Some(last) = frames.last()
                && last.id == tile.placement.id
            {
                if last.yaw() != tile.placement.yaw()
                    || last.translation != tile.placement.translation
                {
                    return Err(Error::Invalid);
                }
            } else {
                frames.push(tile.placement);
            }
            let mut models = 0;
            if let Some(ids) = tile.base {
                for &id in ids {
                    if id != 0 {
                        let block = blocks.get(id as usize - 1).ok_or(Error::Palette)?;
                        models += u16::from(block.palette.is_none());
                        if tile.placement.id == 0 && block.palette.is_none() {
                            block.extend_reach(&mut terrain_base);
                        }
                    }
                }
                slots.push(resident as u32);
                resident += 1;
            } else {
                slots.push(u32::MAX);
            }
            model_counts.push(models);
        }
        let mut overhang = terrain_base;
        for block in blocks {
            block.extend_reach(&mut overhang);
            if block.palette.is_some() {
                block.extend_reach(&mut terrain_base);
            }
        }

        let directory = Arc::new(Directory {
            cover: lease.cover(),
            slots,
            model_counts,
            resident,
            overhang,
            terrain_base,
            fence: if blocks.iter().any(|b| b.surface.flags & 32 != 0) {
                0.5
            } else {
                0.
            },
            frames,
            occluders: Arc::new(Occluders::index(tiles)?),
            blocks,
            definitions,
            tiles: tiles.to_vec(),
            baked: tiles.len(),
            terrain: tiles
                .iter()
                .enumerate()
                .filter(|(_, t)| t.placement.id == 0)
                .map(|(i, t)| {
                    let [x, y, z] = t.key;
                    ([x, z, y], Some(i))
                })
                .collect(),
            leaves: Vec::new(),
        });
        let mut world = Self {
            directory,
            revision,
            cut: revision.revision,
            budget,
            lease,
            terrain_reach: terrain_base,
            models: Arc::default(),
            grids: Vec::new(),
            detached: 0,
            patch: Patch::default(),
        };
        world.account()?;
        Ok(world)
    }
    pub fn revision(&self) -> Revision<'a> {
        self.revision
    }
    /// Count host-owned input once per cover, including retired covers still
    /// pinned by readers. Set this before sharing the first snapshot.
    pub fn with_input(mut self, bytes: usize) -> Result<Self, Error> {
        let directory = Arc::get_mut(&mut self.directory).ok_or(Error::Stale)?;
        Arc::get_mut(&mut directory.cover)
            .ok_or(Error::Stale)?
            .resize(bytes)?;
        Ok(self)
    }
    /// Called before replay. Missing brick keys have a zero base only inside
    /// an authenticated leaf. An inactive leaf retains its patch off-cover.
    pub fn with_ground(mut self, mut leaves: Vec<GroundLeaf>) -> Result<Self, Error> {
        if let Some(first) = leaves.first() {
            let side = first.side;
            leaves.sort_unstable_by_key(|l| l.at);
            if side <= 0
                || side % 16 != 0
                || leaves.iter().any(|l| l.side != side)
                || leaves.windows(2).any(|w| w[0].at == w[1].at)
            {
                return Err(Error::Invalid);
            }
            if self.frames.first().is_none_or(|f| f.id != 0) {
                Arc::make_mut(&mut self.directory)
                    .frames
                    .insert(0, Placement::decode(&[0; 21])?);
            }
        }
        Arc::make_mut(&mut self.directory).leaves = leaves;
        self.account()?;
        Ok(self)
    }

    /// Charged bytes for this revision. Input slices belong to the host.
    /// Charge shared storage in full and allow for sparse B-tree nodes.
    pub fn page_bytes(&self) -> usize {
        self.occluders.bytes()
            + size_of::<Self>()
            + size_of::<Directory>()
            + size_of::<Pool>()
            + 10 * size_of::<usize>()
            + self.tiles.capacity() * size_of::<Tile>()
            + self.slots.capacity() * size_of::<u32>()
            + self.model_counts.capacity() * size_of::<u16>()
            + self.frames.capacity() * size_of::<Placement>()
            + self.definitions.capacity() * size_of::<u16>()
            + self.terrain.len() * 128
            + self.leaves.capacity() * size_of::<GroundLeaf>()
            + self.models.len() * 96
            + self.grids.len() * SHARD_BYTES
            + self.detached * GRID_BYTES
            + self.patch.bytes()
    }
    pub(crate) fn account(&mut self) -> Result<(), Error> {
        self.lease.resize(self.page_bytes())
    }
    pub fn cell(&self, p: Cell) -> Result<u16, Error> {
        self.reader().cell(p)
    }
    pub(crate) fn reader(&self) -> Reader<'_, 'a> {
        Reader {
            world: self,
            last: None,
        }
    }
    /// Physical model IDs remain available even when the drawing client is behind.
    pub fn model_page(&self, tile: usize) -> Option<&[u16]> {
        let t = self.tile(tile)?;
        let count = self
            .grid(tile)
            .map_or(self.model_counts[tile], |g| g.models);
        (t.demand == Demand::Draw && count != 0).then(|| self.ids(tile).as_slice())
    }
    fn grid(&self, i: usize) -> Option<&Cells> {
        self.grids.get(i / SHARD)?.get(i % SHARD)?.as_deref()
    }
    pub(crate) fn ids(&self, i: usize) -> &[u16; CELLS] {
        self.grid(i)
            .map_or_else(|| self.tiles[i].base.unwrap(), |grid| &grid.ids)
    }
    fn write(&mut self, i: usize, j: usize, id: u16) -> Result<(), Error> {
        let new_shards = (i / SHARD + 1).saturating_sub(self.grids.len());
        if self
            .grids
            .get(i / SHARD)
            .is_none_or(|g| g[i % SHARD].is_none())
        {
            self.lease.grow(new_shards * SHARD_BYTES + GRID_BYTES)?;
        }
        let base = self.tiles[i].base.unwrap();
        let models = self.model_counts[i];
        let blocks = self.blocks;
        self.grids
            .resize_with(self.grids.len().max(i / SHARD + 1), || {
                Arc::new(core::array::from_fn(|_| None))
            });
        let shard = Arc::make_mut(&mut self.grids[i / SHARD]);
        let grid = shard[i % SHARD].get_or_insert_with(|| {
            self.detached += 1;
            Arc::new(Cells {
                ids: *base,
                models,
                changed: 0,
            })
        });
        let grid = Arc::make_mut(grid);
        let old = grid.ids[j];
        let model = |id: u16| u16::from(id != 0 && blocks[id as usize - 1].palette.is_none());
        grid.models = grid.models - model(old) + model(id);
        grid.changed = grid.changed - u16::from(old != base[j]) + u16::from(id != base[j]);
        grid.ids[j] = id;
        Ok(())
    }
    fn reach(&mut self, e: Edit, base: u16) -> Result<(), Error> {
        if e.cell.0 != 0 {
            return Ok(());
        }
        let mut changed = false;
        for (id, add) in [(e.before, false), (e.after, true)] {
            if id == 0 || id == base || self.blocks[id as usize - 1].palette.is_some() {
                continue;
            }
            if add && !self.models.contains_key(&id) {
                self.lease.grow(96)?;
            }
            let models = Arc::make_mut(&mut self.models);
            if add {
                *models.entry(id).or_default() += 1;
            } else if let Some(n) = models.get_mut(&id) {
                *n -= 1;
                if *n == 0 {
                    models.remove(&id);
                }
            }
            changed = true;
        }
        if changed {
            let mut reach = self.terrain_base;
            for &id in self.models.keys() {
                self.blocks[id as usize - 1].extend_reach(&mut reach);
            }
            self.terrain_reach = reach;
        }
        Ok(())
    }
    pub(crate) fn validate(&self, cmd: Command<'_>) -> Result<(), Error> {
        if cmd.expected != self.revision
            || self.revision.revision.checked_add(1) != Some(cmd.sequence)
        {
            return Err(Error::Stale);
        }
        Ok(())
    }

    pub fn commit(
        &self,
        cmd: Command<'_>,
        changes: &[Edit],
        cues: &[CueRef],
        occupants: &[Bounds],
        cancel: &mut dyn FnMut() -> bool,
    ) -> Result<Commit<'a>, Error> {
        self.validate(cmd)?;
        if changes.is_empty() {
            return Err(Error::Invalid);
        }
        if self.cut >= (1 << 53) - 1
            || changes.len() > self.budget.edits
            || cues.len() > self.budget.edits
        {
            return Err(Error::Capacity);
        }
        self.prepare(changes.to_vec(), cues, None, occupants, cancel)
    }
    pub(crate) fn prepare(
        &self,
        mut cells: Vec<Edit>,
        cues: &[CueRef],
        restore: Option<u64>,
        occupants: &[Bounds],
        cancel: &mut dyn FnMut() -> bool,
    ) -> Result<Commit<'a>, Error> {
        if cells.len() > self.budget.edits || self.revision.revision >= (1 << 53) - 1 {
            return Err(Error::Capacity);
        }
        if cancel() {
            return Err(Error::Cancelled);
        }
        cells.sort_unstable_by_key(|e| e.cell);
        let mut bricks = Vec::new();
        let mut previous = None;
        for e in &mut cells {
            if cancel() {
                return Err(Error::Cancelled);
            }
            if previous == Some(e.cell) || e.after as usize > self.blocks.len() {
                return Err(Error::Invalid);
            }
            previous = Some(e.cell);
            if self.cell(e.cell)? != e.before {
                return Err(Error::Stale);
            }
            let base = self.base(e.cell)?;
            e.after = self.resolve(self.value(e.after)?, base)?;
            let key = e.cell.address().0;
            if self.lookup(key)?.is_none() && e.after == 0 {
                return Err(Error::Unavailable);
            }
            bricks.push(key);
        }
        if cues
            .iter()
            .any(|c| cells.binary_search_by_key(&c.cell, |e| e.cell).is_err())
        {
            return Err(Error::Invalid);
        }
        // A saved cut already names what fell; an edit takes the plant with its ground.
        if restore.is_none() {
            let mut fallen = Vec::new();
            for e in &cells {
                let above = adjacent(e.cell, 3)?;
                if self.holds(e.before, e.after)
                    || cells.binary_search_by_key(&above, |e| e.cell).is_ok()
                {
                    continue;
                }
                let before = self.cell(above)?;
                if before != 0 && self.blocks[before as usize - 1].plant() {
                    bricks.push(above.address().0);
                    fallen.push(Edit {
                        cell: above,
                        before,
                        after: 0,
                    });
                }
            }
            cells.append(&mut fallen);
            cells.sort_unstable_by_key(|e| e.cell);
        }
        self.clear(&cells, occupants)?;
        bricks.sort_unstable();
        bricks.dedup();
        // Charge shared storage before taking a pin and every new allocation
        // before detaching it. Only the final root survives this call.
        let lease = self.lease.reserve(self.page_bytes())?;
        let mut next = Self {
            directory: self.directory.clone(),
            revision: self.revision,
            budget: self.budget,
            cut: restore.unwrap_or(self.cut + 1),
            patch: self.patch.clone(),
            models: self.models.clone(),
            terrain_reach: self.terrain_reach,
            grids: self.grids.clone(),
            detached: self.detached,
            lease,
        };
        for &e in &cells {
            let (key, j) = e.cell.address();
            let i = match next.lookup(key)? {
                Some(i) => i,
                None => next.insert_page(key, next.air_owner(key).ok_or(Error::Unavailable)?)?,
            };
            let base = next.tiles[i].base.unwrap()[j];
            next.patch
                .put(Edit { before: base, ..e }, &mut next.lease)?;
            next.reach(e, base)?;
            next.write(i, j, e.after)?;
        }
        if next.patch.len > self.budget.edits.min(65536) {
            return Err(Error::Capacity);
        }
        for &key in &bricks {
            let i = next.lookup(key)?.unwrap();
            if next.grid(i).is_some_and(|g| g.changed == 0) {
                Arc::make_mut(&mut next.grids[i / SHARD])[i % SHARD] = None;
                next.detached -= 1;
                if i >= next.baked {
                    Arc::make_mut(&mut next.directory).release(i);
                }
            }
        }
        next.account()?;
        if cancel() {
            return Err(Error::Cancelled);
        }
        next.revision.revision += 1;
        let diff = WorldDiff {
            generation: self.revision.generation,
            base: self.revision.revision,
            result: next.revision.revision,
            bricks,
            cells,
            cues: cues.to_vec(),
            restored: restore.is_some(),
        };
        Ok(Commit {
            snapshot: Arc::new(next),
            diff,
        })
    }
    fn insert_page(&mut self, key: Cell, demand: Demand) -> Result<usize, Error> {
        if self.resident() >= self.budget.resident {
            return Err(Error::Capacity);
        }
        let append = !self.tiles[self.baked..].iter().any(|t| t.base.is_none());
        self.lease
            .grow(128 + usize::from(append) * (size_of::<Tile>() + 6))?;
        Arc::make_mut(&mut self.directory).insert(key, demand)
    }
    /// Build an unpublished cover while readers retain the current one.
    pub fn replacement<'b>(
        &self,
        expected: Revision<'_>,
        tiles: &[Tile<'b>],
        cancel: &mut dyn FnMut() -> bool,
    ) -> Result<World<'b>, Error>
    where
        'a: 'b,
    {
        if expected != self.revision || tiles.len() != self.baked {
            return Err(Error::Stale);
        }
        for (old, new) in self.tiles.iter().zip(tiles) {
            if cancel() {
                return Err(Error::Cancelled);
            }
            if old.index() != new.index()
                || old.placement.translation != new.placement.translation
                || old.placement.yaw() != new.placement.yaw()
            {
                return Err(Error::Stale);
            }
        }
        let mut budget = self.budget;
        budget.resident = budget
            .resident
            .checked_sub(self.resident())
            .ok_or(Error::Capacity)?;
        let mut next = self
            .reopen(self.revision, self.blocks, tiles, budget)?
            .with_ground(self.leaves.clone())?;
        Arc::make_mut(&mut next.directory).occluders = self.occluders.clone();
        next.budget = self.budget;
        let halo = self.tiles[self.baked..]
            .iter()
            .filter(|t| t.base.is_some() && t.demand == Demand::Halo)
            .map(|t| t.key)
            .collect();
        next.resume(
            expected,
            self.cut,
            &self.changes().copied().collect::<Vec<_>>(),
            &halo,
            cancel,
        )
    }

    pub fn changes(&self) -> impl Iterator<Item = &Edit> {
        self.patch.iter()
    }
    pub fn change(&self, index: usize) -> Option<&Edit> {
        self.patch.get(index)
    }
    pub fn change_count(&self) -> usize {
        self.patch.len
    }
    /// Project an already verified cut from the same generation onto unpublished pages.
    /// Stable catalogue ordinals preserve physical variants while pages are absent.
    pub fn resume(
        mut self,
        expected: Revision<'_>,
        cut: u64,
        patch: &[Edit],
        halo: &BTreeSet<[i32; 3]>,
        cancel: &mut dyn FnMut() -> bool,
    ) -> Result<Self, Error> {
        if self.revision != expected || self.patch.len != 0 || cut >= 1 << 53 {
            return Err(Error::Stale);
        }
        if patch.len() > self.budget.edits.min(65536) {
            return Err(Error::Capacity);
        }
        if patch.windows(2).any(|p| p[0].cell >= p[1].cell) {
            return Err(Error::Invalid);
        }
        for e in patch {
            if cancel() {
                return Err(Error::Cancelled);
            }
            if e.after as usize > self.blocks.len() || e.before as usize > self.blocks.len() {
                return Err(Error::Palette);
            }
            let (key, j) = e.cell.address();

            self.patch.put(*e, &mut self.lease)?;
            self.reach(*e, e.before)?;
            let Ok(i) = self.tiles[..self.baked].binary_search_by_key(&key, |t| t.index()) else {
                if key.0 != 0 || e.before != 0 || e.after == 0 {
                    return Err(Error::Stale);
                }
                let active = self.air_owner(key).ok_or(Error::Stale)?;
                let demand = if halo.contains(&key.1) {
                    active.max(Demand::Halo)
                } else {
                    active
                };
                if demand != Demand::Absent {
                    let i = match self.lookup(key)? {
                        Some(i) => i,
                        None => self.insert_page(key, demand)?,
                    };
                    self.write(i, j, e.after)?;
                } else {
                    let [x, y, z] = key.1;
                    if !self.terrain.contains_key(&[x, z, y]) {
                        self.lease.grow(128)?;
                        Arc::make_mut(&mut self.directory)
                            .terrain
                            .insert([x, z, y], None);
                    }
                }
                continue;
            };
            if let Some(base) = self.tiles[i].base {
                if base[j] != e.before {
                    return Err(Error::Stale);
                }

                self.write(i, j, e.after)?;
            }
        }
        self.cut = cut;
        self.account()?;
        if cancel() {
            return Err(Error::Cancelled);
        }
        Ok(self)
    }
}
#[derive(Clone, Copy)]
pub struct Light {
    pub emission: u8,
    /// Loss on entry. 255 blocks incoming light. Air loses one.
    pub loss: u8,
}

#[derive(Clone, Copy, Default)]
pub struct Surface {
    pub flags: u8,
    pub albedo: [f32; 3],
}

#[derive(Clone, Copy)]
pub enum Lighting<'a> {
    Unlit,
    Structure {
        sky: &'a [u8],
        size: [i32; 3],
        mask: Option<&'a SkyMask>,
    },
    Ground(&'a [u8]),
}
pub(crate) fn fraction(p: &Palette, r: u8) -> f32 {
    match r {
        0 => 0.,
        64 => 1.,
        _ => p.fractions[r as usize - 1],
    }
}
