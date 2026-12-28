//! Keep carrier coordinates once and borrow the packed runs from the section.
//! A run covers triangles in final GLB order, including gaps with carrier zero.
use super::{Section, core::Error};
use serde::Deserialize;

#[derive(Copy, Clone, Eq, Hash, PartialEq)]
/// The GLB containing the retained detail.
pub enum Role {
    /// Outside structure surfaces.
    Exterior,
    /// Furnished shell surfaces.
    Interior,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Loss {
    Detach,
}

#[derive(Deserialize)]
pub(super) struct Slices {
    exterior: usize,
    interior: Option<usize>,
    #[serde(rename = "loss")]
    _loss: Loss,
}

#[derive(Default)]
pub(crate) struct Trim<'a> {
    pub cells: Vec<([i32; 3], u32)>,
    pub sets: u32,
    documents: Vec<Document<'a>>,
}
struct Document<'a> {
    role: Role,
    bytes: &'a [u8],
    groups: Vec<Group>,
    #[cfg(feature = "render")]
    base: u32,
}
struct Group {
    key: (usize, usize),
    #[cfg(feature = "render")]
    runs: std::ops::Range<usize>,
    count: usize,
}
fn take<const N: usize>(input: &mut &[u8]) -> Result<[u8; N], Error> {
    let (value, rest) = input.split_first_chunk().ok_or(Error::Length)?;
    *input = rest;
    Ok(*value)
}
fn wide(input: &mut &[u8]) -> Result<u32, Error> {
    Ok(u32::from_le_bytes(take(input)?))
}
fn word(input: &mut &[u8]) -> Result<usize, Error> {
    Ok(u16::from_le_bytes(take(input)?) as usize)
}
fn runs(mut bytes: &[u8]) -> impl Iterator<Item = (usize, u32)> {
    std::iter::from_fn(move || {
        let (r, tail) = bytes.split_first_chunk::<4>()?;
        bytes = tail;
        Some((
            usize::from(u16::from_le_bytes([r[0], r[1]])) * 3,
            u32::from(u16::from_le_bytes([r[2], r[3]])),
        ))
    })
}
fn cell(input: &mut &[u8], size: [i32; 3]) -> Result<[i32; 3], Error> {
    let ordinal = wide(input)? as u64;
    let local = word(input)? as u64;
    let nx = (size[0] as u64).div_ceil(16);
    let nz = (size[2] as u64).div_ceil(16);
    let at = [
        ordinal % nx * 16 + local % 16,
        ordinal / nx / nz * 16 + local / 256,
        ordinal / nx % nz * 16 + local / 16 % 16,
    ];
    if local >= 4096 || at.iter().zip(size).any(|(&x, n)| x >= n as u64) {
        return Err(Error::Coordinate);
    }
    Ok(at.map(|x| x as i32))
}
impl<'a> Trim<'a> {
    pub(super) fn read(
        refs: Option<Slices>,
        size: Option<[i32; 3]>,
        mut slice: impl FnMut(usize) -> Result<&'a [u8], Error>,
    ) -> Result<Self, Error> {
        let mut trim = Self::default();
        match (refs, size) {
            (Some(r), Some(size)) if size.iter().all(|&v| v > 0) => {
                trim.add(Role::Exterior, slice(r.exterior)?, size)?;
                if let Some(i) = r.interior {
                    trim.add(Role::Interior, slice(i)?, size)?;
                }
            }
            (None, None) => {}
            _ => return Err(Error::Invalid),
        }
        Ok(trim)
    }
    fn add(&mut self, role: Role, bytes: &'a [u8], size: [i32; 3]) -> Result<(), Error> {
        let mut data = bytes;
        #[cfg(feature = "render")]
        let base = self.sets;
        let n = wide(&mut data)?;
        if n > u16::MAX.into() {
            return Err(Error::Capacity);
        }
        for _ in 0..n {
            let [len] = take(&mut data)?;
            if len == 0 {
                return Err(Error::Invalid);
            }
            self.sets += 1;
            let mut previous = None;
            for _ in 0..len {
                let [x, y, z] = cell(&mut data, size)?;
                if previous >= Some((y, z, x)) {
                    return Err(Error::Invalid);
                }
                previous = Some((y, z, x));
                self.cells.push(([x, y, z], self.sets));
            }
        }
        let mut groups = Vec::new();
        let mut last = None;
        let mut seen = 0;
        for _ in 0..wide(&mut data)? {
            let key = (word(&mut data)?, word(&mut data)?);
            if last >= Some(key) {
                return Err(Error::Invalid);
            }
            last = Some(key);
            let length = (wide(&mut data)? as usize)
                .checked_mul(4)
                .ok_or(Error::Length)?;
            let (part, tail) = data.split_at_checked(length).ok_or(Error::Length)?;
            data = tail;
            let mut count = 0usize;
            let mut has_trim = false;
            for (len, id) in runs(part) {
                if len == 0 || id > n || id > seen + 1 {
                    return Err(Error::Invalid);
                }
                seen = seen.max(id);
                has_trim |= id != 0;
                count = count.checked_add(len).ok_or(Error::Length)?;
            }
            if !has_trim {
                return Err(Error::Invalid);
            }
            groups.push(Group {
                key,
                #[cfg(feature = "render")]
                runs: bytes.len() - data.len() - length..bytes.len() - data.len(),
                count,
            });
        }
        if !data.is_empty() || seen != n {
            return Err(Error::Length);
        }
        self.documents.push(Document {
            role,
            bytes,
            groups,
            #[cfg(feature = "render")]
            base,
        });
        Ok(())
    }

    #[cfg(feature = "render")]
    pub(crate) fn owners(
        &self,
        role: Role,
        key: (usize, usize),
        owner: &mut [u32],
    ) -> Result<(), Error> {
        let doc = self
            .documents
            .iter()
            .find(|d| d.role == role)
            .ok_or(Error::Invalid)?;
        if let Ok(i) = doc.groups.binary_search_by_key(&key, |g| g.key) {
            let group = &doc.groups[i];
            if group.count != owner.len() {
                return Err(Error::Length);
            }
            let mut at = 0;
            for (len, id) in runs(&doc.bytes[group.runs.clone()]) {
                if id != 0 {
                    owner[at..at + len].fill(id + doc.base);
                }
                at += len;
            }
        }
        Ok(())
    }
}
impl Section<'_> {
    pub(crate) fn check_digest(&self, role: Role, extras: &serde_json::Value) -> Result<(), Error> {
        let doc = self
            .trim
            .documents
            .iter()
            .find(|d| d.role == role)
            .ok_or(Error::Invalid)?;
        if extras["ashfoxTrim"] != ashfox_bevy_foundation::sha256_hex(doc.bytes) {
            return Err(Error::Invalid);
        }
        Ok(())
    }
    /// Check the independently delivered GLB digest and exact primitive coverage.
    pub fn verify_trim(&self, role: Role, document: &serde_json::Value) -> Result<(), Error> {
        let doc = self
            .trim
            .documents
            .iter()
            .find(|d| d.role == role)
            .ok_or(Error::Invalid)?;
        let meshes = &document["meshes"];
        self.check_digest(role, &meshes[0]["extras"])?;
        for group in &doc.groups {
            let (m, p) = group.key;
            let id = meshes[m]["primitives"][p]["indices"]
                .as_u64()
                .ok_or(Error::Invalid)?;
            if document["accessors"][id as usize]["count"].as_u64() != Some(group.count as u64) {
                return Err(Error::Length);
            }
        }
        Ok(())
    }
}
