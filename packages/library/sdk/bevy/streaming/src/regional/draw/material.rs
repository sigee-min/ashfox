//! The two materials all tiles share: voxel terrain over texture arrays, and the water of the
//! look. Both follow the look plan and the weather.

use super::look::AshfoxRegionalLook;
use ashfox_bevy_foundation::regional::{RegionalLayer, RegionalTextureArray};
use ashfox_bevy_look::layers::SurfaceTable;
use ashfox_bevy_look::wet_material::{AshfoxWetParams, AshfoxWetnessState, build_wet_kernel_wgsl};
use ashfox_bevy_look::{
    AshfoxLookRegistry, AshfoxWaterExtension, AshfoxWaterMaterial, AshfoxWaterParams,
};
use bevy::asset::{Asset, Assets, Handle, uuid_handle};
use bevy::color::Color;
use bevy::ecs::system::{Res, ResMut};
use bevy::image::Image;
use bevy::math::Vec4;
use bevy::mesh::MeshVertexBufferLayoutRef;
use bevy::pbr::{
    ExtendedMaterial, MaterialExtension, MaterialExtensionKey, MaterialExtensionPipeline,
    StandardMaterial,
};
use bevy::reflect::TypePath;
use bevy::render::render_resource::{
    AsBindGroup, RenderPipelineDescriptor, ShaderType, SpecializedMeshPipelineError,
};
use bevy::shader::{Shader, ShaderRef};
use bevy::time::Time;
use std::f32::consts::PI;

pub(crate) const TERRAIN_SHADER: Handle<Shader> =
    uuid_handle!("5d0c1a77-3b1e-4f0a-9a52-0c5b7e2f9a11");
pub(crate) const VERTEX_SHADER: Handle<Shader> =
    uuid_handle!("b56aaf99-a136-4811-974e-e8d48dc66856");

pub(crate) fn vertex_shader() -> Shader {
    Shader::from_wesl(
        include_str!("terrain_vertex.wgsl"),
        "ashfox_regional_vertex.wesl",
    )
}

const CREVICE: &str = include_str!("terrain_crevice.wgsl");

pub(crate) fn terrain_shader() -> Shader {
    let wet = build_wet_kernel_wgsl();
    let source = format!("{}\n{CREVICE}\n{wet}", include_str!("terrain.wgsl"));
    Shader::from_wesl(source, "ashfox_regional_terrain.wesl")
}

#[derive(Clone, Copy, Debug, ShaderType)]
pub(crate) struct TerrainParams {
    lamp: Vec4,
    /// x: weight of the bounce tint, y: gain of what layers give off, z: tiles per metre.
    tint: Vec4,
    layers: SurfaceTable,
    /// What a layer gives off per texel.
    glow: [Vec4; 255],
}

#[derive(Asset, AsBindGroup, TypePath, Clone, Debug)]
/// The regional texture arrays and lighting shared by static and editable terrain.
pub struct RegionalTerrain {
    #[texture(116, filterable = false, visibility(fragment))]
    shore: Option<Handle<Image>>,
    #[uniform(111)]
    bounds: [Vec4; 255],
    #[uniform(110)]
    wind: f32,
    #[uniform(112)]
    physical: ashfox_bevy_look::layers::LayerMap,
    #[uniform(100)]
    params: TerrainParams,
    #[texture(101, dimension = "2d_array")]
    #[sampler(102)]
    base: Handle<Image>,
    #[texture(103, dimension = "2d_array")]
    #[sampler(106)]
    mr: Handle<Image>,
    #[texture(104, dimension = "2d_array")]
    normal: Handle<Image>,
    #[uniform(105)]
    wet: AshfoxWetParams,
}

impl MaterialExtension for RegionalTerrain {
    fn vertex_shader() -> ShaderRef {
        VERTEX_SHADER.clone().into()
    }

    fn prepass_vertex_shader() -> ShaderRef {
        Self::vertex_shader()
    }

    fn deferred_vertex_shader() -> ShaderRef {
        Self::vertex_shader()
    }

