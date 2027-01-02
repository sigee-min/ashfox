use crate::*;
use alloc::{borrow::Cow, collections::BTreeSet, vec, vec::Vec};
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
    pub openings: Vec<(u16, [u8; 6])>,
    pub sky: Cow<'a, [u8]>,
    pub ground: Option<Vec<u16>>,
    pub brick: Brick,
    pub mapping: Vec<(u16, u16)>,
    pub quads: Vec<Quad>,
    pub ends: [u32; 13],
}
impl Page<'_> {
    fn new(brick: Brick) -> Self {
        Self {
            section_state: 0,
            ids: Cow::Borrowed(&[0; CELLS]),
            light: Cow::Borrowed(&[0; CELLS]),
            openings: Vec::new(),
            sky: Cow::Borrowed(&[255; CELLS]),
            ground: None,
            brick,
            mapping: Vec::new(),
            quads: Vec::new(),
            ends: [0; 13],
        }
    }
    fn empty() -> Result<Self, Error> {
        Ok(Self::new(Brick::empty(Arc::new(Palette::decode(&[0; 5])?))))
    }
    fn copy(&mut self, src: &Self) {
        self.section_state = src.section_state;
        self.light.clone_from(&src.light);
        self.openings.clone_from(&src.openings);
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

pub struct Projection<'a> {
    directory: Arc<Directory<'a>>,
    pub(crate) provisional: Vec<usize>,
    pub(crate) apertures: aperture::Apertures,
    revision: Revision<'a>,
    pub(crate) budget: Budget,
    pub(crate) live: Pages<'a>,
    pub(crate) staged: Vec<Page<'a>>,
    pub(crate) dirty: Vec<Dirty>,
    slots: Vec<Option<usize>>,
    mesher: Mesher,
    pub(crate) edits: Vec<Edit>,
    pub(crate) queue: Vec<(Cell, u16)>,
}

impl<'a> core::ops::Deref for Projection<'a> {
    type Target = Directory<'a>;
    fn deref(&self) -> &Self::Target {
        &self.directory
    }
}
pub struct Draw<'w, 'a> {
    pub(crate) world: &'w mut Projection<'a>,
    revision: Revision<'a>,
    directory: Arc<Directory<'a>>,
}

impl<'a> World<'a> {
    // Preserve directory ordinals. The lighting and meshing traversals see only
    // their own committed inputs, including border halos shared with physics.
    fn projection_directory(&self) -> Arc<Directory<'a>> {
        let mut directory = self.directory.clone();
        if self.tiles.iter().any(|t| t.demand == Demand::Simulation) {
            for tile in &mut Arc::make_mut(&mut directory).tiles {
                if tile.demand == Demand::Simulation {
                    tile.base = None;
                }
            }
        }
        directory
    }
}

