//! Reads a published regional world through a Bevy asset source.
//!
//! Every byte handed out matched its digest: every whole file and every section of a tile pack.
//! A missing, short or changed file is an error.

use super::stream::RegionalBudget;
use ashfox_bevy_foundation::regional::{RegionalFileRef, RegionalTileRecord};
use ashfox_bevy_foundation::{regional_file_path, verify_regional_bytes};
use bevy::asset::{AssetPath, AssetServer, AsyncReadExt, AsyncSeekExt};
use bevy::tasks::{IoTaskPool, Task};
use std::any::{Any, TypeId};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::ops::Range;
use std::sync::{Arc, Mutex, OnceLock};
use std::task::{Poll, Waker};

pub(super) trait Payload: Send + Sync + 'static {
    fn bytes(&self) -> u64;
}
impl Payload for Vec<u8> {
    fn bytes(&self) -> u64 {
        self.capacity() as u64
    }
}
#[cfg(feature = "render")]
impl Payload for bevy::image::Image {
    fn bytes(&self) -> u64 {
        self.data.as_ref().map_or(0, |v| v.capacity() as u64)
    }
}
#[cfg(feature = "render")]
impl<T: Send + Sync + 'static> Payload for (Vec<u8>, T) {
    fn bytes(&self) -> u64 {
        self.0.capacity() as u64 + size_of::<T>() as u64
    }
}
impl Payload for ashfox_bevy_foundation::regional::spatial::SpatialBody {
    fn bytes(&self) -> u64 {
        use ashfox_bevy_foundation::{assets::game::GameSolid, regional::spatial::Surface};
        fn held<T>(v: &Vec<T>) -> usize {
            v.capacity() * size_of::<T>()
        }
        let mut bytes = size_of_val(self)
            + self.media_bytes()
            + held(&self.boxes)
            + held(&self.solids)
            + held(&self.sockets)
            + held(&self.ports);
        for b in &self.boxes {
            if let Surface::Name(name) = &b.1 {
                bytes += name.capacity();
            }
            bytes += b.8.as_ref().map_or(0, String::capacity);
        }
        for solid in &self.solids {
            bytes += match solid {
                GameSolid::Box { bone, .. } => bone.capacity(),
                GameSolid::Convex { bone, vertices } => bone.capacity() + held(vertices),
            };
        }
        for socket in &self.sockets {
            bytes += socket.id.capacity()
                + socket.bone.capacity()
                + socket.clip.as_ref().map_or(0, String::capacity);
        }
        for port in &self.ports {
            bytes += port.id.capacity() + port.schema.capacity() + port.normal.capacity();
        }
        (bytes
            + self
                .frames
                .iter()
                .map(|(name, f)| size_of_val(name) + name.capacity() + size_of_val(f))
                .sum::<usize>()) as u64
    }
}

type Value = Arc<dyn Any + Send + Sync>;
type Key = (TypeId, String);

#[derive(Default)]
struct Shared {
    result: OnceLock<Result<Value, String>>,
    waiting: Mutex<Vec<Waker>>,
}

struct Entry {
    shared: Arc<Shared>,
    task: Option<Task<()>>,
    running: bool,
    used: u64,
    bytes: u64,
}

type Job = std::pin::Pin<Box<dyn Future<Output = ()> + Send>>;

struct Cache {
    budget: RegionalBudget,
    waiting: VecDeque<(Key, Job)>,
    active: usize,
    in_flight: u64,
    entries: HashMap<Key, Entry>,
    // A rejected prefix is unreachable by key, but another verified section can still pin it.
    rejected: Vec<(std::sync::Weak<Vec<u8>>, u64)>,
    clock: u64,
    bytes: u64,
}

impl Cache {
    fn release(&mut self, bytes: u64, running: bool) {
        self.bytes -= bytes;
        if running {
            self.active -= 1;
            self.in_flight -= bytes;
        }
    }

    fn remove(&mut self, key: &Key) {
        if let Some(entry) = self.entries.remove(key) {
            self.release(entry.bytes, entry.running);
            if entry.task.is_none() {
                self.waiting.retain(|(k, _)| k != key);
            }
        }
    }

    fn dispatch(&mut self) {
        while self.active < self.budget.requests {
            let Some((key, _)) = self.waiting.front() else {
                break;
            };
            let entry = self.entries.get_mut(key).unwrap();
            if self.active > 0
                && entry.bytes > self.budget.request_bytes.saturating_sub(self.in_flight)
            {
                break;
            }
            self.in_flight += entry.bytes;
            self.active += 1;
            entry.running = true;
            let (_, job) = self.waiting.pop_front().unwrap();
            entry.task = Some(IoTaskPool::get().spawn(job));
        }
    }

