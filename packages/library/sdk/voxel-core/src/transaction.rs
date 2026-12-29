use crate::*;
use alloc::{
    borrow::Cow,
    collections::{BTreeMap, BTreeSet},
    vec,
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
    pub(crate) light: Light,
    pub(crate) surface: Surface,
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
        if shape.boxes().is_empty() {
            return Err(Error::Palette);
        }
        let mut halves = 0;
        for b in shape.boxes() {
            let low = compact::fraction(palette, b.low[1]);
            let high = compact::fraction(palette, b.high[1]);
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
            halves,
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
        if name.is_empty()
            || name.len() > 1024
            || count == 0
            || !(boxes.len() == count || boxes.len() == 2 * count)
        {
            return Err(Error::Palette);
        }
        let model = Self {
            name,
            palette: None,
            state: 0,
            mask: 1,
            boxes: &[],
            light: Light {
                emission: 0,
                loss: 1,
            },
            surface: Surface::default(),
            halves: 0,
            openings: 0,
            navigation: 0,
        }
        .with_boxes(boxes)?;
        let width = boxes.len() / count;
        Ok((0..16)
            .filter(move |i| codes & (1 << i) != 0)
            .zip(boxes.chunks_exact(width))
            .flat_map(move |(code, boxes)| {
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
    pub draw: bool,
    pub base: Option<&'a [u16; CELLS]>,
    pub lighting: Lighting<'a>,
}
#[derive(Clone, Copy)]
pub struct Budget {
    /// Includes both covers during a handoff. Transaction scratch is separate.
    pub resident: usize,
    pub pages: usize,
    pub quads: usize,
    /// Additional double-sized draw slots, shared by live and pending pages.
    pub dense: usize,
    pub edits: usize,
    pub steps: usize,
}
#[derive(Clone, Copy, Debug)]
pub struct Dirty {
    pub tile: usize,
    pub geometry: bool,
}
/// Brick, packed quads and exclusive ends for six opaque directions, six
/// cutout directions and one unsplit pane range, all from the same revision.
pub type Geometry<'a> = (&'a Brick, &'a [Quad], &'a [u32; 13]);

pub(crate) struct Page<'a> {
    pub section_state: u16,
    pub ids: Cow<'a, [u16]>,
    pub light: Cow<'a, [u8]>,
    pub sky: Cow<'a, [u8]>,
    pub ground: Option<Vec<u16>>,
    pub brick: Brick,
    pub mapping: Vec<(u16, u16)>,
    pub quads: Vec<Quad>,
    pub ends: [u32; 13],
}
impl Page<'_> {
    fn new(cap: usize) -> Result<Self, Error> {
        let mut quads = Vec::new();
        quads.try_reserve_exact(cap).map_err(|_| Error::Capacity)?;
        Ok(Self {
            section_state: 0,
            ids: Cow::Borrowed(&[0; CELLS]),
            light: Cow::Borrowed(&[0; CELLS]),
            sky: Cow::Borrowed(&[255; CELLS]),
            ground: None,
            brick: Brick::empty(Arc::new(Palette::decode(&[0; 5])?)),
            mapping: Vec::new(),
            quads,
            ends: [0; 13],
        })
    }
    fn copy(&mut self, src: &Self) {
        self.section_state = src.section_state;
        self.light.clone_from(&src.light);
        self.sky.clone_from(&src.sky);
        self.ground.clone_from(&src.ground);
        self.ids.clone_from(&src.ids);
        self.brick.palette = src.brick.palette.clone();
        Arc::make_mut(&mut self.brick.grid).clone_from(&src.brick.grid);
        self.mapping.clone_from(&src.mapping);
        self.quads.clone_from(&src.quads);
        self.ends = src.ends;
    }
}
/// Stable directory ordinals never address page storage directly.
#[derive(Default)]
pub(crate) struct Pages<'a> {
    pub(crate) slots: Vec<u32>,
    data: Vec<Page<'a>>,
}
impl<'a> core::ops::Index<usize> for Pages<'a> {
    type Output = Page<'a>;
    fn index(&self, index: usize) -> &Self::Output {
        &self.data[self.slots[index] as usize]
    }
}
impl core::ops::IndexMut<usize> for Pages<'_> {
    fn index_mut(&mut self, index: usize) -> &mut Self::Output {
        &mut self.data[self.slots[index] as usize]
    }
}
/// One verified leaf, including leaves with no occupied bricks.
#[derive(Clone, Copy)]
pub struct GroundLeaf {
    pub at: [i32; 2],
    pub side: i32,
    pub active: bool,
}