    fn specialize(
        _pipeline: &MaterialExtensionPipeline,
        descriptor: &mut RenderPipelineDescriptor,
        layout: &MeshVertexBufferLayoutRef,
        _key: MaterialExtensionKey<Self>,
    ) -> Result<(), SpecializedMeshPipelineError> {
        use super::mesh::{GRID, LIGHT, SURFACE};
        if layout.0.contains(super::voxel_material::ORDINAL) {
            return Ok(());
        }
        descriptor.vertex.buffers = vec![layout.0.get_layout(&[
            GRID.at_shader_location(0),
            SURFACE.at_shader_location(1),
            LIGHT.at_shader_location(2),
        ])?];
        // Native forward and prepass varyings for the decoded values.
        for flag in [
            "VERTEX_POSITIONS",
            "VERTEX_NORMALS",
            "VERTEX_UVS",
            "VERTEX_UVS_A",
            "VERTEX_UVS_B",
            "VERTEX_COLORS",
            "VERTEX_TANGENTS",
        ] {
            descriptor.vertex.shader_defs.push(flag.into());
            if let Some(fragment) = &mut descriptor.fragment {
                fragment.shader_defs.push(flag.into());
            }
        }
        Ok(())
    }

    fn fragment_shader() -> ShaderRef {
        TERRAIN_SHADER.clone().into()
    }
}

pub(crate) type RegionalTerrainMaterial = ExtendedMaterial<StandardMaterial, RegionalTerrain>;

/// Packs the layer table of the ground for the shader.
fn layer_table(layers: &[RegionalLayer]) -> (SurfaceTable, [Vec4; 255]) {
    let mut glow = [Vec4::ZERO; 255];
    for (at, layer) in layers.iter().take(255).enumerate() {
        if let Some(emissive) = layer.emissive {
            let [r, g, b] = emissive.rgb.map(|v| v as f32 * emissive.intensity);
            glow[at] = Vec4::new(r, g, b, 0.0);
        }
    }
    (layers.into(), glow)
}

/// The terrain material over the base, packed channel and normal arrays.
pub(crate) fn terrain_material(
    array: &RegionalTextureArray,
    block_meters: f64,
    [base, mr, normal]: [Handle<Image>; 3],
) -> RegionalTerrainMaterial {
    let (layers, glow) = layer_table(&array.layers);
    ExtendedMaterial {
        base: StandardMaterial {
            base_color: Color::WHITE,
            perceptual_roughness: 1.0,
            metallic: 0.0,
            ..Default::default()
        },
        extension: RegionalTerrain {
            shore: None,
            bounds: std::array::from_fn(|i| {
                array
                    .layers
                    .get(i)
                    .and_then(|l| l.plant_bounds.zip(l.cards))
                    .map_or(Vec4::ZERO, |([left, top, right], cards)| {
                        let [left, top, right] = [left, top, right].map(|n| n as f32 / 128.);
                        Vec4::new(left, top, right, cards as u32 as f32)
                    })
            }),
            wind: 0.,
            physical: Default::default(),
            params: TerrainParams {
                lamp: Vec4::ZERO,
                tint: Vec4::new(0.0, 0.0, block_meters.recip() as f32, 0.0),
                layers,
                glow,
            },
            base,
            mr,
            normal,
            wet: AshfoxWetParams::default(),
        },
    }
}

pub(crate) fn water_material() -> AshfoxWaterMaterial {
    AshfoxWaterExtension::material(
        StandardMaterial {
            double_sided: true,
            cull_mode: None,
            ..Default::default()
        },
        AshfoxWaterParams::default(),
    )
}

#[derive(bevy::ecs::system::SystemParam)]
pub(crate) struct Surfaces<'w> {
    rooms: Option<Res<'w, ashfox_bevy_look::interiors::RoomFields>>,
    terrain: Option<ResMut<'w, Assets<RegionalTerrainMaterial>>>,
    clusters: Option<ResMut<'w, Assets<super::clusters::ClusterMaterial>>>,
    water: Option<ResMut<'w, Assets<AshfoxWaterMaterial>>>,
    ground: Option<ResMut<'w, Assets<super::voxel_material::Ground>>>,
    shells: Option<ResMut<'w, Assets<super::voxel_material::Shell>>>,
    details: Option<ResMut<'w, Assets<super::trim::Detail>>>,
}

