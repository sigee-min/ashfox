//! When the GPU holds a tile. A tile is reported only after the render world has prepared every
//! mesh and material it is drawn with, so a swap never shows a hole.

use ashfox_bevy_foundation::regional::TileKey;
use bevy::asset::{AssetId, UntypedAssetId};
use bevy::ecs::resource::Resource;
use bevy::ecs::system::Res;
use bevy::mesh::Mesh;
use bevy::pbr::PreparedMaterial;
use bevy::render::erased_render_asset::ErasedRenderAssets;
use bevy::render::mesh::RenderMesh;
use bevy::render::render_asset::RenderAssets;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};

/// The assets one tile waits for.
pub(crate) struct Waiting {
    pub(crate) meshes: Vec<AssetId<Mesh>>,
    pub(crate) materials: Vec<UntypedAssetId>,
}

/// The serial of a world and a tile of it.
pub(crate) type Upload = (u64, TileKey);

#[derive(Default)]
struct Queue {
    waiting: HashMap<Upload, Waiting>,
    done: Vec<Upload>,
}

/// Shared by the main and the render world.
#[derive(Resource, Clone, Default)]
pub(crate) struct Uploads(Arc<Mutex<Queue>>);

impl Uploads {
    fn queue<T>(&self, run: impl FnOnce(&mut Queue) -> T) -> T {
        run(&mut self.0.lock().unwrap_or_else(PoisonError::into_inner))
    }

    pub(crate) fn wait(&self, upload: Upload, assets: Waiting) {
        self.queue(|q| q.waiting.insert(upload, assets));
    }

    pub(crate) fn forget(&self, upload: Upload) {
        self.queue(|q| {
            q.waiting.remove(&upload);
            q.done.retain(|&done| done != upload);
        });
    }

    /// Forgets what closed worlds still wait for.
    pub(crate) fn keep(&self, open: impl Fn(u64) -> bool) {
        self.queue(|q| q.waiting.retain(|&(serial, _), _| open(serial)));
    }

    /// The tiles the GPU has taken since the last call.
    pub(crate) fn take(&self) -> Vec<Upload> {
        self.queue(|q| std::mem::take(&mut q.done))
    }
}

/// Runs in the render world once the assets of the frame are prepared.
pub(crate) fn confirm(
    uploads: Res<Uploads>,
    meshes: Res<RenderAssets<RenderMesh>>,
    materials: Res<ErasedRenderAssets<PreparedMaterial>>,
) {
    uploads.queue(|queue| {
        let held = |assets: &Waiting| {
            assets.meshes.iter().all(|&id| meshes.get(id).is_some())
                && assets
                    .materials
                    .iter()
                    .all(|&id| materials.get(id).is_some())
        };
        let done = &mut queue.done;
        queue.waiting.retain(|&key, assets| {
            let held = held(assets);
            if held {
                done.push(key);
            }
            !held
        });
    });
}
