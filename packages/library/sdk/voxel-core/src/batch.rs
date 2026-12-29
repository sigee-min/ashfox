//! Borrowed input columns. Each lane owns a disjoint output range and its own route scratch.
use crate::*;
use alloc::vec::Vec;

/// One origin or lower corner per row. Omit upper corners for rays.
/// A sweep with zero displacement is an overlap test.
pub struct Casts<'a> {
    pub min: &'a [Point],
    pub max: Option<&'a [Point]>,
    pub displacement: &'a [Point],
    pub mask: &'a [u32],
}

impl Casts<'_> {
    pub fn at(&self, world: &World<'_>, i: usize) -> Result<Option<Hit>, Error> {
        self.at_attached(world, i, |_| true)
    }
    /// Resolve placement membership from the same root as the voxel data.
    pub fn at_attached(
        &self,
        world: &World<'_>,
        i: usize,
        attached: impl Fn(u64) -> bool,
    ) -> Result<Option<Hit>, Error> {
        world.cast(
            *self.min.get(i).ok_or(Error::Length)?,
            self.max
                .map(|m| m.get(i).copied().ok_or(Error::Length))
                .transpose()?,
            *self.displacement.get(i).ok_or(Error::Length)?,
            *self.mask.get(i).ok_or(Error::Length)?,
            attached,
        )
    }
}

pub struct Routes<'a> {
    pub from: &'a [Cell],
    pub to: &'a [Cell],
    pub network: &'a [Network],
}

/// Reusable across rows. A larger cover requires a new reservation.
pub struct RouteScratch {
    seen: Vec<u64>,
    queue: Vec<Visit>,
}
impl World<'_> {
    pub fn route_scratch(&self, visits: usize) -> Result<RouteScratch, Error> {
        let words = self.resident().checked_mul(WORDS).ok_or(Error::Capacity)?;
        let mut seen = Vec::new();
        let mut queue = Vec::new();
        let rows = visits.min(self.budget.steps);
        seen.try_reserve_exact(words).map_err(|_| Error::Capacity)?;
        queue.try_reserve_exact(rows).map_err(|_| Error::Capacity)?;
        seen.resize(words, 0);
        queue.resize(rows, Visit::default());
        Ok(RouteScratch { seen, queue })
    }
}

impl Routes<'_> {
    /// Writes the complete origin-to-goal path or no path. Unused tail cells are unspecified.
    pub fn at(
        &self,
        world: &World<'_>,
        i: usize,
        scratch: &mut RouteScratch,
        path: &mut [Cell],
    ) -> Result<Option<usize>, Error> {
        let Some(mut index) = world.route(
            *self.from.get(i).ok_or(Error::Length)?,
            *self.to.get(i).ok_or(Error::Length)?,
            *self.network.get(i).ok_or(Error::Length)?,
            &mut scratch.seen,
            &mut scratch.queue,
        )?
        else {
            return Ok(None);
        };
        let mut len = 0;
        loop {
            let row = scratch.queue[index];
            *path.get_mut(len).ok_or(Error::Capacity)? = row.cell;
            len += 1;
            let Some(parent) = row.parent else { break };
            index = parent;
        }
        path[..len].reverse();
        Ok(Some(len))
    }
}