#[derive(bevy::ecs::system::SystemParam)]
pub(super) struct Bindings<'w, 's> {
    cache: Option<ResMut<'w, ashfox_bevy_look::render::AshfoxMaterialCache>>,
    roots: bevy::prelude::Query<'w, 's, &'static mut ashfox_bevy_look::layers::AshfoxLayerArrays>,
    wet: Option<ResMut<'w, Assets<ashfox_bevy_look::AshfoxWetMaterial>>>,
    clusters: ResMut<'w, Assets<super::clusters::ClusterMaterial>>,
    ground: ResMut<'w, Assets<super::voxel_material::Ground>>,
    shells: ResMut<'w, Assets<super::voxel_material::Shell>>,
    details: ResMut<'w, Assets<super::trim::Detail>>,
}

// Assets::iter_mut queues a material rebuild even when the value stays the same.
fn update<M: Asset>(assets: &mut Assets<M>, matches: impl Fn(&M) -> bool, bind: impl Fn(&mut M)) {
    let ids: Vec<_> = assets
        .iter()
        .filter_map(|(id, m)| matches(m).then_some(id))
        .collect();
    for id in ids {
        bind(&mut assets.get_mut(id).unwrap());
    }
}

impl Bindings<'_, '_> {
    pub fn publish(
        &mut self,
        terrain: &mut Assets<RegionalTerrainMaterial>,
        old: &Handle<Image>,
        binding: &super::textures::Binding,
    ) {
        let ground = |m: &mut RegionalTerrain| {
            [m.base, m.mr, m.normal] = binding.handles.clone();
            m.physical = binding.physical;
        };
        let uses =
            |m: &ashfox_bevy_look::AshfoxWetMaterial| m.extension.layer_base.as_ref() == Some(old);
        let wet = |m: &mut ashfox_bevy_look::AshfoxWetMaterial| {
            let e = &mut m.extension;
            [e.layer_base, e.layer_mr, e.layer_normal] = binding.handles.clone().map(Some);
            e.physical = binding.physical;
        };
        update(
            terrain,
            |m| m.extension.base == *old,
            |m| ground(&mut m.extension),
        );
        update(
            &mut self.ground,
            |m| m.base.extension.base == *old,
            |m| ground(&mut m.base.extension),
        );
        update(&mut self.clusters, |m| uses(&m.base), |m| wet(&mut m.base));
        update(&mut self.shells, |m| uses(&m.base), |m| wet(&mut m.base));
        update(&mut self.details, |m| uses(&m.base), |m| wet(&mut m.base));
        if let Some(materials) = &mut self.wet {
            update(materials, uses, wet);
        }
        for mut root in &mut self.roots {
            if root.base == *old {
                binding.bind(&mut root);
            }
        }
        if let Some(cache) = &mut self.cache {
            cache.rebind_array(old.id(), binding.handles[0].id());
        }
    }
}

/// Carries the look plan and the weather into the two materials.
pub(crate) fn sync_surfaces(
    registry: Option<Res<AshfoxLookRegistry>>,
    look: Res<AshfoxRegionalLook>,
    (weather, time): (Option<Res<AshfoxWetnessState>>, Option<Res<Time>>),
    mut assets: Surfaces,
    mut state: ResMut<crate::regional::plugin::AshfoxRegionalState>,
    mut images: ResMut<Assets<Image>>,
    origin: super::spawn::Origin,
) {
    let plan = registry.as_ref().and_then(|r| r.get(&look.key));
    let Some(plan) = plan else { return };
    for open in state.worlds_mut() {
        bind_surfaces(
            open,
            plan,
            &look,
            &mut assets,
            &mut images,
            &origin,
            (weather.as_deref(), time.as_deref()),
        );
    }
}

