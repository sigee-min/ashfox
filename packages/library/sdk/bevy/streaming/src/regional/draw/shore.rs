//! One page per resident water tile, addressed in world blocks at its own level.
//! Each cell is one exact half-block height and a body slot. Zero means uncovered.
use super::spawn::WorldPicture;
use ashfox_bevy_foundation::regional::TileKey;
use bevy::asset::{Assets, Handle, RenderAssetUsages};
use bevy::image::Image;
use bevy::math::{DVec3, Vec4};
use bevy::mesh::{Mesh, VertexAttributeValues as Values};
use bevy::render::render_resource::{Extent3d, TextureDimension, TextureFormat};

pub(super) struct Page {
    data: Vec<f32>,
    low: bevy::math::Vec2,
    high: bevy::math::Vec2,
}

pub(super) fn columns(mesh: &Mesh, origin: DVec3, side: usize, block: f64, key: TileKey) -> Page {
    let Some(Values::Float32x3(points)) = mesh.attribute(Mesh::ATTRIBUTE_POSITION) else {
        unreachable!()
    };
    let Some(Values::Float32x3(normals)) = mesh.attribute(Mesh::ATTRIBUTE_NORMAL) else {
        unreachable!()
    };
    let Some(Values::Float32x2(body)) = mesh.attribute(Mesh::ATTRIBUTE_UV_1) else {
        unreachable!()
    };
    let mut page = Page {
        data: vec![0.; side * side],
        low: bevy::math::Vec2::splat(f32::INFINITY),
        high: bevy::math::Vec2::splat(f32::NEG_INFINITY),
    };
    let step = block * f64::from(1u32 << key.level);
    // emitWater makes two triangles per lattice square, including the coarse levels.
    let mut indices = mesh.indices().unwrap().iter();
    while let (Some(a), Some(b), Some(c)) = (indices.next(), indices.next(), indices.next()) {
        if normals[a][1] < 0.95 {
            continue;
        }
        let point = |i: usize| DVec3::from_array(points[i].map(f64::from));
        let center = origin + (point(a) + point(b) + point(c)) / 3.;
        let cell = |p: f64, k: i32| (p / step).floor() as i64 - i64::from(k) * side as i64;
        let (x, z) = (cell(center.x, key.x), cell(center.z, key.z));
        if !(0..side as i64).contains(&x) || !(0..side as i64).contains(&z) {
            continue;
        }
        let span = (1u32 << key.level) as f32;
        let pos = bevy::math::Vec2::new(
            (center.x / step).floor() as f32,
            (center.z / step).floor() as f32,
        ) * span;
        page.low = page.low.min(pos);
        page.high = page.high.max(pos + span);
        let at = z as usize * side + x as usize;
        let ticks = (center.y * 2. / block).round() as i32;
        let value = (ticks * 16 + (body[a][1] as i32 & 255) + 1) as f32;
        if page.data[at] == 0. || page.data[at] < value {
            page.data[at] = value;
        }
    }
    page
}

#[derive(Default)]
pub(super) struct Shore {
    pub dirty: bool,
    pub image: Option<Handle<Image>>,
    pub grid: Vec4,
    pub bounds: Vec4,
}

// RGBA32F. Directory load <= 1/2, then four columns per texel. At most 64 MiB.
const WIDTH: usize = 2048;
impl WorldPicture {
    pub(super) fn publish_shore(
        &mut self,
        side: usize,
        block: f32,
        plan: &ashfox_bevy_look::AshfoxLookPlan,
        images: &mut Assets<Image>,
    ) {
        if !self.shore.dirty {
            return;
        }
        self.shore = Shore::default();
        let visible = self
            .visible
            .iter()
            .filter_map(|key| Some((key, self.resident.get(key)?.water.as_ref()?)))
            .collect::<Vec<_>>();
        if visible.is_empty() {
            return;
        }
        let entries = (2 * visible.len()).next_power_of_two();
        // The directory is followed by one wave row per active body. Only
        // wet fragments fetch it. Dry receivers need just the uniform bounds.
        let first = entries + plan.water.len();
        let cells = side * side;
        let rows = (first + visible.len() * cells.div_ceil(4)).div_ceil(WIDTH);
        if rows > WIDTH {
            bevy::log::error!("Visible shore exceeds the water page limit");
            return;
        }
        let mut data = vec![0f32; rows * WIDTH * 4];
        let mut levels = 0;
        let mut low = bevy::math::Vec2::splat(f32::INFINITY);
        let mut high = bevy::math::Vec2::splat(f32::NEG_INFINITY);
        for (i, (key, page)) in visible.into_iter().enumerate() {
            let hash = (key.x as u32).wrapping_mul(73856093)
                ^ (key.z as u32).wrapping_mul(19349663)
                ^ key.level;
            let mut at = hash as usize & (entries - 1);
            while data[at * 4 + 3] != 0. {
                at = (at + 1) & (entries - 1);
            }
            low = low.min(page.low);
            high = high.max(page.high);
            let start = first + i * cells.div_ceil(4);
            data[at * 4..at * 4 + 4].copy_from_slice(&[
                key.x as f32,
                key.z as f32,
                key.level as f32,
                start as f32,
            ]);
            data[start * 4..start * 4 + cells].copy_from_slice(&page.data);
            levels = levels.max(key.level + 1);
        }
        self.shore.bounds = Vec4::new(low.x - 1., low.y - 1., high.x + 1., high.y + 1.) * block;
        for (i, body) in plan.water.iter().enumerate() {
            let row = (entries + i) * 4;
            data[row..row + 3].copy_from_slice(&[
                body.wave_length_m,
                body.wave_amplitude_m,
                body.wave_clock,
            ]);
        }
        let image = Image::new(
            Extent3d {
                width: WIDTH as u32,
                height: rows as u32,
                depth_or_array_layers: 1,
            },
            TextureDimension::D2,
            data.into_iter().flat_map(f32::to_le_bytes).collect(),
            TextureFormat::Rgba32Float,
            RenderAssetUsages::RENDER_WORLD,
        );
        self.shore.grid = Vec4::new(side as f32, block, entries as f32, levels as f32);
        self.shore.image = Some(images.add(image));
    }
}