pub struct World<'a> {
    /// Extra cell reach for boxes crossing their owner's boundary.
    pub(crate) overhang: Bounds,
    terrain_base: Bounds,
    pub(crate) terrain_reach: Bounds,
    pub(crate) fence: f64,
    pub(crate) blocks: &'a [Block<'a>],
    pub(crate) definitions: Vec<u16>,
    pub(crate) frames: Vec<Placement>,
    pub(crate) tiles: Vec<Tile<'a>>,
    pub(crate) baked: usize,
    // Indexed by X,Z,Y for vertical successor queries independent of empty height.
    pub(crate) terrain: BTreeMap<[i32; 3], Option<usize>>,
    pub(crate) leaves: Vec<GroundLeaf>,
    pub(crate) provisional: Vec<usize>,
    pub(crate) occluders: ground::Occluders,
    revision: Revision<'a>,
    pub(crate) budget: Budget,
    pub(crate) live: Pages<'a>,
    pub(crate) staged: Vec<Page<'a>>,
    pub(crate) dirty: Vec<Dirty>,
    slots: Vec<Option<usize>>,
    mesher: Mesher,
    pub(crate) edits: Vec<Edit>,
    pub(crate) patch: Vec<Edit>,
    pub(crate) next: Vec<Edit>,
    pub(crate) cut: u64,
    pub(crate) queue: Vec<(Cell, u16)>,
}
pub(crate) fn adjacent(mut p: Cell, d: usize) -> Result<Cell, Error> {
    let v = &mut p.1[d / 2];
    *v = v
        .checked_add(if d.is_multiple_of(2) { -1 } else { 1 })
        .ok_or(Error::Coordinate)?;
    Ok(p)
}
pub struct Pending<'w, 'a> {
    restore: Option<u64>,
    pub(crate) world: &'w mut World<'a>,
}
impl<'a> World<'a> {
    pub fn open(
        revision: Revision<'a>,
        blocks: &'a [Block<'a>],
        tiles: &[Tile<'a>],
        budget: Budget,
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
        let mut live = Pages::default();
        live.data
            .try_reserve_exact(count)
            .map_err(|_| Error::Capacity)?;
        live.slots
            .try_reserve_exact(tiles.len())
            .map_err(|_| Error::Capacity)?;
        let mut terrain_base = Bounds {
            min: [0.; 3],
            max: [0.; 3],
        };
        let mut frames: Vec<Placement> = Vec::new();
        let mut section_state = 0;
        for (i, tile) in tiles.iter().enumerate() {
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
                // Even a wholly empty grid inherits the section dictionary.
                section_state = tiles[i..]
                    .iter()
                    .take_while(|t| t.placement.id == tile.placement.id)
                    .filter_map(|t| t.base)
                    .flatten()
                    .copied()
                    .find(|&id| {
                        id != 0
                            && blocks
                                .get(id as usize - 1)
                                .is_some_and(|b| b.palette.is_some())
                    })
                    .unwrap_or(0);
                if section_state as usize > blocks.len() {
                    return Err(Error::Palette);
                }
            }
            // Reserve edited pages at the transaction ceiling. Immutable pages
            // begin with just their exposed faces, including none underground.
            if let Some(ids) = tile.base {
                let mut page = Page::new(0)?;
                if ids.iter().any(|&v| v as usize > blocks.len()) {
                    return Err(Error::Palette);
                }
                tile.lighting.load(&mut page)?;
                page.section_state = section_state;
                page.ids = Cow::Borrowed(ids);
                page.repack(blocks, &[])?;
                if tile.placement.id == 0 {
                    for &(id, _) in page.mapping.iter().skip(1) {
                        blocks[id as usize - 1].extend_reach(&mut terrain_base);
                    }
                }
                live.slots.push(live.data.len() as u32);
                live.data.push(page);
            } else {
                live.slots.push(u32::MAX);
            }
        }
        let n = budget.pages.min(count);
        let mut overhang = terrain_base;
        for block in blocks {
            block.extend_reach(&mut overhang);
            if block.palette.is_some() {
                block.extend_reach(&mut terrain_base);
            }
        }
        let mut world = Self {
            overhang,
            terrain_base,
            terrain_reach: terrain_base,
            fence: if blocks.iter().any(|b| b.surface.flags & 32 != 0) {
                0.5
            } else {
                0.
            },
            frames,
            revision,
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
            provisional: Vec::new(),
            occluders: ground::Occluders::index(tiles)?,
            budget,
            live,
            staged: (0..n)
                .map(|_| Page::new(budget.quads))
                .collect::<Result<_, _>>()?,
            dirty: Vec::with_capacity(n),
            slots: vec![None; count],
            mesher: {
                let mut mesher = Mesher::new(budget.quads)?;
                mesher.dense = budget.dense;
                mesher
            },
            edits: Vec::new(),
            patch: Vec::new(),
            next: Vec::new(),
            cut: revision.revision,
            queue: Vec::new(),
        };
        for (i, t) in tiles.iter().enumerate() {
            if t.draw && t.base.is_some() {
                world.remesh(i, true, &[])?;
            }
        }
        for (i, t) in tiles.iter().enumerate() {
            if t.draw && t.base.is_some() {
                world.conform(i, true)?;
            }
        }
        world.illuminate(true, &mut || false)?;
        Ok(world)
    }
    /// Shared vertex layout for every admitted page of this generation.
    pub fn quad_capacity(&self) -> usize {
        self.mesher.capacity()
    }
    pub fn resident(&self) -> usize {
        self.live.data.len()
    }
    /// Storage actually retained by live pages. The caller owns the immutable
    /// IDs, baked slices, directory and the transaction scratch reservation.
    pub fn page_bytes(&self) -> usize {
        self.occluders.bytes()
            + self.tiles.capacity() * size_of::<Tile>()
            + self.definitions.capacity() * size_of::<u16>()
            + self.terrain.len() * size_of::<([i32; 3], Option<usize>)>()
            + self
                .live
                .data
                .iter()
                .map(|page| {
                    let palette = &page.brick.palette;
                    size_of::<Page>()
                        + size_of::<Grid>()
                        + size_of::<Palette>()
                        + palette.fractions.capacity() * size_of::<f32>()
                        + palette.faces.capacity() * size_of::<Face>()
                        + palette.states.capacity() * size_of::<State>()
                        + palette
                            .states
                            .iter()
                            .map(|s| s.boxes.capacity() * size_of::<Cuboid>())
                            .sum::<usize>()
                        + page.mapping.capacity() * size_of::<(u16, u16)>()
                        + page.quads.capacity() * size_of::<Quad>()
                        + match &page.ids {
                            Cow::Owned(ids) => ids.capacity() * size_of::<u16>(),
                            Cow::Borrowed(_) => 0,
                        }
                        + [&page.sky, &page.light]
                            .into_iter()
                            .map(|data| match data {
                                Cow::Owned(bytes) => bytes.capacity(),
                                Cow::Borrowed(_) => 0,
                            })
                            .sum::<usize>()
                        + page
                            .ground
                            .as_ref()
                            .map_or(0, |g| g.capacity() * size_of::<u16>())
                })
                .sum::<usize>()
    }
    pub fn revision(&self) -> Revision<'a> {
        self.revision
    }
    /// Includes holes so live draw ordinals stay stable through retirement.
    pub fn tile_count(&self) -> usize {
        self.tiles.len()
    }
    pub fn tile(&self, i: usize) -> Option<&Tile<'a>> {
        self.tiles.get(i).filter(|t| t.base.is_some())
    }
    pub fn geometry(&self, tile: usize) -> Option<Geometry<'_>> {
        self.tiles.get(tile)?.base?;
        if !self.tiles[tile].draw {
            return None;
        }
        let p = &self.live[tile];
        Some((&p.brick, &p.quads, &p.ends))
    }
    /// Read the committed page only if its palette can contain custom models.
    /// Physical ids are valid for this catalogue and revision only.
    pub fn model_page(&self, tile: usize) -> Option<&[u16]> {
        if !self.tile(tile)?.draw {
            return None;
        }
        let page = &self.live[tile];
        page.mapping
            .iter()
            .any(|&(id, shape)| id != 0 && shape == 0)
            .then_some(&page.ids)
    }
    pub fn light_page(&self, tile: usize) -> Option<&[u8]> {
        self.tiles.get(tile)?.base?;
        Some(&self.live[tile].light)
    }
    // Only installed terrain models can extend a query into a cold terrain page.
    fn terrain_bounds(&mut self) {
        self.terrain_reach = self.terrain_base;
        for edit in self.patch.iter().take_while(|e| e.cell.0 == 0) {
            if edit.after != 0 {
                self.blocks[edit.after as usize - 1].extend_reach(&mut self.terrain_reach);
            }
        }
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
                self.frames.insert(0, Placement::decode(&[0; 21])?);
            }
        }
        self.leaves = leaves;
        Ok(self)
    }
    pub(crate) fn air_owner(&self, key: Cell) -> Option<bool> {
        let Cell(0, [x, _, z]) = key else { return None };
        let side = self.leaves.first()?.side / 16;
        let at = [x.div_euclid(side), z.div_euclid(side)];
        let i = self.leaves.binary_search_by_key(&at, |l| l.at).ok()?;
        Some(self.leaves[i].active)
    }
    fn insert_page(&mut self, key: Cell, draw: bool) -> Result<usize, Error> {
        if self.resident() >= self.budget.resident || self.resident() >= u32::MAX as usize {
            return Err(Error::Capacity);
        }
        let [x, y, z] = key.1;
        y.checked_mul(32).ok_or(Error::Coordinate)?;
        let tile = Tile {
            key: key.1,
            placement: self.frame(0)?,
            draw,
            base: Some(&[0; CELLS]),
            lighting: Lighting::Ground(&[0, 0]),
        };
        let mut page = Page::new(0)?;
        tile.lighting.load(&mut page)?;
        page.repack(self.blocks, &[])?;
        if self.staged.len() < self.budget.pages && self.staged.len() <= self.resident() {
            self.staged.push(Page::new(self.budget.quads)?);
        }
        let i = match self.tiles[self.baked..]
            .iter()
            .position(|t| t.base.is_none())
        {
            Some(free) => {
                let i = free + self.baked;
                self.tiles[i] = tile;
                i
            }
            None => {
                self.tiles.push(tile);
                self.live.slots.push(u32::MAX);
                self.tiles.len() - 1
            }
        };
        self.live.slots[i] = self.resident() as u32;
        self.live.data.push(page);
        self.slots.push(None);
        self.terrain.insert([x, z, y], Some(i));
        self.provisional.push(i);
        Ok(i)
    }
    fn release_page(&mut self, i: usize) {
        let [x, y, z] = self.tiles[i].key;
        self.terrain.remove(&[x, z, y]);
        self.tiles[i].base = None;
        self.tiles[i].draw = false;
        let slot = core::mem::replace(&mut self.live.slots[i], u32::MAX) as usize;
        self.mesher
            .release(&mut self.live.data.swap_remove(slot).quads);
        self.slots.swap_remove(slot);
        if slot < self.resident() {
            let old = self.resident() as u32;
            let moved = self.live.slots.iter_mut().find(|s| **s == old).unwrap();
            *moved = slot as u32;
        }
    }
    fn discard(&mut self) {
        for (s, d) in self.dirty.drain(..).enumerate() {
            self.mesher.release(&mut self.staged[s].quads);
            self.slots[self.live.slots[d.tile] as usize] = None;
        }
        while let Some(i) = self.provisional.pop() {
            self.release_page(i)
        }
    }
    pub fn cell(&self, p: Cell) -> Result<u16, Error> {
        let (k, j) = p.address();
        Ok(self.lookup(k)?.map_or(0, |i| self.live[i].ids[j]))
    }
    pub(crate) fn page(&self, i: usize) -> &Page<'a> {
        self.slots[self.live.slots[i] as usize].map_or(&self.live[i], |s| &self.staged[s])
    }
    pub(crate) fn touch(&mut self, i: usize, geometry: bool) -> Result<&mut Page<'a>, Error> {
        let s = if let Some(s) = self.slots[self.live.slots[i] as usize] {
            s
        } else {
            let s = self.dirty.len();
            let page = self.staged.get_mut(s).ok_or(Error::Capacity)?;
            self.mesher
                .reserve(&mut page.quads, self.live[i].quads.len())
                .map_err(|_| Error::BrickCapacity(self.tiles[i].key))?;
            page.copy(&self.live[i]);
            self.dirty.push(Dirty {
                tile: i,
                geometry: false,
            });
            self.slots[self.live.slots[i] as usize] = Some(s);
            s
        };
        self.dirty[s].geometry |= geometry;
        Ok(&mut self.staged[s])
    }
    // A shared line can belong to a face or edge neighbour, never a corner.
    fn incident(&self, i: usize) -> impl Iterator<Item = (usize, [i32; 3])> + '_ {
        let key = self.tiles[i].index();
        (0..27).filter_map(move |k: i32| {
            let delta = [k % 3 - 1, k / 3 % 3 - 1, k / 9 - 1];
            if !(1..=2).contains(&delta.iter().map(|x| x.abs()).sum::<i32>()) {
                return None;
            }
            let pos = Cell(key.0, core::array::from_fn(|a| key.1[a] + delta[a]));
            let n = self.lookup(pos).ok()??;
            self.tiles[n].draw.then_some((n, delta))
        })
    }

    fn conform(&mut self, i: usize, initial: bool) -> Result<(), Error> {
        if !self.tiles[i].draw || self.page(i).quads.is_empty() {
            return Ok(());
        }
        let gather = |world: &Self| {
            let mut border = mesh::Boundary::default();
            for (n, delta) in world.incident(i) {
                border.collect(delta, world.page(n), world.page(i));
            }
            border
        };
        let mut border = gather(self);
        // Repacking can drop a rank used only by a previous diagonal cut.
        // Keep all cuts still needed in this edit, without retaining dead ranks.
        let mut cuts = Vec::new();
        while !border.missing.is_empty() {
            cuts.append(&mut border.missing);
            cuts.sort_unstable_by(f32::total_cmp);
            self.remesh(i, initial, &cuts)?;
            border = gather(self);
        }
        let page = if initial {
            &mut self.live[i]
        } else {
            &mut self.staged[self.slots[self.live.slots[i] as usize].unwrap()]
        };
        self.mesher
            .finish(&mut page.quads, &mut page.ends, border.points)
            .map_err(|e| {
                if e == Error::Capacity {
                    Error::BrickCapacity(self.tiles[i].key)
                } else {
                    e
                }
            })
    }

    fn refresh_edges(&mut self, cancel: &mut dyn FnMut() -> bool) -> Result<(), Error> {
        // Compare the two exposed endpoint sets after greedy merging. An
        // interior edit can shorten a rectangle all the way to the border.
        let mut changed = BTreeSet::new();
        for d in &self.dirty {
            for (n, delta) in self.incident(d.tile) {
                if self.slots[self.live.slots[n] as usize].is_some()
                    || self.live[n].quads.is_empty()
                {
                    continue;
                }
                if mesh::Boundary::changed(
                    self.page(d.tile),
                    &self.live[d.tile],
                    &self.live[n],
                    delta.map(|v| -v),
                ) {
                    changed.insert(n);
                }
            }
        }
        for n in changed {
            self.touch(n, true)?;
        }
        for s in 0..self.dirty.len() {
            if cancel() {
                return Err(Error::Cancelled);
            }
            self.conform(self.dirty[s].tile, false)?;
        }
        Ok(())
    }
    fn remesh(&mut self, i: usize, initial: bool, extra: &[f32]) -> Result<(), Error> {
        if !self.tiles[i].draw {
            return Ok(());
        }
        let mut neighbors = [None; 6];
        for (d, n) in neighbors.iter_mut().enumerate() {
            let key = adjacent(self.tiles[i].index(), d)?;
            *n = self.lookup(key)?;
        }
        let halos = neighbors.map(|n| n.map(|t| self.page(t).brick.clone()));
        let page = if initial {
            &mut self.live[i]
        } else {
            &mut self.staged[self.slots[self.live.slots[i] as usize].unwrap()]
        };
        page.mesh(self.blocks, halos, &mut self.mesher, extra)
            .map_err(|e| {
                if e == Error::Capacity {
                    Error::BrickCapacity(self.tiles[i].key)
                } else {
                    e
                }
            })
    }
    pub fn stage(
        &mut self,
        cmd: Command<'_>,
        changes: &[Edit],
        occupants: &[Bounds],
        cancel: &mut dyn FnMut() -> bool,
    ) -> Result<Pending<'_, 'a>, Error> {
        self.validate(cmd)?;
        if self.cut >= (1 << 53) - 1 {
            return Err(Error::Capacity);
        }
        if changes.is_empty() {
            return Err(Error::Invalid);
        }
        if changes.len() > self.budget.edits {
            return Err(Error::Capacity);
        }
        self.edits.clear();
        self.edits
            .try_reserve(changes.len())
            .map_err(|_| Error::Capacity)?;
        self.edits.extend_from_slice(changes);

        self.prepare(None, occupants, cancel)
    }
    pub(crate) fn validate(&self, cmd: Command<'_>) -> Result<(), Error> {
        if cmd.expected != self.revision
            || self.revision.revision.checked_add(1) != Some(cmd.sequence)
        {
            return Err(Error::Stale);
        }
        Ok(())
    }
    pub(crate) fn prepare(
        &mut self,
        restore: Option<u64>,
        occupants: &[Bounds],
        cancel: &mut dyn FnMut() -> bool,
    ) -> Result<Pending<'_, 'a>, Error> {
        let pending = Pending {
            world: self,
            restore,
        };
        pending.world.apply(restore, occupants, cancel)?;
        Ok(pending)
    }
    // Only the projected contact and occlusion rule affect the opposing
    // mesh. In particular, replacing a full opaque material keeps it intact.
    fn contact(&self, id: u16, d: usize) -> impl Iterator<Item = ([[f32; 2]; 2], u32)> + '_ {
        let shape = id.checked_sub(1).and_then(|index| {
            let block = self.blocks[index as usize];
            let p = block.palette?;
            Some((p, p.state(block.state)?))
        });
        let axis = d / 2;
        shape.into_iter().flat_map(move |(p, state)| {
            state.boxes().iter().filter_map(move |b| {
                if [b.low, b.high][d % 2][axis] != 64 * (d % 2) as u8 {
                    return None;
                }
                let sides = [(axis + 1) % 3, (axis + 2) % 3];
                let bounds = [b.low, b.high].map(|end| sides.map(|a| compact::fraction(p, end[a])));
                Some((bounds, p.faces[b.faces[d] as usize].rule))
            })
        })
    }
    fn apply(
        &mut self,
        restore: Option<u64>,
        occupants: &[Bounds],
        cancel: &mut dyn FnMut() -> bool,
    ) -> Result<(), Error> {
        if cancel() {
            return Err(Error::Cancelled);
        }
        if self.edits.len() > self.budget.edits {
            return Err(Error::Capacity);
        }
        self.edits.sort_unstable_by_key(|e| e.cell);
        for idx in 0..self.edits.len() {
            let e = self.edits[idx];
            if cancel() {
                return Err(Error::Cancelled);
            }
            if e.after as usize > self.blocks.len() || idx > 0 && self.edits[idx - 1].cell == e.cell
            {
                return Err(Error::Invalid);
            }
            if self.cell(e.cell)? != e.before {
                return Err(Error::Stale);
            }
            let (k, j) = e.cell.address();
            let i = match self.lookup(k)? {
                Some(i) => i,
                None if e.after != 0 && self.air_owner(k) == Some(true) => {
                    self.insert_page(k, true)?
                }
                None => return Err(Error::Unavailable),
            };
            let base = self.tiles[i].base.unwrap()[j];
            let after = self.resolve(self.value(e.after)?, base)?;
            self.edits[idx].after = after;
            if restore.is_none() && !self.tiles[i].draw {
                return Err(Error::Unavailable);
            }
            self.touch(i, true)?.ids.to_mut()[j] = after;
            for d in 0..6 {
                let (key, j) = adjacent(e.cell, d)?.address();
                if key != k {
                    if let Some(n) = self.lookup(key)? {
                        if self.tiles[n].draw
                            && self.live[n].brick.at(j).is_some()
                            && (d == 2 && self.live[n].ground.is_some()
                                || !self.contact(e.before, d).eq(self.contact(after, d)))
                        {
                            self.touch(n, true)?;
                        }
                    } else {
                        // Even an opaque replacement must not depend on an unknown seam.
                        let mut seam = self.neighbors(e.cell, d, false)?;
                        while seam.next(self)?.is_some() {}
                    }
                }
            }
        }
        self.clear(occupants)?;
        for s in 0..self.dirty.len() {
            let page = &mut self.staged[s];
            if !page.update(&self.edits, self.tiles[self.dirty[s].tile].index())? {
                page.repack(self.blocks, &[])?;
            }
        }
        for s in 0..self.dirty.len() {
            if cancel() {
                return Err(Error::Cancelled);
            }
            self.remesh(self.dirty[s].tile, false, &[])?;
        }
        self.refresh_edges(cancel)?;
        self.illuminate(false, cancel)?;
        self.relight(cancel)?;
        self.relight_ground(cancel)?;
        self.touch_lattice()?;
        self.reserve_patch()?;
        Ok(())
    }
}
impl Drop for Pending<'_, '_> {
    fn drop(&mut self) {
        self.world.discard()
    }
}
impl<'a> Pending<'_, 'a> {
    pub fn replay(&self) -> bool {
        self.restore.is_some()
    }
    pub fn current(&self) -> &World<'a> {
        self.world
    }
    pub fn dirty(&self) -> &[Dirty] {
        &self.world.dirty
    }
    pub fn geometry(&self, slot: usize) -> Option<Geometry<'_>> {
        self.dirty().get(slot)?;
        let p = &self.world.staged[slot];
        Some((&p.brick, &p.quads, &p.ends))
    }
    pub fn light(&self, slot: usize) -> Option<&[u8]> {
        self.dirty().get(slot)?;
        Some(&self.world.staged[slot].light)
    }
    pub fn commit(self, uploaded: usize, occupants: &[Bounds]) -> Result<Revision<'a>, Error> {
        let w = &mut *self.world;
        if uploaded != w.dirty.len() {
            return Err(Error::Cancelled);
        }
        w.clear(occupants)?;
        for (s, d) in w.dirty.drain(..).enumerate() {
            core::mem::swap(&mut w.live[d.tile], &mut w.staged[s]);
            w.mesher.release(&mut w.staged[s].quads);
            w.slots[w.live.slots[d.tile] as usize] = None;
        }
        w.provisional.clear();
        // The upload fence has been acknowledged. Preserve all other draw ordinals.
        for i in w.baked..w.tiles.len() {
            if w.tiles[i].base.is_some() && w.live[i].ids.iter().all(|&id| id == 0) {
                w.release_page(i);
            }
        }
        core::mem::swap(&mut w.patch, &mut w.next);
        w.terrain_bounds();
        w.cut = self.restore.unwrap_or(w.cut + 1);
        w.revision.revision += 1;
        Ok(w.revision)
    }
}
impl<'a> World<'a> {
    /// Build an unpublished cover. The caller retains this world through the
    /// upload fence and drops the candidate if the demand ticket has changed.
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
        let mut next = World::open(self.revision, self.blocks, tiles, budget)?
            .with_ground(self.leaves.clone())?;
        next.occluders.decks.clone_from(&self.occluders.decks);
        next.budget = self.budget;
        let halo = self.tiles[self.baked..]
            .iter()
            .filter(|t| t.base.is_some() && !t.draw)
            .map(|t| t.key)
            .collect();
        next.resume(expected, self.cut, &self.patch, &halo, cancel)
    }

    pub fn changes(&self) -> &[Edit] {
        &self.patch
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
        if self.revision != expected || !self.patch.is_empty() || cut >= 1 << 53 {
            return Err(Error::Stale);
        }
        if patch.len() > self.budget.edits {
            return Err(Error::Capacity);
        }
        if patch.windows(2).any(|p| p[0].cell >= p[1].cell) {
            return Err(Error::Invalid);
        }
        self.edits
            .try_reserve(patch.len())
            .map_err(|_| Error::Capacity)?;
        self.patch
            .try_reserve(patch.len())
            .map_err(|_| Error::Capacity)?;
        for e in patch {
            if cancel() {
                return Err(Error::Cancelled);
            }
            if e.after as usize > self.blocks.len() || e.before as usize > self.blocks.len() {
                return Err(Error::Palette);
            }
            let (key, j) = e.cell.address();
            let Ok(i) = self.tiles[..self.baked].binary_search_by_key(&key, |t| t.index()) else {
                if key.0 != 0 || e.before != 0 || e.after == 0 {
                    return Err(Error::Stale);
                }
                let active = self.air_owner(key).ok_or(Error::Stale)?;
                if active || halo.contains(&key.1) {
                    if !active && self.lookup(key)?.is_none() {
                        self.insert_page(key, false)?;
                    }
                    self.edits.push(*e)
                } else {
                    let [x, y, z] = key.1;
                    self.terrain.insert([x, z, y], None);
                }
                continue;
            };
            if let Some(base) = self.tiles[i].base {
                if base[j] != e.before {
                    return Err(Error::Stale);
                }
                self.edits.push(*e);
            } else if self.tiles.iter().any(|t| {
                t.draw
                    && t.placement.id == key.0
                    && (0..3).all(|a| t.key[a].abs_diff(key.1[a]) <= 1)
            }) {
                return Err(Error::Unavailable);
            }
        }
        let revision = self.revision;
        if !self.edits.is_empty() {
            let pending = self.prepare(Some(cut), &[], cancel)?;
            let count = pending.dirty().len();
            pending.commit(count, &[])?;
        }
        self.revision = revision;
        self.cut = cut;
        self.patch.clear();
        self.patch.extend_from_slice(patch);
        self.terrain_bounds();
        if cancel() {
            return Err(Error::Cancelled);
        }
        Ok(self)
    }
}
