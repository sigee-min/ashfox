use crate::*;

#[derive(Clone, Copy)]
pub struct Light {
    pub emission: u8,
    /// Loss on entry. 255 blocks incoming light. Air loses one.
    pub loss: u8,
}

pub(crate) fn position(key: Cell, j: usize) -> Cell {
    let offset = [j % 16, j / 256, j / 16 % 16];
    Cell(
        key.0,
        core::array::from_fn(|a| key.1[a] * 16 + offset[a] as i32),
    )
}

impl World<'_> {
    fn optical(&self, id: u16) -> Light {
        if id == 0 {
            Light {
                emission: 0,
                loss: 1,
            }
        } else {
            self.blocks[id as usize - 1].light
        }
    }
    pub fn light(&self, p: Cell) -> Result<u8, Error> {
        let (k, j) = p.address();
        Ok(self.lookup(k)?.map_or(0, |i| self.live[i].light[j]))
    }
    pub(crate) fn enqueue(&mut self, p: Cell, old: u16) -> Result<(), Error> {
        if self.queue.len() >= self.budget.steps {
            return Err(Error::Capacity);
        }
        self.queue.try_reserve(1).map_err(|_| Error::Capacity)?;
        self.queue.push((p, old));
        Ok(())
    }
    pub(crate) fn locate(&self, p: Cell, initial: bool) -> Result<Option<(usize, usize)>, Error> {
        let (k, j) = p.address();
        match self.lookup(k) {
            Err(Error::Unavailable) if initial => Ok(None),
            r => Ok(r?.map(|i| (i, j))),
        }
    }
    pub(super) fn illuminate(
        &mut self,
        initial: bool,
        cancel: &mut dyn FnMut() -> bool,
    ) -> Result<(), Error> {
        self.queue.clear();
        if initial {
            for i in 0..self.tiles.len() {
                if self.tiles[i].base.is_none() {
                    continue;
                }
                for j in 0..CELLS {
                    let level = self.optical(self.live[i].ids[j]).emission;
                    if level != 0 {
                        self.live[i].light.to_mut()[j] = level;
                        self.enqueue(position(self.tiles[i].index(), j), level.into())?;
                    }
                }
            }
        } else {
            self.remove_light(cancel)?;
        }
        // All removed cells now have a lower bound. Flood only strict increases.
        let mut head = 0;
        while head < self.queue.len() {
            if cancel() {
                return Err(Error::Cancelled);
            }
            let (p, _) = self.queue[head];
            head += 1;
            let (i, j) = self.locate(p, initial)?.unwrap();
            let level = self.page(i).light[j];
            if level <= 1 {
                continue;
            }
            for d in 0..6 {
                let mut neighbors = self.neighbors(p, d, initial)?;
                while let Some((q, _)) = neighbors.next(self)? {
                    let (t, k) = self.locate(q, initial)?.unwrap();
                    let page = self.page(t);
                    let value = level.saturating_sub(self.optical(page.ids[k]).loss);
                    if value > page.light[k] {
                        let target = if initial {
                            &mut self.live[t]
                        } else {
                            self.touch(t, false)?
                        };
                        target.light.to_mut()[k] = value;
                        self.enqueue(q, value.into())?;
                    }
                }
            }
        }
        Ok(())
    }
    fn remove_light(&mut self, cancel: &mut dyn FnMut() -> bool) -> Result<(), Error> {
        for n in 0..self.edits.len() {
            let p = self.edits[n].cell;
            let (i, j) = self.locate(p, false)?.unwrap();
            let old = self.page(i).light[j];
            self.touch(i, false)?.light.to_mut()[j] = 0;
            self.enqueue(p, old.into())?;
        }
        let mut head = 0;
        while head < self.queue.len() {
            if cancel() {
                return Err(Error::Cancelled);
            }
            let (p, old) = self.queue[head];
            head += 1;
            if old <= 1 {
                continue;
            }
            for d in 0..6 {
                let mut neighbors = self.neighbors(p, d, false)?;
                while let Some((q, _)) = neighbors.next(self)? {
                    let (i, j) = self.locate(q, false)?.unwrap();
                    let level = self.page(i).light[j];
                    if level != 0 && u16::from(level) < old {
                        self.touch(i, false)?.light.to_mut()[j] = 0;
                        self.enqueue(q, level.into())?;
                    }
                }
            }
        }
        // Re-seed from surviving boundaries, including alternative equal paths.
        for n in 0..self.queue.len() {
            let p = self.queue[n].0;
            let (i, j) = self.locate(p, false)?.unwrap();
            let Light { emission, loss } = self.optical(self.page(i).ids[j]);
            let mut level = emission;
            if loss != 255 {
                for d in 0..6 {
                    let mut neighbors = self.neighbors(p, d, false)?;
                    while let Some((q, _)) = neighbors.next(self)? {
                        let (t, k) = self.locate(q, false)?.unwrap();
                        level = level.max(self.page(t).light[k].saturating_sub(loss));
                    }
                }
            }
            self.touch(i, false)?.light.to_mut()[j] = level;
        }
        Ok(())
    }
}