fn bind_surfaces(
    open: &mut crate::regional::world::OpenWorld,
    plan: &ashfox_bevy_look::AshfoxLookPlan,
    look: &AshfoxRegionalLook,
    assets: &mut Surfaces,
    images: &mut Assets<Image>,
    origin: &super::spawn::Origin,
    (weather, time): (Option<&AshfoxWetnessState>, Option<&Time>),
) {
    let header = &open.index.header;
    open.picture.publish_shore(
        header.tile_blocks as usize,
        header.block_meters as f32,
        plan,
        images,
    );
    let shore = &open.picture.shore;
    let surfaces = open.picture.surfaces.as_ref();
    let Some(surfaces) = surfaces else {
        return;
    };
    let seconds = time.as_ref().map_or(0.0, |t| t.elapsed_secs());
    // The native view clock wraps. Bind only its epoch so a moving shore
    // never forces every terrain and rock material to rebuild each frame.
    let epoch = time.map_or(0., |t| (t.elapsed() - t.elapsed_wrapped()).as_secs_f32());
    let weather = weather.map_or_else(|| AshfoxWetnessState::from_plan(plan), |w| *w);
    let rooms = assets
        .rooms
        .as_ref()
        .map(|r| r.binding(&look.key))
        .unwrap_or_default();
    let anchor = open.placement.local(
        origin.anchor_cell().0.as_dvec3() * origin.config().cell_size_m,
        header.block_meters,
    );
    // Only rain animates the wet shader's ripple phase. Water has its own clock.
    let wet = |mut params: AshfoxWetParams| {
        params.shore_grid = shore.grid;
        params.shore_origin = anchor.as_vec3().extend(epoch);
        params.shore_bounds = shore.bounds
            - Vec4::new(
                anchor.x as f32,
                anchor.z as f32,
                anchor.x as f32,
                anchor.z as f32,
            );
        params.apply_state(
            plan,
            weather,
            if weather.rain_intensity > 0. {
                seconds
            } else {
                0.
            },
        );
        params
    };
    let gain = plan.emissive.stage_gain;
    let changed = |m: &ashfox_bevy_look::AshfoxWetMaterial| {
        let e = &m.extension;
        if let Some(base) = &e.layer_base
            && !open
                .picture
                .arrays
                .iter()
                .chain(&open.picture.clusters.pages)
                .any(|array| &array.base == base)
        {
            return false;
        }
        e.shore != shore.image
            || e.layers.room_end != rooms.0
            || e.rooms != rooms.1
            || e.layers.glow_gain != gain
            || e.params != wet(e.params)
    };
    let bind = |m: &mut ashfox_bevy_look::AshfoxWetMaterial| {
        let e = &mut m.extension;
        e.shore = shore.image.clone();
        (e.layers.room_end, e.rooms) = rooms.clone();
        e.layers.glow_gain = gain;
        e.params = wet(e.params);
    };
    if let Some(materials) = assets.clusters.as_mut() {
        update(materials, |m| changed(&m.base), |m| bind(&mut m.base));
    }
    if let Some(materials) = assets.shells.as_mut() {
        let sway = plan.wind * f32::from_bits(ashfox_voxel_core::SPRIGS[4]);
        update(
            materials,
            |m| changed(&m.base) || m.base.extension.layers.flora.x != sway,
            |m| {
                // The wind is common, the shore belongs to one placement.
                if changed(&m.base) {
                    bind(&mut m.base);
                }
                m.base.extension.layers.flora.x = sway;
            },
        );
    }
    if let Some(materials) = assets.details.as_mut() {
        update(materials, |m| changed(&m.base), |m| bind(&mut m.base));
    }
    if let Some(materials) = assets.terrain.as_mut()
        && let Some(mut material) = materials.get_mut(&surfaces.terrain)
    {
        // A full baked pool is lit as by one candela at one metre, in the units of the lamps.
        let glow = plan.emissive.emission_level / PI;
        let [r, g, b] = plan.emissive.block_light_linear;
        let lamp = Vec4::new(r, g, b, glow);
        let mut tint = material.extension.params.tint;
        tint.x = 1.0 - plan.emissive.emission_level;
        tint.y = gain;
        let params = wet(material.extension.wet);
        let wind = plan.wind;
        let changed = |e: &RegionalTerrain| {
            e.shore != shore.image
                || e.wind != wind
                || e.params.lamp != lamp
                || e.params.tint != tint
                || e.wet != params
        };
        let bind = |e: &mut RegionalTerrain| {
            e.shore = shore.image.clone();
            e.wind = wind;
            e.params.lamp = lamp;
            e.params.tint = tint;
            e.wet = params;
        };
        if changed(&material.extension) {
            bind(&mut material.extension);
        }
        if let Some(pages) = assets.ground.as_mut() {
            update(
                pages,
                |m| m.base.extension.base == material.extension.base && changed(&m.base.extension),
                |m| bind(&mut m.base.extension),
            );
        }
    }
    if let Some(materials) = assets.water.as_mut()
        && let Some(mut material) = materials.get_mut(&surfaces.water)
    {
        let params = &mut material.extension.params;
        params.ripple_rate = weather.ripple_rate;
        params.ripple_phase = seconds * weather.ripple_rate;
        params.apply_plan(plan, seconds, weather.rain_intensity);
    }
}

