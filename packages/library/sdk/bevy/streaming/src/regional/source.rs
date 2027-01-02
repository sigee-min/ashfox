//! Reads a published regional world through a Bevy asset source.
//!
//! Every byte handed out matched its digest: every whole file and every section of a tile pack.
//! A missing, short or changed file is an error.

use super::{stream::RegionalBudget, world::CoverFailure};
use ashfox_bevy_foundation::regional::{RegionalFileRef, RegionalTileRecord};
use ashfox_bevy_foundation::{regional_file_path, verify_regional_bytes};
use bevy::asset::{AssetPath, AssetServer, AsyncReadExt, AsyncSeekExt};
use bevy::tasks::{IoTaskPool, Task};
use std::any::{Any, TypeId};
use std::collections::{HashMap, VecDeque};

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
/// Ranges that one read brought. Each then has an entry of its own.
impl Payload for Vec<Arc<Vec<u8>>> {
    fn bytes(&self) -> u64 {
        self.iter().map(|part| part.bytes()).sum()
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
    result: OnceLock<Result<Value, CoverFailure>>,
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

    fn finish(
        &mut self,
        key: &Key,
        done: &Arc<Shared>,
        actual: u64,
    ) -> Option<Result<(), CoverFailure>> {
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

    fn held(&mut self, id: &str) -> Option<Arc<Vec<u8>>> {
        self.clock += 1;
        let used = self.clock;
        let key = (TypeId::of::<Vec<u8>>(), id.to_owned());
        let entry = self.entries.get_mut(&key)?;
        let value = entry.shared.result.get()?.clone().ok()?;
        entry.used = used;
        value.downcast().ok()
    }

    /// Gives each range of a finished read its own entry. Their bytes stay charged once.
    fn split(&mut self, read: &str, ids: &[&String], parts: &[Arc<Vec<u8>>]) {
        let read = (TypeId::of::<Vec<Arc<Vec<u8>>>>(), read.to_owned());
        if self.entries.get(&read).is_none_or(|e| e.running) {
            return;
        }
        self.remove(&read);
        for (id, part) in ids.iter().zip(parts) {
            let key = (TypeId::of::<Vec<u8>>(), id.to_string());
            let bytes = Payload::bytes(part.as_ref());
            self.remove(&key);
            self.clock += 1;
            self.bytes += bytes;
            let shared = Arc::new(Shared::default());
            let _ = shared.result.set(Ok(part.clone() as Value));
            self.entries.insert(
                key,
                Entry {
                    shared,
                    used: self.clock,
                    bytes,
                    task: None,
                    running: false,
                },
            );
        }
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

    fn reserve(&mut self, bytes: u64) -> Result<(), CoverFailure> {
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
                .ok_or_else(|| CoverFailure::budget("regional dependency budget exhausted"))?;
            self.remove(&oldest);
        }
        self.bytes += bytes;
        Ok(())
    }
}

pub(crate) use ashfox_spatial::{RegionalSections, section_span};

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
        header: &ashfox_bevy_foundation::regional::RegionalHeader,
    ) -> Result<Self, ashfox_bevy_foundation::regional::RegionalError> {
        let host = blocks;
        let (pack, blocks) = match pack {
            Some((handle, local)) if host.is_empty() => (Some(handle), local),
            Some((handle, local)) => (
                Some(handle),
                local.iter().chain(host.iter()).cloned().collect(),
            ),
            None => (None, host.clone()),
        };
        let blocks = header.installed_blocks(blocks)?;
        Ok(Self {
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
        })
    }

    /// In-flight work and resident results share a generation-local LRU. Results held by a
    /// decoder cannot be reclaimed. A dropped waiter never cancels another consumer.
    pub(super) async fn acquire<T: Payload>(
        &self,
        id: String,
        bytes: u64,
        work: impl Future<Output = Result<T, String>> + Send + 'static,
    ) -> Result<Arc<T>, CoverFailure> {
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
                    let value = work.await.map_err(CoverFailure::from);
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
        offset: u64,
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
        if offset != 0 {
            reader
                .seekable()
                .map_err(|e| fail(&e))?
                .seek(std::io::SeekFrom::Start(offset))
                .await
                .map_err(|e| fail(&e))?;
        }
        let mut bytes = vec![0; usize::try_from(size).map_err(|e| fail(&e))?];
        reader.read_exact(&mut bytes).await.map_err(|e| fail(&e))?;
        if whole && reader.read(&mut [0]).await.map_err(|e| fail(&e))? != 0 {
            return Err(format!("{path}: incorrect length"));
        }
        Ok(bytes)
    }

