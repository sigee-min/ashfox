#![no_std]
#![forbid(unsafe_code)]
#![doc = include_str!("../README.md")]

extern crate alloc;

#[cfg(feature = "projection")]
mod aperture;
mod batch;
#[cfg(feature = "spatial")]
pub mod contact;
pub use batch::*;

#[cfg(feature = "projection")]
mod compact;
mod delta;
#[cfg(feature = "projection")]
mod ground;
#[cfg(feature = "projection")]
mod lattice;
#[cfg(feature = "projection")]
mod light;
#[cfg(feature = "projection")]
mod mesh;
mod navigation;
mod projection;
mod query;
mod residency;
#[cfg(feature = "projection")]
mod shade;
#[cfg(feature = "projection")]
mod sky;
mod snapshot;
pub use snapshot::{Commit, CueRef, Limits, Snapshot, WorldDiff};
#[cfg(feature = "projection")]
mod subscriber;
#[cfg(feature = "projection")]
pub use subscriber::*;
mod transaction;
#[cfg(feature = "projection")]
mod visibility;
mod wire;
#[cfg(feature = "projection")]
pub use visibility::RoomView;

use alloc::sync::Arc;
pub use delta::*;
#[cfg(feature = "projection")]
pub use ground::diffuse_sky;
#[cfg(feature = "projection")]
pub use lattice::ground_vertices;
#[cfg(feature = "projection")]
pub use sky::SkyBake;

#[cfg(feature = "projection")]
pub use mesh::{Mesher, PAGE_RECORDS, Quad, quad_owner};
pub use navigation::*;
pub use projection::Cell;
pub use query::*;
pub use residency::*;

pub use transaction::*;
pub use wire::{Cuboid, Face, Palette, Placement, State};

pub const SIDE: usize = 16;
pub const CELLS: usize = SIDE * SIDE * SIDE;
const WORDS: usize = CELLS / 64;
pub const BRICK_BYTES: usize = WORDS * 8 + CELLS * 2;
type Mask = [u64; WORDS];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    Length,
    Palette,
    Occupancy,
    Coordinate,
    Capacity,
    Stale,
    Invalid,
    Unavailable,
    MissingSky {
        owner: u64,
        brick: [i32; 3],
        sample: [i32; 3],
    },
    Obstructed,
    Cancelled,
    BrickCapacity {
        tile: usize,
        brick: Cell,
        stage: PageStage,
        resource: PageResource,
        required: usize,
        available: usize,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PageStage {
    Reserve,
    Mesh,
    Finish,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PageResource {
    Records,
    ResidentRecords,
    TransactionPages,
}

#[derive(Clone)]
struct Grid {
    #[cfg(feature = "projection")]
    crown_faces: u16,
    cells: [u16; CELLS],
    occupied: Mask,
    opaque: Mask,
}

/// Clone to instantiate an archetype. Existing palette entries stay immutable.
#[derive(Clone)]
pub struct Brick {
    palette: Arc<Palette>,
    grid: Arc<Grid>,
}

impl Brick {
    pub fn empty(palette: Arc<Palette>) -> Self {
        Self {
            palette,
            grid: Arc::new(Grid {
                #[cfg(feature = "projection")]
                crown_faces: 0,
                cells: [0; CELLS],
                occupied: [0; WORDS],
                opaque: [0; WORDS],
            }),
        }
    }

    pub fn decode(palette: Arc<Palette>, bytes: &[u8]) -> Result<Self, Error> {
        if bytes.len() != BRICK_BYTES {
            return Err(Error::Length);
        }
        let (words, cells) = bytes.split_at(WORDS * 8);
        let mut brick = Self::empty(palette);
        for (i, pair) in cells.chunks_exact(2).enumerate() {
            brick.set(i, u16::from_le_bytes([pair[0], pair[1]]))?;
        }
        if brick
            .grid
            .occupied
            .iter()
            .flat_map(|word| word.to_le_bytes())
            .ne(words.iter().copied())
        {
            return Err(Error::Occupancy);
        }
        Ok(brick)
    }

    pub fn write(&self, bytes: &mut [u8]) -> Result<(), Error> {
        if bytes.len() != BRICK_BYTES {
            return Err(Error::Length);
        }
        let (words, cells) = bytes.split_at_mut(WORDS * 8);
        for (dst, value) in words.chunks_exact_mut(8).zip(&self.grid.occupied) {
            dst.copy_from_slice(&value.to_le_bytes());
        }
        for (dst, value) in cells.chunks_exact_mut(2).zip(&self.grid.cells) {
            dst.copy_from_slice(&value.to_le_bytes());
        }
        Ok(())
    }

    pub fn palette(&self) -> &Palette {
        &self.palette
    }
    pub fn cells(&self) -> &[u16; CELLS] {
        &self.grid.cells
    }
    pub fn occupancy(&self) -> &Mask {
        &self.grid.occupied
    }

    pub fn set(&mut self, index: usize, value: u16) -> Result<(), Error> {
        let old = self.grid.cells.get(index).ok_or(Error::Coordinate)?;
        if *old == value {
            return Ok(());
        }
        let opaque = if value == 0 {
            false
        } else {
            self.palette.state(value).ok_or(Error::Palette)?.opaque
        };
        let grid = Arc::make_mut(&mut self.grid);
        grid.cells[index] = value;
        let bit = 1u64 << (index % 64);
        for (mask, on) in [(&mut grid.occupied, value != 0), (&mut grid.opaque, opaque)] {
            let word = &mut mask[index / 64];
            *word = if on { *word | bit } else { *word & !bit };
        }
        Ok(())
    }

    #[cfg(feature = "projection")]
    fn at(&self, i: usize) -> Option<&State> {
        self.palette.state(self.grid.cells[i])
    }
}

/// Signed placement-local address, including the correct brick below zero.
pub fn address(cell: [i32; 3]) -> ([i32; 3], usize) {
    let [x, y, z] = cell.map(|p| p.rem_euclid(16) as usize);
    (cell.map(|p| p.div_euclid(16)), x + 16 * z + 256 * y)
}
