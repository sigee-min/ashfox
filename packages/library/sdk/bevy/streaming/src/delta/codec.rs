use super::{Check, DeltaError, require};
use DeltaError::{Invalid, Oversized};
use ashfox_bevy_foundation::regional::spatial::Frame;

const LIMIT: usize = 8 * 1024 * 1024;
const HEADER: &[u8] = b"AFXD\x02";

struct Reader<'a> {
    bytes: &'a [u8],
    credit: usize,
}
impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Check<&'a [u8]> {
        let (field, rest) = self.bytes.split_at_checked(n).ok_or(Invalid)?;
        self.bytes = rest;
        Ok(field)
    }
}
struct Writer {
    bytes: Vec<u8>,
    credit: usize,
}
impl Writer {
    fn put(&mut self, data: &[u8]) -> Check<()> {
        if data.len() > LIMIT - self.bytes.len() {
            return Err(Oversized);
        }
        self.bytes.extend_from_slice(data);
        Ok(())
    }
}

trait Field: Sized {
    fn read(r: &mut Reader) -> Check<Self>;
    fn write(&self, w: &mut Writer) -> Check<()>;
}
macro_rules! integer {
    ($($t:ty),*) => {$(
        impl Field for $t {
            fn read(r:&mut Reader) -> Check<Self>{
                Ok(Self::from_le_bytes(r.take(size_of::<Self>())?.try_into().unwrap()))
            }
            fn write(&self,w:&mut Writer)->Check<()>{w.put(&self.to_le_bytes())}
        }
    )*};
}
integer!(u8, u16, u32, i32);
impl Field for u64 {
    fn read(r: &mut Reader) -> Check<Self> {
        let n = Self::from_le_bytes(r.take(8)?.try_into().unwrap());
        require(n < 1 << 53)?;
        Ok(n)
    }
    fn write(&self, w: &mut Writer) -> Check<()> {
        require(*self < 1 << 53)?;
        w.put(&self.to_le_bytes())
    }
}
impl Field for f64 {
    fn read(r: &mut Reader) -> Check<Self> {
        let n = Self::from_le_bytes(r.take(8)?.try_into().unwrap());
        require(n.is_finite() && n.to_bits() != (-0.0f64).to_bits())?;
        Ok(n)
    }
    fn write(&self, w: &mut Writer) -> Check<()> {
        require(self.is_finite())?;
        w.put(&(self + 0.).to_le_bytes())
    }
}
fn valid_text(s: &str) -> Check<()> {
    require(
        s.len() <= 1024
            && !s
                .trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
                .is_empty()
            && !s.chars().any(char::is_control),
    )
}
impl Field for String {
    fn read(r: &mut Reader) -> Check<Self> {
        let n = u16::read(r)? as usize;
        require(n <= 1024)?;
        let s = std::str::from_utf8(r.take(n)?).map_err(|_| Invalid)?;
        valid_text(s)?;
        Ok(s.to_owned())
    }
    fn write(&self, w: &mut Writer) -> Check<()> {
        valid_text(self)?;
        (self.len() as u16).write(w)?;
        w.put(self.as_bytes())
    }
}
impl Field for bool {
    fn read(r: &mut Reader) -> Check<Self> {
        match u8::read(r)? {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err(Invalid),
        }
    }
    fn write(&self, w: &mut Writer) -> Check<()> {
        u8::from(*self).write(w)
    }
}
impl<T: Field> Field for Option<T> {
    fn read(r: &mut Reader) -> Check<Self> {
        bool::read(r)?.then(|| T::read(r)).transpose()
    }
    fn write(&self, w: &mut Writer) -> Check<()> {
        self.is_some().write(w)?;
        if let Some(v) = self {
            v.write(w)?
        }
        Ok(())
    }
}
impl<T: Field> Field for [T; 3] {
    fn read(r: &mut Reader) -> Check<Self> {
        Ok([T::read(r)?, T::read(r)?, T::read(r)?])
    }
    fn write(&self, w: &mut Writer) -> Check<()> {
        self.iter().try_for_each(|v| v.write(w))
    }
}
impl<T: Field> Field for Vec<T> {
    fn read(r: &mut Reader) -> Check<Self> {
        let n = u32::read(r)? as usize;
        r.credit = r.credit.checked_sub(n).ok_or(Oversized)?;
        let mut rows = Vec::new();
        for _ in 0..n {
            rows.push(T::read(r)?)
        }
        Ok(rows)
    }
    fn write(&self, w: &mut Writer) -> Check<()> {
        w.credit = w.credit.checked_sub(self.len()).ok_or(Oversized)?;
        (self.len() as u32).write(w)?;
        self.iter().try_for_each(|v| v.write(w))
    }
}
impl Field for Frame {
    fn read(r: &mut Reader) -> Check<Self> {
        Ok(Self {
            pos: Field::read(r)?,
            basis: Field::read(r)?,
        })
    }
    fn write(&self, w: &mut Writer) -> Check<()> {
        self.pos.write(w)?;
        self.basis.write(w)
    }
}
macro_rules! record {
    ($name:ident, $doc:literal, $($field:ident : $ty:ty => $help:literal),+ $(,)?) => {
        #[doc=$doc]
        #[derive(Clone, Debug)]
        pub struct $name {$(#[doc=$help] pub $field:$ty),+}
        impl Field for $name {
            fn read(r:&mut Reader)->Check<Self>{Ok(Self{$($field:Field::read(r)?),+})}
            fn write(&self,w:&mut Writer)->Check<()>{$ (self.$field.write(w)?;)+Ok(())}
        }
    }
}
macro_rules! tags {
    ($name:ident, $doc:literal, $($tag:ident=$n:literal),+) => {
        #[doc=$doc]
        #[derive(Clone,Copy,Debug,PartialEq,Eq)]
        pub enum $name {$(#[doc=stringify!($tag)] $tag=$n),+}
        impl Field for $name {
            fn read(r:&mut Reader)->Check<Self>{match u8::read(r)?{$($n=>Ok(Self::$tag),)+_=>Err(Invalid)}}
            fn write(&self,w:&mut Writer)->Check<()>{(*self as u8).write(w)}
        }
    }
}
tags!(
    DeltaRole,
    "Attachment kind.",
    Equipment = 0,
    Seat = 1,
    Cargo = 2
);
tags!(
    DeltaKind,
    "Live combat boundary.",
    HitWindow = 0,
    IFrame = 1,
    ProjectileRelease = 2
);
record!(
    DeltaAction, "Settled full-body action.",
    clip: String => "Action name",
    priority: i32 => "Owner priority",
    looping: bool => "Resolved loop mode",
    extract_travel: bool => "Extract motion",
    interruptible: bool => "Permit replacement",
    time: f64 => "Local seconds",
    cycle: u64 => "Completed loops",
    consumed: u64 => "Boundaries through time in this loop",
);
record!(
    DeltaLink, "A single incoming link.",
    parent: String => "Parent ID",
    socket: String => "Locator",
    role: DeltaRole => "Purpose",
    velocity: [f64;3] => "Release velocity in m/s",
);
record!(
    DeltaMotion, "Persistent motor state.",
    velocity: [f64;3] => "Force velocity in m/s",
    yaw: f64 => "Unwrapped radians",
);
record!(
    DeltaEntity, "Creation or changed entity.",
    id: String => "Logical identity",
    asset: String => "Asset key",
    frame: Frame => "Absolute pose",
    action: Option<DeltaAction> => "Playback",
    link: Option<DeltaLink> => "Parent",
    motion: Option<DeltaMotion> => "Free motor",
);
record!(
    DeltaCell, "Final substitution at an absolute block coordinate.",
    cell: [i32;3] => "Absolute grid coordinate.",
    value: ashfox_voxel_core::CellValue => "Logical block, cardinal facing and authored pose.",
);
impl Field for ashfox_voxel_core::CellValue {
    fn read(r: &mut Reader) -> Check<Self> {
        let block_id = u16::read(r)?;
        let bits = u8::read(r)?;
        let value = Self {
            block_id,
            facing: bits & 3,
            state: bits >> 2,
        };
        value.packed().map_err(|_| Invalid)?;
        Ok(value)
    }
    fn write(&self, w: &mut Writer) -> Check<()> {
        self.block_id.write(w)?;
        self.packed().map_err(|_| Invalid)?.write(w)
    }
}
record!(
    DeltaInteraction, "Committed use point.",
    id: String => "Target ID",
    revision: u64 => "Version",
    active: bool => "Requested endpoint",
    blocked: bool => "Stopped at obstruction",
    value: f64 => "Scalar",
);
record!(
    DeltaSequence, "Last consumed command.",
    id: String => "Actor ID",
    sequence: u64 => "Sequence number",
);
record!(
    DeltaProjectile, "Ballistic release.",
    origin: [f64;3] => "Absolute metres",
    velocity: [f64;3] => "Initial m/s",
    gravity: [f64;3] => "Acceleration",
    radius: f64 => "Metres",
    lifetime: f64 => "Seconds",
);
record!(
    DeltaWindow, "Unfinished contact interval.",
    id: String => "Source",
    event: String => "Event ID",
    cycle: u64 => "Loop",
    kind: DeltaKind => "Semantic",
    start: f64 => "Absolute seconds",
    repeat: bool => "Per tick",
    targets: Vec<String> => "Hit entities",
    features: Vec<String> => "Hit surfaces",
    projectile: Option<DeltaProjectile> => "Flight",
);
record!(
    DeltaDocument, "AFXD version 2, against one immutable regional delivery.",
    world: String => "World ID",
    base_digest: String => "Index SHA-256",
    revision: u64 => "Committed edit revision",
    tick: u64 => "Completed steps",
    period: f64 => "Fixed seconds",
    cells: Vec<DeltaCell> => "Sparse patch",
    removed: Vec<String> => "Removed base IDs",
    entities: Vec<DeltaEntity> => "Changed and new actors",
    interactions: Vec<DeltaInteraction> => "Use points",
    sequences: Vec<DeltaSequence> => "Command watermarks",
    windows: Vec<DeltaWindow> => "Live contacts",
);

/// Compare the canonical wire representations of two actors.
pub fn same_actor(a: &DeltaEntity, b: &DeltaEntity) -> Check<bool> {
    let encode = |row: &DeltaEntity| -> Check<Vec<u8>> {
        let mut w = Writer {
            bytes: Vec::new(),
            credit: 0,
        };
        row.write(&mut w)?;
        Ok(w.bytes)
    };
    Ok(encode(a)? == encode(b)?)
}
/// Decode AFXD bytes before checking them against the host base.
pub fn decode(bytes: &[u8]) -> Check<DeltaDocument> {
    if bytes.len() > LIMIT {
        return Err(Oversized);
    }
    let mut r = Reader {
        bytes,
        credit: 65536,
    };
    require(r.take(HEADER.len())? == HEADER)?;
    let doc = DeltaDocument::read(&mut r)?;
    require(r.bytes.is_empty())?;
    Ok(doc)
}
pub(super) fn encode(doc: &DeltaDocument) -> Check<Vec<u8>> {
    let mut w = Writer {
        bytes: HEADER.to_vec(),
        credit: 65536,
    };
    doc.write(&mut w)?;
    Ok(w.bytes)
}