    /// Ranges of one file in order, each verified.
    async fn read_ranges(
        server: &AssetServer,
        path: &AssetPath<'_>,
        ranges: &[ashfox_spatial::RegionalRange],
    ) -> Result<Vec<Arc<Vec<u8>>>, String> {
        let fail = |e: &dyn std::fmt::Display| format!("{path}: {e}");
        let source = server.get_source(path.source()).map_err(|e| fail(&e))?;
        let mut reader = source
            .reader()
            .read(path.path())
            .await
            .map_err(|e| fail(&e))?;
        let mut out = Vec::with_capacity(ranges.len());
        let mut cursor = 0;
        for r in ranges {
            if cursor != r.offset {
                reader
                    .seekable()
                    .map_err(|e| fail(&e))?
                    .seek(std::io::SeekFrom::Start(r.offset))
                    .await
                    .map_err(|e| fail(&e))?;
            }
            let mut bytes = vec![0; r.length as usize];
            reader.read_exact(&mut bytes).await.map_err(|e| fail(&e))?;
            cursor = r.offset + r.length;
            verify_regional_bytes(&bytes, &r.sha256, &path.to_string())
                .map_err(|e| e.to_string())?;
            out.push(Arc::new(bytes));
        }
        Ok(out)
    }

    /// A whole file of the generation, verified.
    pub(crate) async fn file(&self, file: &RegionalFileRef) -> Result<Arc<Vec<u8>>, CoverFailure> {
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
                        let bytes = Self::read(&server, &piece, 0, n, true).await?;
                        verify_regional_bytes(&bytes, &hash, &piece.to_string())
                            .map_err(|e| e.to_string())?;
                        data.extend(bytes);
                    }
                    data
                } else {
                    Self::read(&server, &path, 0, size, true).await?
                };
                verify_regional_bytes(&data, &digest, &path.to_string())
                    .map_err(|e| e.to_string())?;
                Ok(data)
            })
            .await?;
        Ok(bytes)
    }
}
impl ashfox_spatial::Delivery for RegionalSource {
    type Failure = CoverFailure;
    fn blocks(&self) -> ashfox_spatial::PackBlocks {
        self.blocks.clone()
    }
    fn generation(&self) -> &str {
        &self.generation
    }
    /// Those of the named sections that the tile holds, from one bounded range read.
    async fn sections(
        &self,
        tile: &RegionalTileRecord,
        names: &[&str],
    ) -> Result<RegionalSections, Self::Failure> {
        let path = self.path(&tile.pack.path)?;
        let (offset, length) = section_span(tile, names);
        let server = self.server.clone();
        let at = path.clone();
        let id = format!("{}:{offset}:{length}", tile.pack.sha256);
        let bytes = self
            .acquire(id.clone(), length, async move {
                Self::read(&server, &at, offset, length, false).await
            })
            .await?;
        RegionalSections::verify(bytes.clone(), tile, names).map_err(|e| {
            self.cache.lock().unwrap().reject(id, &bytes);
            e.into()
        })
    }

    /// Brick ranges lie in the one cache by pack digest and range. One read brings the absent ones.
    async fn read_pack(
        &self,
        file: &RegionalFileRef,
        ranges: &[&ashfox_spatial::RegionalRange],
    ) -> Result<Vec<Arc<Vec<u8>>>, Self::Failure> {
        let ids: Vec<_> = ranges
            .iter()
            .map(|r| format!("{}:{}:{}", file.sha256, r.offset, r.length))
            .collect();
        let mut out: Vec<_> = {
            let mut cache = self.cache.lock().unwrap();
            ids.iter().map(|id| cache.held(id)).collect()
        };
        let absent: Vec<_> = (0..ids.len()).filter(|&i| out[i].is_none()).collect();
        if !absent.is_empty() {
            let wanted: Vec<_> = absent.iter().map(|&i| ranges[i].clone()).collect();
            let names: Vec<_> = absent.iter().map(|&i| &ids[i]).collect();
            let id = format!("{}:{:?}", file.sha256, names);
            let path = self.path(&file.path)?;
            let server = self.server.clone();
            let size = wanted.iter().map(|r| r.length).sum();
            let parts = self
                .acquire(id.clone(), size, async move {
                    Self::read_ranges(&server, &path, &wanted).await
                })
                .await?;
            self.cache.lock().unwrap().split(&id, &names, &parts);
            for (i, part) in absent.into_iter().zip(parts.iter()) {
                out[i] = Some(part.clone());
            }
        }
        Ok(out.into_iter().flatten().collect())
    }
}