    fn current(&mut self, key: &Key, done: &Arc<Shared>) -> Option<&mut Entry> {
        self.entries
            .get_mut(key)
            .filter(|e| Arc::ptr_eq(&e.shared, done))
    }

    fn finish(&mut self, key: &Key, done: &Arc<Shared>, actual: u64) -> Option<Result<(), String>> {
        let entry = self.current(key, done).filter(|e| e.running)?;
        entry.running = false;
        let reserved = std::mem::take(&mut entry.bytes);
        self.release(reserved, true);
        self.dispatch();
        let admitted = self.reserve(actual);
        if admitted.is_ok() {
            self.entries.get_mut(key)?.bytes = actual;
        }
        Some(admitted)
    }

    fn reject(&mut self, id: String, bytes: &Arc<Vec<u8>>) {
        let key = (TypeId::of::<Vec<u8>>(), id);
        let Some(entry) = self.entries.get(&key) else {
            return;
        };
        let Some(Ok(value)) = entry.shared.result.get() else {
            return;
        };
        // An older waiter can finish verifying after a replacement under this key.
        if value
            .downcast_ref::<Vec<u8>>()
            .is_some_and(|v| std::ptr::eq(v, bytes.as_ref()))
        {
            self.rejected.push((Arc::downgrade(bytes), entry.bytes));
            self.entries.remove(&key);
        }
    }

    fn reclaim(&mut self) {
        self.rejected.retain(|(prefix, bytes)| {
            if prefix.strong_count() > 0 {
                return true;
            }
            self.bytes -= bytes;
            false
        });
    }

    fn reserve(&mut self, bytes: u64) -> Result<(), String> {
        self.reclaim();
        let limit = self.budget.resident_bytes;
        while bytes > limit.saturating_sub(self.bytes) {
            let oldest = self
                .entries
                .iter()
                .filter(|(_, e)| {
                    Arc::strong_count(&e.shared) == 1
                        && !matches!(e.shared.result.get(),Some(Ok(v)) if Arc::strong_count(v)>1)
                })
                .min_by_key(|(_, e)| e.used)
                .map(|(key, _)| key.clone())
                .ok_or("regional dependency budget exhausted")?;
            self.remove(&oldest);
        }
        self.bytes += bytes;
        Ok(())
    }
}

/// The wanted sections of one tile.
pub(crate) struct RegionalSections {
    bytes: Arc<Vec<u8>>,
    ranges: BTreeMap<String, Range<usize>>,
}

impl RegionalSections {
    pub(crate) fn get(&self, name: &str) -> Option<&[u8]> {
        self.bytes.get(self.ranges.get(name)?.clone())
    }
}

/// Bytes from the start of its pack that reading `names` of a tile takes.
pub(crate) fn prefix_bytes(tile: &RegionalTileRecord, names: &[&str]) -> u64 {
    let held = names.iter().filter_map(|name| tile.sections.get(*name));
    held.map(|r| r.offset + r.length).max().unwrap_or(0)
}

/// One generation of a world.
#[derive(Clone)]
pub(crate) struct RegionalSource {
    pub(crate) pack: Option<bevy::asset::Handle<ashfox_bevy_foundation::AshfoxGameManifest>>,
    pub(crate) host: ashfox_bevy_foundation::assets::game::PackBlocks,
    pub(crate) blocks: ashfox_bevy_foundation::assets::game::PackBlocks,
    #[cfg(feature = "render")]
    pub(crate) formats: bevy::image::CompressedImageFormats,
    cache: Arc<Mutex<Cache>>,
    server: AssetServer,
    current: AssetPath<'static>,
    pub(crate) generation: String,
}

impl RegionalSource {
    pub(crate) fn new(
        budget: RegionalBudget,
        server: AssetServer,
        current: AssetPath<'static>,
        generation: String,
        blocks: ashfox_bevy_foundation::assets::game::PackBlocks,
        pack: Option<(
            bevy::asset::Handle<ashfox_bevy_foundation::AshfoxGameManifest>,
            ashfox_bevy_foundation::assets::game::PackBlocks,
        )>,
    ) -> Self {
        let host = blocks;
        let (pack, blocks) = match pack {
            Some((handle, local)) if host.is_empty() => (Some(handle), local),
            Some((handle, local)) => (
                Some(handle),
                local.iter().chain(host.iter()).cloned().collect(),
            ),
            None => (None, host.clone()),
        };
        Self {
            pack,
            host,
            blocks,
            #[cfg(feature = "render")]
            formats: bevy::image::CompressedImageFormats::NONE,
            cache: Arc::new(Mutex::new(Cache {
                budget,
                waiting: Default::default(),
                entries: Default::default(),
                rejected: Vec::new(),
                active: 0,
                in_flight: 0,
                clock: 0,
                bytes: 0,
            })),
            server,
            current,
            generation,
        }
    }

