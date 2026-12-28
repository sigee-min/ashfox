use crate::*;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct CellValue {
    pub block_id: u16,
    pub facing: u8,
    pub state: u8,
}

impl CellValue {
    pub fn packed(self) -> Result<u8, Error> {
        if self.facing >= 4
            || self.state >= 16
            || self.block_id == 0 && (self.facing | self.state) != 0
        {
            return Err(Error::Invalid);
        }
        Ok(self.state << 2 | self.facing)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DeltaCell {
    pub cell: Cell,
    pub value: CellValue,
}
pub struct Delta<'a> {
    pub world: &'a str,
    pub digest: &'a str,
    pub revision: u64,
    pub cells: &'a [DeltaCell],
}

impl<'a> World<'a> {
    pub fn block_id(&self, name: &str) -> Option<u16> {
        self.definitions
            .binary_search_by_key(&name, |&i| self.blocks[i as usize].name)
            .ok()
            .map(|i| i as u16 + 1)
    }
    pub fn value(&self, id: u16) -> Result<CellValue, Error> {
        if id == 0 {
            return Ok(CellValue::default());
        }
        let b = self.blocks.get(id as usize - 1).ok_or(Error::Palette)?;
        let block_id = self.definitions.partition_point(|&i| i < id) as u16;
        let bits = if b.palette.is_none() {
            b.state as u8
        } else {
            0
        };
        Ok(CellValue {
            block_id,
            facing: bits & 3,
            state: bits >> 2,
        })
    }
    pub fn resolve(&self, value: CellValue, base: u16) -> Result<u16, Error> {
        let bits = value.packed()?;
        if value == self.value(base)? {
            return Ok(base);
        }
        if value.block_id == 0 {
            return Ok(0);
        }
        let i = *self
            .definitions
            .get(value.block_id as usize - 1)
            .ok_or(Error::Palette)? as usize;
        self.blocks[i..]
            .iter()
            .take_while(|b| b.name == self.blocks[i].name)
            .position(|b| match b.palette {
                None => b.state == u16::from(bits),
                Some(p) => bits == 0 && !p.state(b.state).unwrap().covered,
            })
            .map(|offset| (i + offset + 1) as u16)
            .ok_or(Error::Palette)
    }
    pub fn base(&self, p: Cell) -> Result<u16, Error> {
        let (k, j) = p.address();
        match self.lookup(k)? {
            Some(i) => Ok(self.tiles[i].base.unwrap()[j]),
            None if self.air_owner(k) == Some(true) => Ok(0),
            None => Err(Error::Unavailable),
        }
    }
    pub fn cut(&self) -> u64 {
        self.cut
    }
    pub fn delta(&self) -> impl ExactSizeIterator<Item = DeltaCell> + '_ {
        self.patch.iter().map(move |e| DeltaCell {
            cell: e.cell,
            value: self.value(e.after).unwrap(),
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
            let after = self.resolve(row.value, base)?;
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