impl<'a> Projection<'a> {
    pub fn subscribe(snapshot: &World<'a>, budget: Budget) -> Result<Self, Error> {
        let directory = snapshot.projection_directory();
        let tiles = &directory.tiles;
        let blocks = snapshot.blocks;
        let count = tiles.iter().filter(|t| t.base.is_some()).count();
        let mut live = Pages::default();
        live.data
            .try_reserve_exact(count)
            .map_err(|_| Error::Capacity)?;
        live.slots
            .try_reserve_exact(tiles.len())
            .map_err(|_| Error::Capacity)?;
        let mut section_state = 0;
        for (i, tile) in tiles.iter().enumerate() {
            if i == 0 || tiles[i - 1].placement.id != tile.placement.id {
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
            if let Some(ids) = tile.base {
                let mut page = Page::empty()?;
                tile.lighting.load(&mut page)?;
                page.section_state = if i < snapshot.baked { section_state } else { 0 };
                page.ids = Cow::Borrowed(ids);
                page.repack(blocks, &[])?;
                live.slots.push(live.data.len() as u32);
                live.data.push(page);
            } else {
                live.slots.push(u32::MAX);
            }
        }
        let n = budget.pages.min(count);

        let mut world = Self {
            directory: directory.clone(),
            revision: snapshot.revision(),
            provisional: (snapshot.baked..tiles.len())
                .filter(|&i| tiles[i].base.is_some())
                .collect(),
            apertures: aperture::Apertures::index(blocks)?,
            budget,
            live,
            staged: (0..n).map(|_| Page::empty()).collect::<Result<_, _>>()?,
            dirty: Vec::with_capacity(n),
            slots: vec![None; count],
            mesher: Mesher::pooled(budget.records)?,
            edits: Vec::new(),
            queue: Vec::new(),
        };
        for (i, t) in tiles.iter().enumerate() {
            if t.demand == Demand::Draw && t.base.is_some() {
                world.remesh(i, true, &[])?;
            }
        }
        for (i, t) in tiles.iter().enumerate() {
            if t.demand == Demand::Draw && t.base.is_some() {
                world.conform(i, true)?;
            }
        }
        world.illuminate(true, &mut || false)?;
        world.relight(true, &mut || false)?;

        for &e in snapshot.changes() {
            let key = e.cell.address().0;
            match snapshot.lookup(key) {
                Ok(Some(i)) if tiles[i].base.is_some() => world.edits.push(e),
                Err(Error::Unavailable)
                    if tiles.iter().any(|t| {
                        t.demand == Demand::Draw
                            && t.placement.id == key.0
                            && (0..3).all(|a| t.key[a].abs_diff(key.1[a]) <= 1)
                    }) =>
                {
                    return Err(Error::Unavailable);
                }
                _ => {}
            }
        }
        if !world.edits.is_empty() {
            // No picture stands yet, so the replay is bounded by the resident
            // pages. Only a transaction beside a live picture has a reserve.
            world.budget.pages = usize::MAX;
            world.project(snapshot, &mut || false)?;
            world.publish();
            world.budget.pages = budget.pages;
            world.staged.truncate(n);
        }
        world.provisional.clear();
        Ok(world)
    }
    pub fn consume(
        &mut self,
        snapshot: &World<'a>,
        diff: &WorldDiff,
    ) -> Result<Draw<'_, 'a>, Error> {
        let revision = snapshot.revision();
        if !self.same_cover(snapshot)
            || self.revision
                != (Revision {
                    revision: diff.base,
                    ..revision
                })
            || diff.result != revision.revision
            || diff.generation != revision.generation
        {
            return Err(Error::Stale);
        }
        let draw = Draw {
            world: self,
            revision,
            directory: snapshot.projection_directory(),
        };
        draw.world.edits.clear();
        for e in &diff.cells {
            let k = e.cell.address().0;
            if matches!(snapshot.lookup(k), Ok(Some(i)) if snapshot.tiles[i].demand == Demand::Simulation)
                || draw.world.air_owner(k) == Some(Demand::Simulation)
                    && draw.world.lookup(k).ok().flatten().is_none()
            {
                continue;
            }
            draw.world.edits.push(*e);
        }
        draw.world
            .live
            .slots
            .resize(draw.directory.tiles.len(), u32::MAX);
        draw.world.project(snapshot, &mut || false)?;
        Ok(draw)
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
        self.apertures.bytes()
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
                        + page.openings.capacity() * size_of::<(u16, [u8; 6])>()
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
    pub fn geometry(&self, tile: usize) -> Option<Geometry<'_>> {
        self.tiles.get(tile)?.base?;
        if self.tiles[tile].demand != Demand::Draw {
            return None;
        }
        let p = &self.live[tile];
        Some((&p.brick, &p.quads, &p.ends))
    }
    pub fn light_page(&self, tile: usize) -> Option<&[u8]> {
        self.tiles.get(tile)?.base?;
        Some(&self.live[tile].light)
    }

    fn insert_page(&mut self, key: Cell, i: usize) -> Result<usize, Error> {
        let mut page = Page::empty()?;
        Lighting::Ground(&[0, 0]).load(&mut page)?;
        page.repack(self.directory.blocks, &[])?;
        Arc::make_mut(&mut self.directory).insert_at(key, Demand::Draw, i)?;
        self.live.slots[i] = self.resident() as u32;
        self.live.data.push(page);
        self.slots.push(None);
        self.provisional.push(i);
        Ok(i)
    }
    fn release_page(&mut self, i: usize) {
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
            self.release_page(i);
            Arc::make_mut(&mut self.directory).release(i);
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
            let brick = self.directory.tiles[i].index();
            if s == self.staged.len() && s < self.budget.pages {
                self.staged.push(Page::empty()?);
            }
            let page = self.staged.get_mut(s).ok_or(Error::BrickCapacity {
                tile: i,
                brick,
                stage: PageStage::Reserve,
                resource: PageResource::TransactionPages,
                required: s + 1,
                available: self.budget.pages,
            })?;
            self.mesher.target = Some((i, brick, PageStage::Reserve));
            self.mesher
                .reserve(&mut page.quads, self.live[i].quads.len())?;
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
    fn incident(&self, i: usize) -> impl Iterator<Item = (usize, [i32; 3])> + '_ {
        incident(self.tiles[i].index()).filter_map(move |(pos, delta)| {
            let n = self.lookup(pos).ok()??;
            (self.tiles[n].demand == Demand::Draw).then_some((n, delta))
        })
    }

    fn conform(&mut self, i: usize, initial: bool) -> Result<(), Error> {
        if self.tiles[i].demand != Demand::Draw || self.page(i).quads.is_empty() {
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
        self.mesher.target = Some((i, self.directory.tiles[i].index(), PageStage::Finish));
        self.mesher
            .finish(&mut page.quads, &mut page.ends, border.points)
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
        if self.tiles[i].demand != Demand::Draw {
            return Ok(());
        }
        let mut neighbors = [None; 6];
        for (d, n) in neighbors.iter_mut().enumerate() {
            let key = adjacent(self.tiles[i].index(), d)?;
            *n = self.lookup(key)?;
        }
        let halos = neighbors.map(|n| n.map(|t| self.page(t).brick.clone()));
        let own = &self.page(i).brick;
        let crowns = own.palette.states.iter().any(|s| s.crown).then(|| {
            let mut halo = [const { None }; 27];
            for (key, [x, y, z]) in incident(self.tiles[i].index()) {
                let n = self.lookup(key).ok().flatten();
                halo[(13 + x + 3 * y + 9 * z) as usize] = n.map(|t| self.page(t).brick.clone());
            }
            (self.tiles[i], halo)
        });
        let page = if initial {
            &mut self.live[i]
        } else {
            &mut self.staged[self.slots[self.live.slots[i] as usize].unwrap()]
        };
        self.mesher.target = Some((i, self.directory.tiles[i].index(), PageStage::Mesh));
        page.mesh(
            self.directory.blocks,
            halos,
            crowns,
            &mut self.mesher,
            extra,
        )
    }
    fn shape(&self, id: u16) -> Option<(Block<'a>, &'a Palette, &'a State)> {
        let block = self.blocks[id.checked_sub(1)? as usize];
        let p = block.palette?;
        Some((block, p, p.state(block.state)?))
    }
    fn contact(&self, id: u16, d: usize) -> impl Iterator<Item = ([[f32; 2]; 2], u32)> + '_ {
        let axis = d / 2;
        self.shape(id).into_iter().flat_map(move |(_, p, state)| {
            state.boxes().iter().filter_map(move |b| {
                if [b.low, b.high][d % 2][axis] != 64 * (d % 2) as u8 {
                    return None;
                }
                let sides = [(axis + 1) % 3, (axis + 2) % 3];
                let bounds = [b.low, b.high].map(|end| sides.map(|a| fraction(p, end[a])));
                Some((bounds, p.faces[b.faces[d] as usize].rule))
            })
        })
    }

    fn project(
        &mut self,
        snapshot: &World<'a>,
        cancel: &mut dyn FnMut() -> bool,
    ) -> Result<(), Error> {
        for idx in 0..self.edits.len() {
            let e = self.edits[idx];
            let after = e.after;
            let (k, j) = e.cell.address();
            let i = match self.lookup(k)? {
                Some(i) => i,
                None if e.after != 0 && self.air_owner(k) == Some(Demand::Draw) => {
                    self.insert_page(k, snapshot.lookup(k)?.ok_or(Error::Unavailable)?)?
                }
                None => return Err(Error::Unavailable),
            };
            self.touch(i, true)?.ids.to_mut()[j] = after;
            // Leaves open toward anything but leaves and solid blocks. The next leaf shows a strip
            // of its wall beside such a side, so an edit reaches the crowns across one edge.
            let [old, new] = [e.before, after].map(|id| {
                self.shape(id).map_or(0, |(b, p, s)| {
                    u8::from(b.crown(p, s)) * 2 + u8::from(s.opaque)
                })
            });
            if old != new {
                for (near, _) in incident(e.cell) {
                    let (key, j) = near.address();
                    if key != k
                        && let Ok(Some(n)) = self.lookup(key)
                        && self.tiles[n].demand == Demand::Draw
                        && self.live[n].brick.at(j).is_some_and(|s| s.crown)
                    {
                        self.touch(n, true)?;
                    }
                }
            }
            for d in 0..6 {
                let (key, j) = adjacent(e.cell, d)?.address();
                if key != k {
                    if let Some(n) = self.lookup(key)? {
                        if self.tiles[n].demand == Demand::Draw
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
        for s in 0..self.dirty.len() {
            let page = &mut self.staged[s];
            if !page.update(
                &self.edits,
                self.directory.tiles[self.dirty[s].tile].index(),
            )? {
                page.repack(self.directory.blocks, &[])?;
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
        self.relight(false, cancel)?;
        self.relight_ground(cancel)?;
        self.touch_lattice()?;
        Ok(())
    }

    fn publish(&mut self) {
        let w = self;
        for (s, d) in w.dirty.drain(..).enumerate() {
            core::mem::swap(&mut w.live[d.tile], &mut w.staged[s]);
            w.mesher.release(&mut w.staged[s].quads);
            w.slots[w.live.slots[d.tile] as usize] = None;
        }
        w.provisional.clear();
        // The upload fence has been acknowledged. Preserve all other draw ordinals.
        for i in w.baked..w.tiles.len() {
            if w.live.slots[i] != u32::MAX && w.live[i].ids.iter().all(|&id| id == 0) {
                w.release_page(i);
            }
        }
    }
}
impl Drop for Draw<'_, '_> {
    fn drop(&mut self) {
        self.world.discard()
    }
}
impl<'a> Draw<'_, 'a> {
    pub fn current(&self) -> &Projection<'a> {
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

    pub fn publish(self) -> Revision<'a> {
        self.world.publish();
        self.world.directory = self.directory.clone();
        self.world.revision = self.revision;
        self.revision
    }
}

// A shared line can belong to a face or edge neighbour, never a corner.
fn incident(key: Cell) -> impl Iterator<Item = (Cell, [i32; 3])> {
    (0..27).filter_map(move |k: i32| {
        let delta = [k % 3 - 1, k / 3 % 3 - 1, k / 9 - 1];
        if !(1..=2).contains(&delta.iter().map(|x| x.abs()).sum::<i32>()) {
            return None;
        }
        let pos = Cell(key.0, core::array::from_fn(|a| key.1[a] + delta[a]));
        Some((pos, delta))
    })
}

/// Check one authored structure with its complete section dictionary and halos.
/// The build needs no linked gameplay catalogue, light bake or placement copies.
pub fn check_pages(bricks: Vec<([i32; 3], Brick)>) -> Result<(), Error> {
    if bricks
        .windows(2)
        .any(|pair| pair[0].1.palette().fractions() != pair[1].1.palette().fractions())
    {
        return Err(Error::Palette);
    }
    let mut worker = Mesher::pooled(Limits::DEFAULT.bytes / size_of::<Quad>())?;
    let mut index = alloc::collections::BTreeMap::new();
    let mut pages = Vec::with_capacity(bricks.len());
    for (key, brick) in bricks {
        if key.iter().any(|v| v.checked_mul(16).is_none())
            || index.insert(key, pages.len()).is_some()
        {
            return Err(Error::Coordinate);
        }
        pages.push(Page::new(brick));
    }
    for (&key, &i) in &index {
        let cell = Cell(0, key);
        let mut neighbors = [const { None }; 6];
        for (d, n) in neighbors.iter_mut().enumerate() {
            *n = index
                .get(&adjacent(cell, d)?.1)
                .map(|&j| pages[j].brick.clone());
        }
        worker.target = Some((i, cell, PageStage::Mesh));
        let page = &mut pages[i];
        page.ends = worker.page(
            &page.brick,
            neighbors.each_ref().map(Option::as_ref),
            None,
            &mut page.quads,
        )?;
    }
    for (&key, &i) in &index {
        let cell = Cell(0, key);
        let mut border = mesh::Boundary::default();
        for (pos, delta) in incident(cell) {
            if let Some(&j) = index.get(&pos.1) {
                border.collect(delta, &pages[j], &pages[i]);
            }
        }
        worker.target = Some((i, cell, PageStage::Finish));
        let page = &mut pages[i];
        worker.finish(&mut page.quads, &mut page.ends, border.points)?;
    }
    Ok(())
}