    /// In-flight work and resident results share a generation-local LRU. Results held by a
    /// decoder cannot be reclaimed. A dropped waiter never cancels another consumer.
    pub(super) async fn acquire<T: Payload>(
        &self,
        id: String,
        bytes: u64,
        work: impl Future<Output = Result<T, String>> + Send + 'static,
    ) -> Result<Arc<T>, String> {
        let key = (TypeId::of::<T>(), id);
        let shared = {
            let mut cache = self.cache.lock().unwrap();
            cache.clock += 1;
            let used = cache.clock;
            if let Some(hit) = cache.entries.get_mut(&key) {
                hit.used = used;
                hit.shared.clone()
            } else {
                cache.reserve(bytes)?;
                let shared = Arc::new(Shared::default());
                let weak = Arc::downgrade(&shared);
                let owner = Arc::downgrade(&self.cache);
                let id = key.clone();
                let task = Box::pin(async move {
                    let value = work.await;
                    if let (Some(done), Some(owner)) = (weak.upgrade(), owner.upgrade()) {
                        let held = value.as_ref().map_or(0, Payload::bytes);
                        let Some(admitted) = owner.lock().unwrap().finish(&id, &done, held) else {
                            return;
                        };
                        let result = admitted.and(value).map(|v| Arc::new(v) as Value);
                        let mut waiting = done.waiting.lock().unwrap();
                        let _ = done.result.set(result);
                        for wake in std::mem::take(&mut *waiting) {
                            wake.wake();
                        }
                    }
                });
                cache.entries.insert(
                    key.clone(),
                    Entry {
                        shared: shared.clone(),
                        used,
                        bytes,
                        task: None,
                        running: false,
                    },
                );
                cache.waiting.push_back((key.clone(), task));
                cache.dispatch();
                shared
            }
        };
        let result = std::future::poll_fn(|cx| {
            let mut waiting = shared.waiting.lock().unwrap();
            if let Some(v) = shared.result.get() {
                return Poll::Ready(v.clone());
            }
            if !waiting.iter().any(|w| w.will_wake(cx.waker())) {
                waiting.push(cx.waker().clone());
            }
            Poll::Pending
        })
        .await;
        if result.is_err() {
            let mut cache = self.cache.lock().unwrap();
            if cache.current(&key, &shared).is_some() {
                cache.remove(&key);
            }
        }
        Ok(result?.downcast().expect("cache key includes type"))
    }

    pub(super) fn collect(&self) {
        let mut cache = self.cache.lock().unwrap();
        cache.reclaim();
        let abandoned: Vec<_> = cache
            .entries
            .iter()
            .filter(|(_, e)| Arc::strong_count(&e.shared) == 1 && e.shared.result.get().is_none())
            .map(|(k, _)| k.clone())
            .collect();
        for key in abandoned {
            cache.remove(&key);
        }
        cache.dispatch();
    }

    pub(super) fn usage(&self) -> (usize, u64, u64) {
        let cache = self.cache.lock().unwrap();
        (
            cache.active + cache.waiting.len(),
            cache.in_flight,
            cache.bytes,
        )
    }

    /// Whether this is that generation of the world at `current`.
    pub(crate) fn is(&self, current: &AssetPath<'_>, generation: &str) -> bool {
        self.current == *current && self.generation == generation
    }