#[test]
fn regional_water_transmits_the_bed_once_from_either_face() {
    use ashfox_bevy_look::{AshfoxLookPlugin, AshfoxWaterMaterial as Water};
    use bevy::render::{RenderPlugin, render_resource::TextureFormat, view::screenshot::*};
    use bevy::{camera::RenderTarget, core_pipeline::prepass::DepthPrepass, prelude::*};
    use bevy::{core_pipeline::tonemapping::Tonemapping, pbr::ScreenSpaceTransmission as Sst};
    let (mut a, mut render) = (App::new(), RenderPlugin::default());
    render.synchronous_pipeline_compilation = true;
    a.add_plugins((DefaultPlugins.set(render), AshfoxLookPlugin::new()));
    a.finish();
    a.cleanup();
    let w = a.world_mut();
    let image = Image::new_target_texture(32, 32, TextureFormat::Rgba16Float, None);
    let image: Handle<Image> = w.add_asset(image);
    let at = Transform::from_xyz(0.0, 5.0, 0.0).looking_at(Vec3::ZERO, Vec3::Z);
    let into = (RenderTarget::from(image.clone()), at, Tonemapping::None);
    let eye = (Camera3d::default(), DepthPrepass, Sst::default(), into);
    w.spawn(eye);
    let mut bed = StandardMaterial::from_color(Color::linear_rgb(0.5, 0.5, 0.5));
    bed.unlit = true;
    let bed: Handle<StandardMaterial> = w.add_asset(bed);
    let mut clear = water_material();
    let p = &mut clear.extension.params;
    p.sun_color = default();
    p.sun_dir = Vec3::new(0.8, 0.6, 0.0);
    let mut water = clear.clone();
    let (k, p) = (
        Vec3::new(0.62, 0.28, 0.24),
        &mut water.extension.params.bodies[0],
    );
    (p.extinction_rgb, p.shore_extinction_rgb) = (k, k);
    let [water, clear]: [Handle<Water>; 2] = [water, clear].map(|m| w.add_asset(m));
    let plane = w.add_asset(Mesh::from(Plane3d::new(Vec3::Y, Vec2::splat(9.0))));
    let below = Transform::from_xyz(0.0, -1.0, 0.0);
    w.spawn((Mesh3d(plane.clone()), MeshMaterial3d(bed.clone()), below));
    let top = w.spawn((Mesh3d(plane), MeshMaterial3d(water.clone()))).id();
    let shot = |a: &mut App| {
        (0..8).for_each(|_| a.update());
        let (tx, rx) = std::sync::mpsc::channel();
        let mut shot = a.world_mut().spawn(Screenshot::image(image.clone()));
        shot.observe(move |s: On<ScreenshotCaptured>| {
            let _ = tx.send(s.image.get_color_at(16, 16).unwrap().to_linear().to_vec3());
        });
        let mut frames = std::iter::repeat_with(|| a.update());
        frames.find_map(|_| rx.try_recv().ok()).unwrap()
    };

    // A metre to the bed, with the oblique sun bent at the interface.
    let path = 1.
        + (1. - (0.8_f32 / ashfox_bevy_look::materials::WATER_IOR as f32).powi(2))
            .sqrt()
            .recip();
    for (angle, rgb) in [(0., Vec3::splat(0.5)), (PI, Vec3::new(0.8, 0.3, 0.6))] {
        let w = a.world_mut();
        w.resource_mut::<Assets<StandardMaterial>>()
            .get_mut(&bed)
            .unwrap()
            .base_color = Color::linear_rgb(rgb.x, rgb.y, rgb.z);
        w.entity_mut(top).insert((
            Transform::from_rotation(Quat::from_rotation_x(angle)),
            MeshMaterial3d(clear.clone()),
        ));
        let reference = shot(&mut a);
        a.world_mut()
            .entity_mut(top)
            .insert(MeshMaterial3d(water.clone()));
        let shallow = shot(&mut a);
        assert!(
            (reference - rgb * 0.98).abs().max_element() < 0.01,
            "{reference}"
        );
        assert!(
            (shallow - reference * (-path * k).exp())
                .abs()
                .max_element()
                < 0.01,
            "{shallow} through {reference}"
        );
    }
}
