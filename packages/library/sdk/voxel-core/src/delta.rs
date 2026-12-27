use crate::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DeltaCell<'a> {
    pub cell: Cell,
    pub before: Option<&'a str>,
    pub after: Option<&'a str>,
}
/// Borrow only the validated AFXD v1 document's voxel projection.
pub struct Delta<'a> {
    pub world: &'a str,
    pub digest: &'a str,
    pub revision: u64,
    pub cells: &'a [DeltaCell<'a>],
}
impl<'a> World<'a> {
    fn resolve(&self, name: Option<&str>) -> Result<u16, Error> {
        match name {
            None => Ok(0),
            Some(name) => self
                .blocks
                .binary_search_by_key(&name, |b| b.name)
                .map(|i| i as u16 + 1)
                .map_err(|_| Error::Palette),
        }
    }
    fn base(&self, p: Cell) -> Result<u16, Error> {
        let (k, j) = p.address();
        let i = self.lookup(k)?.ok_or(Error::Unavailable)?;
        Ok(self.tiles[i].base.unwrap()[j])
    }
    pub fn cut(&self) -> u64 {
        self.cut
    }
    pub fn delta(&self) -> impl ExactSizeIterator<Item = DeltaCell<'a>> + '_ {
        let name = |id: u16| id.checked_sub(1).map(|i| self.blocks[i as usize].name);
        self.patch.iter().map(move |e| DeltaCell {
            cell: e.cell,
            before: name(e.before),
            after: name(e.after),
        })
    }
    pub fn restore(
        &mut self,
        cmd: Command<'_>,
        delta: Delta<'_>,
        occupants: &[Bounds],
        cancel: &mut dyn FnMut() -> bool,
    ) -> Result<Pending<'_, 'a>, Error> {
        self.validate(cmd)?;
        if delta.world != self.revision().world || delta.digest != self.revision().digest {
            return Err(Error::Stale);
        }
        if delta.revision >= 1 << 53
            || (delta.revision == 0 && !delta.cells.is_empty())
            || delta.cells.windows(2).any(|w| w[0].cell >= w[1].cell)
        {
            return Err(Error::Invalid);
        }
        if delta.cells.len() > self.budget.edits.min(65536) {
            return Err(Error::Capacity);
        }
        self.edits.clear();
        self.edits
            .try_reserve(delta.cells.len() + self.patch.len())
            .map_err(|_| Error::Capacity)?;
        for row in delta.cells {
            if cancel() {
                return Err(Error::Cancelled);
            }
            let cell = row.cell;
            let base = self.base(cell)?;
            if self.resolve(row.before)? != base {
                return Err(Error::Stale);
            }
            let after = self.resolve(row.after)?;
            if after == base {
                return Err(Error::Invalid);
            }
            let before = self.cell(cell)?;
            if before != after {
                self.edits.push(Edit {
                    cell,
                    before,
                    after,
                })
            }
        }
        for e in &self.patch {
            if delta
                .cells
                .binary_search_by_key(&e.cell, |r| r.cell)
                .is_err()
            {
                self.edits.push(Edit {
                    cell: e.cell,
                    before: e.after,
                    after: e.before,
                });
            }
        }
        self.prepare(Some(delta.revision), occupants, cancel)
    }
    pub(super) fn reserve_patch(&mut self) -> Result<(), Error> {
        self.next.clear();
        self.next
            .try_reserve(self.patch.len() + self.edits.len())
            .map_err(|_| Error::Capacity)?;
        let mut old = self.patch.iter().peekable();
        for e in &self.edits {
            while old.peek().is_some_and(|r| r.cell < e.cell) {
                self.next.push(*old.next().unwrap());
            }
            if old.peek().is_some_and(|r| r.cell == e.cell) {
                old.next();
            }
            let before = self.base(e.cell)?;
            if before != e.after {
                self.next.push(Edit { before, ..*e });
            }
        }
        self.next.extend(old.copied());
        if self.next.len() > self.budget.edits.min(65536) {
            return Err(Error::Capacity);
        }
        Ok(())
    }
}