    /// The asset path of a file of the generation.
    pub(crate) fn path(&self, path: &str) -> Result<AssetPath<'static>, String> {
        regional_file_path(&self.current, &self.generation, path).map_err(|e| e.to_string())
    }

    /// Read the declared length without growing an unbounded buffer.
    async fn read(
        server: &AssetServer,
        path: &AssetPath<'_>,
        size: u64,
        whole: bool,
    ) -> Result<Vec<u8>, String> {
        let fail = |e: &dyn std::fmt::Display| format!("{path}: {e}");
        let source = server.get_source(path.source()).map_err(|e| fail(&e))?;
        let mut reader = source
            .reader()
            .read(path.path())
            .await
            .map_err(|e| fail(&e))?;
        let mut bytes = vec![0; usize::try_from(size).map_err(|e| fail(&e))?];
        reader.read_exact(&mut bytes).await.map_err(|e| fail(&e))?;
        if whole && reader.read(&mut [0]).await.map_err(|e| fail(&e))? != 0 {
            return Err(format!("{path}: incorrect length"));
        }
        Ok(bytes)
    }

    pub(crate) async fn voxel_ranges(
        &self,
        d: &ashfox_bevy_foundation::regional::RegionalVoxelDirectory,
        needed: &[bool],
    ) -> Result<Vec<Option<Vec<u8>>>, String> {
        let mut out = Vec::with_capacity(needed.len());
        for pack in &d.packs {
            let at = out.len();
            if !needed[at..at + pack.ranges.len()].contains(&true) {
                out.resize_with(at + pack.ranges.len(), || None);
                continue;
            }
            let path = self.path(&pack.file.path)?;
            let source = self
                .server
                .get_source(path.source())
                .map_err(|e| e.to_string())?;
            let mut reader = source
                .reader()
                .read(path.path())
                .await
                .map_err(|e| e.to_string())?;
            let mut cursor = 0;
            for r in &pack.ranges {
                if !needed[out.len()] {
                    out.push(None);
                    continue;
                }
                if cursor != r.offset {
                    reader
                        .seekable()
                        .map_err(|e| e.to_string())?
                        .seek(std::io::SeekFrom::Start(r.offset))
                        .await
                        .map_err(|e| e.to_string())?;
                }
                let mut bytes = vec![0; r.length as usize];
                reader
                    .read_exact(&mut bytes)
                    .await
                    .map_err(|e| e.to_string())?;
                cursor = r.offset + r.length;
                verify_regional_bytes(&bytes, &r.sha256, &pack.file.path)
                    .map_err(|e| e.to_string())?;
                out.push(Some(bytes));
            }
        }
        Ok(out)
    }

    /// Those of the named sections that the tile holds, from one read of the front of its pack.
    pub(crate) async fn sections(
        &self,
        tile: &RegionalTileRecord,
        names: &[&str],
    ) -> Result<RegionalSections, String> {
        let path = self.path(&tile.pack.path)?;
        let end = prefix_bytes(tile, names);
        let server = self.server.clone();
        let at = path.clone();
        let id = format!("{}:{end}", tile.pack.sha256);
        let bytes = self
            .acquire(id.clone(), end, async move {
                Self::read(&server, &at, end, false).await
            })
            .await?;
        let mut ranges = BTreeMap::new();
        for name in names {
            let Some(range) = tile.sections.get(*name) else {
                continue;
            };
            let start = range.offset as usize;
            let span = start..start + range.length as usize;
            let verified = bytes
                .get(span.clone())
                .ok_or_else(|| "section past its read".to_owned())
                .and_then(|section| {
                    verify_regional_bytes(section, &range.sha256, &format!("{path} {name}"))
                        .map_err(|e| e.to_string())
                });
            if let Err(why) = verified {
                self.cache.lock().unwrap().reject(id, &bytes);
                return Err(why);
            }
            ranges.insert((*name).to_owned(), span);
        }
        Ok(RegionalSections { bytes, ranges })
    }

    /// A whole file of the generation, verified.
    pub(crate) async fn file(&self, file: &RegionalFileRef) -> Result<Arc<Vec<u8>>, String> {
        let path = self.path(&file.path)?;
        let server = self.server.clone();
        let digest = file.sha256.clone();
        let size = file.bytes;
        let parts = file
            .parts
            .as_ref()
            .map(|hashes| {
                hashes
                    .iter()
                    .enumerate()
                    .map(|(i, hash)| {
                        Ok((
                            self.path(&format!("{}.part-{i:03}.bin", file.path))?,
                            hash.clone(),
                        ))
                    })
                    .collect::<Result<Vec<_>, String>>()
            })
            .transpose()?;
        let bytes = self
            .acquire(digest.clone(), size, async move {
                let data = if let Some(parts) = parts {
                    const PART: u64 = 16 * 1024 * 1024;
                    if size > 128 * 1024 * 1024 || parts.len() as u64 != size.div_ceil(PART) {
                        return Err("invalid regional part count".into());
                    }
                    let mut data = Vec::with_capacity(size as usize);
                    for (piece, hash) in parts {
                        let n = PART.min(size - data.len() as u64);
                        let bytes = Self::read(&server, &piece, n, true).await?;
                        verify_regional_bytes(&bytes, &hash, &piece.to_string())
                            .map_err(|e| e.to_string())?;
                        data.extend(bytes);
                    }
                    data
                } else {
                    Self::read(&server, &path, size, true).await?
                };
                verify_regional_bytes(&data, &digest, &path.to_string())
                    .map_err(|e| e.to_string())?;
                Ok(data)
            })
            .await?;
        Ok(bytes)
    }
}
