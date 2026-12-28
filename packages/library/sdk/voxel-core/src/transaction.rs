use crate::*;
use alloc::{vec, vec::Vec};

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
    pub(crate) palette: &'a Palette,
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
            palette,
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

    pub fn with_boxes(mut self, boxes: &'a [[f64; 6]]) -> Result<Self, Error> {
        if !boxes.is_empty()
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
    pub base: Option<&'a [u16; CELLS]>,
    pub lighting: Lighting<'a>,
}
#[derive(Clone, Copy)]
pub struct Budget {
    pub pages: usize,
    pub quads: usize,
    pub edits: usize,
    pub steps: usize,
}
#[derive(Clone, Copy, Debug)]
pub struct Dirty {
    pub tile: usize,
    pub geometry: bool,
}
pub(crate) struct Page {
    pub section_state: u16,
    pub ids: Vec<u16>,
    pub light: Vec<u8>,
    pub sky: Vec<u8>,
    pub ground: Vec<u16>,
    pub brick: Brick,
    pub mapping: Vec<(u16, u16)>,
    pub quads: Vec<Quad>,
}
impl Page {
    fn new(cap: usize) -> Result<Self, Error> {
        let mut quads = Vec::new();
        quads.try_reserve_exact(cap).map_err(|_| Error::Capacity)?;
        Ok(Self {
            section_state: 0,
            ids: vec![0; CELLS],
            light: vec![0; CELLS],
            sky: vec![255; CELLS],
            ground: Vec::new(),
            brick: Brick::empty(Arc::new(Palette::decode(&[0; 5])?)),
            mapping: Vec::new(),
            quads,
        })
    }
    fn copy(&mut self, src: &Self) {
        self.section_state = src.section_state;
        self.light.copy_from_slice(&src.light);
        self.sky.copy_from_slice(&src.sky);
        self.ground.clone_from(&src.ground);
        self.ids.copy_from_slice(&src.ids);
        self.brick.palette = src.brick.palette.clone();
        Arc::make_mut(&mut self.brick.grid).clone_from(&src.brick.grid);
        self.mapping.clone_from(&src.mapping);
        self.quads.clone_from(&src.quads);
    }
}
pub struct World<'a> {
    /// Extra cell reach for boxes crossing their owner's boundary.
    pub overhang: [i32; 3],
    pub(crate) sky: sky::Sky,
    pub(crate) blocks: &'a [Block<'a>],
    pub(crate) frames: Vec<Placement>,
    pub(crate) tiles: &'a [Tile<'a>],
    revision: Revision<'a>,
    pub(crate) budget: Budget,
    pub(crate) live: Vec<Page>,
    pub(crate) staged: Vec<Page>,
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
    pub fn new(
        revision: Revision<'a>,
        blocks: &'a [Block<'a>],
        tiles: &'a [Tile<'a>],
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
        let mut live = Vec::new();
        let mut sky_capacity = 0;
        let mut frames: Vec<Placement> = Vec::new();
        let mut section_state = 0;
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
                // Even a wholly empty grid inherits the section dictionary.
                section_state = tiles[live.len()..]
                    .iter()
                    .take_while(|t| t.placement.id == tile.placement.id)
                    .filter_map(|t| t.base)
                    .flatten()
                    .copied()
                    .find(|&id| id != 0)
                    .unwrap_or(0);
                if section_state as usize > blocks.len() {
                    return Err(Error::Palette);
                }
            }
            // Reserve edited pages at the transaction ceiling. Immutable pages
            // begin with just their exposed faces, including none underground.
            let mut page = Page::new(0)?;
            if let Some(ids) = tile.base {
                if ids.iter().any(|&v| v as usize > blocks.len()) {
                    return Err(Error::Palette);
                }
                sky_capacity = sky_capacity.max(tile.lighting.load(&mut page)?);
                page.section_state = section_state;
                page.ids.copy_from_slice(ids);
                page.repack(blocks, &[])?;
            }
            live.push(page);
        }
        let n = budget.pages.min(tiles.len());
        let mut overhang = [0; 3];
        for b in blocks.iter().flat_map(|b| b.boxes) {
            for i in 0..3 {
                let extra = (-b[i]).max(b[i + 3] - 16.) / 16.;
                let whole = extra as i32;
                overhang[i] =
                    overhang[i].max(whole.saturating_add(i32::from(extra > f64::from(whole))));
            }
        }
        let mut world = Self {
            overhang,
            sky: sky::Sky::new(sky_capacity, budget.steps)?,
            frames,
            revision,
            blocks,
            tiles,
            budget,
            live,
            staged: (0..n)
                .map(|_| Page::new(budget.quads))
                .collect::<Result<_, _>>()?,
            dirty: Vec::with_capacity(n),
            slots: vec![None; tiles.len()],
            mesher: Mesher::new(budget.quads)?,
            edits: Vec::new(),
            patch: Vec::new(),
            next: Vec::new(),
            cut: revision.revision,
            queue: Vec::new(),
        };
        for (i, t) in tiles.iter().enumerate() {
            if t.base.is_some() {
                world.remesh(i, true)?;
            }
        }
        world.illuminate(true, &mut || false)?;
        Ok(world)
    }
    pub fn revision(&self) -> Revision<'a> {
        self.revision
    }
    pub fn geometry(&self, tile: usize) -> Option<(&Brick, &[Quad])> {
        self.tiles.get(tile)?.base?;
        let p = &self.live[tile];
        Some((&p.brick, &p.quads))
    }
    pub fn light_page(&self, tile: usize) -> Option<&[u8]> {
        self.tiles.get(tile)?.base?;
        Some(&self.live[tile].light)
    }
    pub(crate) fn lookup(&self, key: Cell) -> Result<Option<usize>, Error> {
        match self.tiles.binary_search_by_key(&key, |t| t.index()) {
            Ok(i) if self.tiles[i].base.is_none() => Err(Error::Unavailable),
            Ok(i) => Ok(Some(i)),
            Err(_) => Ok(None),
        }
    }
    pub fn cell(&self, p: Cell) -> Result<u16, Error> {
        let (k, j) = p.address();
        Ok(self.lookup(k)?.map_or(0, |i| self.live[i].ids[j]))
    }
    pub(crate) fn page(&self, i: usize) -> &Page {
        self.slots[i].map_or(&self.live[i], |s| &self.staged[s])
    }
    pub(crate) fn touch(&mut self, i: usize, geometry: bool) -> Result<&mut Page, Error> {
        let s = if let Some(s) = self.slots[i] {
            s
        } else {
            let s = self.dirty.len();
            let page = self.staged.get_mut(s).ok_or(Error::Capacity)?;
            page.copy(&self.live[i]);
            self.dirty.push(Dirty {
                tile: i,
                geometry: false,
            });
            self.slots[i] = Some(s);
            s
        };
        self.dirty[s].geometry |= geometry;
        Ok(&mut self.staged[s])
    }
    fn remesh(&mut self, i: usize, initial: bool) -> Result<(), Error> {
        let mut neighbors = [None; 6];
        for (d, n) in neighbors.iter_mut().enumerate() {
            let key = adjacent(self.tiles[i].index(), d)?;
            if let Ok(t) = self.tiles.binary_search_by_key(&key, |t| t.index())
                && self.tiles[t].base.is_some()
            {
                *n = Some(t);
            }
        }
        let halos = neighbors.map(|n| n.map(|t| self.page(t).brick.clone()));
        let page = if initial {
            &mut self.live[i]
        } else {
            &mut self.staged[self.slots[i].unwrap()]
        };
        page.mesh(self.blocks, halos, &mut self.mesher)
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
        if cancel() {
            return Err(Error::Cancelled);
        }
        if self.edits.len() > self.budget.edits {
            return Err(Error::Capacity);
        }
        self.edits.sort_unstable_by_key(|e| e.cell);
        for d in self.dirty.drain(..) {
            self.slots[d.tile] = None;
        }
        for idx in 0..self.edits.len() {
            let e = self.edits[idx];
            if cancel() {
                return Err(Error::Cancelled);
            }
            if e.after as usize > self.blocks.len()
                || restore.is_none() && (e.before == 0) == (e.after == 0)
                || idx > 0 && self.edits[idx - 1].cell == e.cell
            {
                return Err(Error::Invalid);
            }
            if self.cell(e.cell)? != e.before {
                return Err(Error::Stale);
            }
            let (k, j) = e.cell.address();
            let i = self.lookup(k)?.ok_or(Error::Unavailable)?;
            let base = self.tiles[i].base.unwrap()[j];
            let after = self.resolve(self.logical(e.after), base)?;
            self.edits[idx].after = after;
            self.touch(i, true)?.ids[j] = after;
            for d in 0..6 {
                let key = adjacent(e.cell, d)?.address().0;
                if key != k {
                    if let Some(n) = self.lookup(key)? {
                        self.touch(n, true)?;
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
            self.remesh(self.dirty[s].tile, false)?;
        }
        self.illuminate(false, cancel)?;
        self.relight(cancel)?;
        self.relight_ground(cancel)?;
        self.touch_lattice()?;
        self.reserve_patch()?;
        Ok(Pending {
            world: self,
            restore,
        })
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
    pub fn geometry(&self, slot: usize) -> Option<(&Brick, &[Quad])> {
        self.dirty().get(slot)?;
        let p = &self.world.staged[slot];
        Some((&p.brick, &p.quads))
    }
    pub fn light(&self, slot: usize) -> Option<&[u8]> {
        self.dirty().get(slot)?;
        Some(&self.world.staged[slot].light)
    }
    pub fn commit(self, uploaded: usize, occupants: &[Bounds]) -> Result<Revision<'a>, Error> {
        let w = self.world;
        if uploaded != w.dirty.len() {
            return Err(Error::Cancelled);
        }
        w.clear(occupants)?;
        for (s, d) in w.dirty.drain(..).enumerate() {
            core::mem::swap(&mut w.live[d.tile], &mut w.staged[s]);
            w.slots[d.tile] = None;
        }
        core::mem::swap(&mut w.patch, &mut w.next);
        w.cut = self.restore.unwrap_or(w.cut + 1);
        w.revision.revision += 1;
        Ok(w.revision)
    }
}
