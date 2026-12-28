use crate::*;

#[derive(Clone, Copy)]
pub struct Anchor {
    pub id: u64,
    pub support: Cell,
    pub required: u16,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Network {
    Openings,
    Navigation,
}

#[derive(Default, Clone, Copy)]
pub struct Visit {
    pub cell: Cell,
    pub parent: Option<usize>,
}
impl World<'_> {
    pub fn anchored(&self, a: Anchor) -> Result<bool, Error> {
        Ok(a.required != 0 && self.cell(a.support)? == a.required)
    }
    fn ports(&self, p: Cell, network: Network) -> Result<u8, Error> {
        let (k, j) = p.address();
        let Some(t) = self.lookup(k)? else {
            return Ok(0);
        };
        let id = self.live[t].ids[j];
        if id == 0 {
            return Ok(63);
        }
        let b = self.blocks[id as usize - 1];
        Ok(match network {
            Network::Openings => b.openings,
            Network::Navigation => b.navigation,
        })
    }
    fn connections(
        &self,
        p: Cell,
        network: Network,
        mut visit: impl FnMut(usize, Cell) -> Result<(), Error>,
    ) -> Result<(), Error> {
        let ports = self.ports(p, network)?;
        for d in 0..6 {
            if ports & (1 << d) == 0 {
                continue;
            }
            let mut neighbors = self.neighbors(p, d, false)?;
            while let Some((q, back)) = neighbors.next(self)? {
                if self.ports(q, network)? & (1 << back) != 0 {
                    visit(d, q)?
                }
            }
        }
        Ok(())
    }
    pub fn links(&self, p: Cell, network: Network) -> Result<u8, Error> {
        let mut links = 0;
        self.connections(p, network, |d, _| {
            links |= 1 << d;
            Ok(())
        })?;
        Ok(links)
    }
    /// Scratch is one bit per resident cell and one row per visited node.
    /// Follow parent indices from the returned goal row back to the origin.
    pub fn route(
        &self,
        from: Cell,
        to: Cell,
        network: Network,
        seen: &mut [u64],
        queue: &mut [Visit],
    ) -> Result<Option<usize>, Error> {
        let Some((k, i)) = self.locate(from, false)? else {
            return Ok(None);
        };
        if self.ports(from, network)? == 0 || self.ports(to, network)? == 0 {
            return Ok(None);
        }
        let words = self.resident().checked_mul(WORDS).ok_or(Error::Capacity)?;
        let seen = seen.get_mut(..words).ok_or(Error::Capacity)?;
        seen.fill(0);
        seen[self.live.slots[k] as usize * WORDS + i / 64] |= 1 << (i % 64);
        *queue.first_mut().ok_or(Error::Capacity)? = Visit {
            cell: from,
            parent: None,
        };
        let (mut head, mut tail) = (0, 1);
        while head < tail {
            if head >= self.budget.steps {
                return Err(Error::Capacity);
            }
            let p = queue[head].cell;
            if p == to {
                return Ok(Some(head));
            }
            self.connections(p, network, |_, q| {
                let (t, j) = self.locate(q, false)?.unwrap();
                let word = &mut seen[self.live.slots[t] as usize * WORDS + j / 64];
                let bit = 1 << (j % 64);
                if *word & bit == 0 {
                    *word |= bit;
                    *queue.get_mut(tail).ok_or(Error::Capacity)? = Visit {
                        cell: q,
                        parent: Some(head),
                    };
                    tail += 1;
                }
                Ok(())
            })?;
            head += 1;
        }
        Ok(None)
    }
}
impl Pending<'_, '_> {
    /// Only anchors whose support changed need an instance visibility update.
    pub fn anchors<'b>(&'b self, anchors: &'b [Anchor]) -> impl Iterator<Item = (u64, bool)> + 'b {
        anchors.iter().filter_map(|a| {
            let i = self
                .world
                .edits
                .binary_search_by_key(&a.support, |e| e.cell)
                .ok()?;
            let e = self.world.edits[i];
            (a.required != 0 && (a.required == e.before || a.required == e.after))
                .then_some((a.id, a.required == e.after))
        })
    }
}
