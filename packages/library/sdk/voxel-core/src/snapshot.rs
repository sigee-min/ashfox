use crate::*;
use alloc::vec::Vec;
use core::sync::atomic::{AtomicUsize, Ordering};

/// Per runtime, including candidates and roots pinned by readers and jobs.
/// Defaults allow eight simultaneous revisions within the 512 MiB host ceiling.
/// Shared storage is charged conservatively to every root that can retain it.
#[derive(Clone, Copy)]
pub struct Limits {
    pub revisions: usize,
    pub bytes: usize,
}
impl Limits {
    pub const DEFAULT: Self = Self {
        revisions: 8,
        bytes: 1 << 29,
    };
}
impl Default for Limits {
    fn default() -> Self {
        Self::DEFAULT
    }
}

/// Live reservations across independently verified generations of one runtime.
pub struct Pool {
    limits: Limits,
    roots: AtomicUsize,
    bytes: AtomicUsize,
}
/// Byte reservation released when its owner drops.
pub struct Charge {
    pool: Arc<Pool>,
    bytes: usize,
}
impl Drop for Charge {
    fn drop(&mut self) {
        self.pool.bytes.fetch_sub(self.bytes, Ordering::Release);
    }
}
pub(crate) struct Lease(Charge);
impl Drop for Lease {
    fn drop(&mut self) {
        self.0.pool.roots.fetch_sub(1, Ordering::Release);
    }
}
impl Pool {
    pub fn new(limits: Limits) -> Arc<Self> {
        Arc::new(Self {
            limits,
            roots: AtomicUsize::new(0),
            bytes: AtomicUsize::new(0),
        })
    }
    /// Storage retained by open generations, candidates and their readers.
    pub fn used(&self) -> usize {
        self.bytes.load(Ordering::Acquire)
    }
    pub fn charge(self: &Arc<Self>) -> Charge {
        Charge {
            pool: self.clone(),
            bytes: 0,
        }
    }
    pub(crate) fn reserve(self: &Arc<Self>, bytes: usize) -> Result<Lease, Error> {
        self.roots
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |n| {
                (n < self.limits.revisions).then(|| n + 1)
            })
            .map_err(|_| Error::Capacity)?;
        let mut lease = Lease(Charge {
            pool: self.clone(),
            bytes: 0,
        });
        lease.resize(bytes)?;
        Ok(lease)
    }
}
impl Lease {
    #[cfg(feature = "projection")]
    pub(crate) fn charge(&self) -> Charge {
        self.0.pool.charge()
    }
    pub fn reserve(&self, bytes: usize) -> Result<Self, Error> {
        self.0.pool.reserve(bytes)
    }
    pub fn resize(&mut self, bytes: usize) -> Result<(), Error> {
        self.0.resize(bytes)
    }
    pub fn grow(&mut self, extra: usize) -> Result<(), Error> {
        self.resize(self.0.bytes.checked_add(extra).ok_or(Error::Capacity)?)
    }
}
impl Charge {
    #[cfg(feature = "projection")]
    pub(crate) fn shrink(&mut self, bytes: usize) {
        self.bytes -= bytes;
        self.pool.bytes.fetch_sub(bytes, Ordering::Release);
    }
    pub fn pool(&self) -> &Arc<Pool> {
        &self.pool
    }
    pub fn grow(&mut self, extra: usize) -> Result<(), Error> {
        self.resize(self.bytes.checked_add(extra).ok_or(Error::Capacity)?)
    }
    pub fn resize(&mut self, bytes: usize) -> Result<(), Error> {
        self.pool
            .bytes
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |n| {
                (n - self.bytes)
                    .checked_add(bytes)
                    .filter(|&n| n <= self.pool.limits.bytes)
            })
            .map_err(|_| Error::Capacity)?;
        self.bytes = bytes;
        Ok(())
    }
}

// Binary search a short directory, then detach only the affected ordered leaves.
// The wire iterator walks leaves directly, including unloaded bricks.
const ROWS: usize = 128;
const LEAF_BYTES: usize =
    size_of::<Vec<Edit>>() + 4 * size_of::<usize>() + ROWS * size_of::<Edit>();
#[derive(Clone, Default)]
pub(crate) struct Patch {
    leaves: Vec<Arc<Vec<Edit>>>,
    pub len: usize,
}
impl Patch {
    pub fn iter(&self) -> impl Iterator<Item = &Edit> {
        self.leaves.iter().flat_map(|leaf| leaf.iter())
    }
    pub fn bytes(&self) -> usize {
        self.leaves.len() * LEAF_BYTES + self.leaves.capacity() * size_of::<usize>()
    }
    pub fn get(&self, mut i: usize) -> Option<&Edit> {
        for leaf in &self.leaves {
            if i < leaf.len() {
                return leaf.get(i);
            }
            i -= leaf.len();
        }
        None
    }
    pub fn put(&mut self, edit: Edit, credit: &mut Lease) -> Result<(), Error> {
        let mut i = self
            .leaves
            .partition_point(|leaf| leaf[0].cell <= edit.cell)
            .saturating_sub(1);
        if self.leaves.is_empty() {
            if edit.before == edit.after {
                return Ok(());
            }
            credit.grow(LEAF_BYTES)?;
            self.leaves.push(Arc::new(Vec::new()));
        }
        let leaf = Arc::make_mut(&mut self.leaves[i]);
        match leaf.binary_search_by_key(&edit.cell, |e| e.cell) {
            Ok(j) if edit.before == edit.after => {
                leaf.remove(j);
                self.len -= 1;
                if leaf.is_empty() {
                    self.leaves.remove(i);
                }
            }
            Ok(j) => leaf[j] = edit,
            Err(_) if edit.before == edit.after => (),
            Err(mut j) => {
                if leaf.len() == ROWS {
                    credit.grow(LEAF_BYTES)?;
                    let right = leaf.split_off(ROWS / 2);
                    self.leaves.insert(i + 1, Arc::new(right));
                    if j >= ROWS / 2 {
                        i += 1;
                        j -= ROWS / 2;
                    }
                }
                let leaf = Arc::make_mut(&mut self.leaves[i]);
                leaf.reserve_exact(ROWS - leaf.len());
                leaf.insert(j, edit);
                self.len += 1;
            }
        }
        Ok(())
    }
}

/// Host cue table indices in command order. The table lives for one notification.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CueRef {
    pub cell: Cell,
    pub index: usize,
}

pub struct WorldDiff {
    pub generation: u64,
    pub base: u64,
    pub result: u64,
    pub bricks: Vec<Cell>,
    pub cells: Vec<Edit>,
    pub cues: Vec<CueRef>,
    pub restored: bool,
}

/// A pin owns one complete root. Clones share the same generation reservation.
pub type Snapshot<'a> = Arc<World<'a>>;
pub struct Commit<'a> {
    pub snapshot: Snapshot<'a>,
    pub diff: WorldDiff,
}
