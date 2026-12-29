//! Instance-local effects for authored glTF surface materials.
use crate::AshfoxWetMaterial;
use crate::wet_material::{wet_prepass_source, wet_surface_source};
use bevy::{
    asset::uuid_handle,
    gltf::GltfMaterialExtras,
    material::AlphaMode,
    mesh::{MeshTag, MeshVertexBufferLayoutRef, skinning::SkinnedMesh},
    pbr::{ExtendedMaterial, MaterialExtension, MaterialExtensionKey, MaterialExtensionPipeline},
    prelude::*,
    render::{
        render_resource::{
            AsBindGroup, RenderPipelineDescriptor, ShaderType, SpecializedMeshPipelineError,
        },
        storage::ShaderBuffer,
    },
    shader::ShaderRef,
};
use std::collections::BTreeMap;

macro_rules! material_controls {
    ($($slot:ident { $($field:ident: ($min:expr, $max:expr, $discrete:expr, $unit:literal),)* })*) => {
        /// Stable preset slot identifiers.
        #[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, serde::Deserialize)]
        #[serde(rename_all = "snake_case")]
        pub enum MaterialSlot { $(#[doc=stringify!($slot)] $slot,)* }
        /// A complete override for one slot in the preset.
        #[derive(Clone, Copy, Debug)]
        pub enum MaterialControl { $(#[doc=stringify!($slot)] $slot { $(#[doc=$unit] $field:f32,)* },)* }
        impl MaterialSlot {
            fn limits(self) -> &'static [(f32,f32,bool)] {
                match self { $(Self::$slot => &[$(($min,$max,$discrete),)*],)* }
            }
        }
        impl MaterialControl {
            fn values(self) -> (MaterialSlot, Vec<f32>) {
                match self { $(Self::$slot { $($field,)* } => (MaterialSlot::$slot, vec![$($field,)*]),)* }
            }
        }
    }
}
include!("effect_controls.rs");

type Tracks = BTreeMap<MaterialSlot, Vec<Vec<f32>>>;
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Preset {
    surface: String,
    slots: Tracks,
    rects: Vec<[f32; 4]>,
}

fn valid_sample(slot: MaterialSlot, row: &[f32]) -> bool {
    let limits = slot.limits();
    row.len() == limits.len()
        && row.iter().zip(limits).all(|(&v, &(low, high, integer))| {
            (low..=high).contains(&v) && (!integer || v.fract() == 0.)
        })
}

impl Preset {
    fn validate(&self) -> Result<(), &'static str> {
        if self.surface.is_empty()
            || self.slots.is_empty()
            || self.rects.is_empty()
            || self.rects.iter().any(|&[x, y, w, h]| {
                !(x >= 0. && y >= 0. && w > 0. && h > 0. && x + w <= 1. && y + h <= 1.)
            })
        {
            return Err("Invalid material effect binding");
        }
        for (&slot, rows) in &self.slots {
            let Some((defaults, keys)) = rows.split_first() else {
                return Err("Missing defaults");
            };
            if !valid_sample(slot, defaults) {
                return Err("Invalid material default");
            }
            let mut prev = -1.;
            for row in keys {
                let Some((&time, values)) = row.split_first() else {
                    return Err("Missing key time");
                };
                if !time.is_finite() || time < 0. || time <= prev || !valid_sample(slot, values) {
                    return Err("Invalid material key");
                }
                prev = time;
            }
        }
        Ok(())
    }
}

/// Attach to an individual mesh with a declared preset. Keep caller time in seconds.
#[derive(Component)]
pub struct MaterialEffects {
    surface: String,
    slots: Tracks,
    overrides: BTreeMap<MaterialSlot, Vec<f32>>,
    seconds: f32,
    rects: Vec<[f32; 4]>,
}

impl MaterialEffects {
    /// Resolve the material extras of a loaded mesh. Unslotted surfaces return None.
    pub fn read(extras: &GltfMaterialExtras) -> Result<Option<Self>, &'static str> {
        #[derive(serde::Deserialize)]
        struct Extras {
            #[serde(rename = "ashfoxMaterialEffects")]
            effects: Option<Preset>,
        }
        let extras: Extras =
            serde_json::from_str(&extras.value).map_err(|_| "Invalid material extras")?;
        let Some(data) = extras.effects else {
            return Ok(None);
        };
        data.validate()?;
        Ok(Some(Self {
            surface: data.surface,
            slots: data.slots,
            rects: data.rects,
            overrides: BTreeMap::new(),
            seconds: 0.,
        }))
    }
    /// Stable surface identifier in the model.
    pub fn surface(&self) -> &str {
        &self.surface
    }
    /// Override a declared control until reset.
    pub fn set(&mut self, control: MaterialControl) -> Result<(), &'static str> {
        let (slot, values) = control.values();
        if !self.slots.contains_key(&slot) || !valid_sample(slot, &values) {
            return Err("Invalid material override");
        }
        self.overrides.insert(slot, values);
        Ok(())
    }
    /// Sample tracks at absolute time. Repeating a time freezes the effect.
    pub fn seek(&mut self, seconds: f32) -> Result<(), &'static str> {
        if !seconds.is_finite() || seconds < 0. {
            return Err("Invalid effect time");
        }
        self.seconds = seconds;
        Ok(())
    }
    /// Restore authored controls at time zero.
    pub fn reset(&mut self) {
        self.overrides.clear();
        self.seconds = 0.;
    }

    fn sample<const N: usize>(&self, id: MaterialSlot) -> [f32; N] {
        if let Some(values) = self.overrides.get(&id) {
            return std::array::from_fn(|i| values[i]);
        }
        let Some(rows) = self.slots.get(&id) else {
            return [0.; N];
        };
        let keys = &rows[1..];
        let index = keys.partition_point(|row| row[0] <= self.seconds);
        if index == 0 {
            return std::array::from_fn(|i| rows[0][i]);
        }
        let a = &keys[index - 1];
        let Some(b) = keys.get(index) else {
            return std::array::from_fn(|i| a[i + 1]);
        };
        let f = (self.seconds - a[0]) / (b[0] - a[0]);
        std::array::from_fn(|i| {
            if id.limits()[i].2 {
                a[i + 1]
            } else {
                a[i + 1] + (b[i + 1] - a[i + 1]) * f
            }
        })
    }

    fn uniforms(&self) -> Params {
        use MaterialSlot::*;
        let [threshold, width, r, g, b, mask] = self.sample(Dissolve);
        let [u, v] = self.sample(UvScroll);
        let [gain, hz, phase] = self.sample(EmissivePulse);
        let cycle = |rate: f32| (f64::from(self.seconds) * f64::from(rate)).fract() as f32;
        let pulse = gain * 0.5 * (1. + ((cycle(hz) + phase) * std::f32::consts::TAU).cos());
        Params {
            cut: Vec4::new(threshold, width, mask, pulse),
            edge: Vec4::new(r, g, b, 0.),
            flash: Vec4::from_array(self.sample(HitFlash)),
            rim: Vec4::from_array(self.sample(Fresnel)),
            motion: Vec4::new(cycle(u), cycle(v), 0., 0.),
            stroke: Vec4::from_array(self.sample(Outline)),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, ShaderType)]
struct Params {
    cut: Vec4,
    edge: Vec4,
    flash: Vec4,
    rim: Vec4,
    motion: Vec4,
    stroke: Vec4,
}

#[derive(Asset, TypePath, AsBindGroup, Clone, Debug)]
#[bind_group_data(EffectKey)]
struct Extension {
    stroke: bool,
    #[uniform(113)]
    params: Params,
    #[storage(114, read_only)]
    rects: Handle<ShaderBuffer>,
}
type Slotted = ExtendedMaterial<AshfoxWetMaterial, Extension>;
const FORWARD: Handle<Shader> = uuid_handle!("ce4c87db-1011-4548-98cd-67829646541c");
const DEPTH: Handle<Shader> = uuid_handle!("82227c21-8040-4c60-a8b9-0528045804db");

#[derive(Clone, Copy, Hash, Eq, PartialEq)]
struct EffectKey(bool);
impl From<&Extension> for EffectKey {
    fn from(value: &Extension) -> Self {
        Self(value.stroke)
    }
}
const OUTLINE: Handle<Shader> = uuid_handle!("12967ed3-2585-4bf6-9196-0f0a6b3a78b4");

impl MaterialExtension for Extension {
    fn specialize(
        _: &MaterialExtensionPipeline,
        descriptor: &mut RenderPipelineDescriptor,
        _: &MeshVertexBufferLayoutRef,
        key: MaterialExtensionKey<Self>,
    ) -> Result<(), SpecializedMeshPipelineError> {
        if key.bind_group_data.0 {
            descriptor.vertex.shader = OUTLINE;
            if let Some(fragment) = &mut descriptor.fragment {
                fragment.shader = OUTLINE;
            }
            if let Some(depth) = &mut descriptor.depth_stencil {
                depth.depth_write_enabled = Some(false);
                depth.bias.constant = -2;
                depth.bias.slope_scale = -24.;
            }
        }
        Ok(())
    }
    fn fragment_shader() -> ShaderRef {
        FORWARD.into()
    }
    fn prepass_fragment_shader() -> ShaderRef {
        DEPTH.into()
    }
}

fn effect_shader(depth: bool) -> Shader {
    let src = if depth {
        wet_prepass_source(
            r#"fn cut(input: VertexOutput) {
            var in = input;
            in.uv = scroll_surface(in.uv);
            prepass_sample_color_and_alpha_discard(in);
            _ = dissolve_edge(in.uv);
        }"#,
        )
    } else {
        wet_surface_source(
            "in.uv = scroll_surface(in.uv); let edge = dissolve_edge(in.uv);",
            "out.color = shade_effect(out.color, pbr_input.material.base_color.rgb, pbr_input.N, view.world_position - in.world_position.xyz, edge);",
        )
    };
    let source = format!(
        "import bevy_pbr::render::pbr_bindings::base_color_texture;\n{src}\n{}",
        include_str!("effects.wgsl")
    );
    Shader::from_wesl(
        source,
        if depth {
            "ashfox://look/effects_depth.wesl"
        } else {
            "ashfox://look/effects.wesl"
        },
    )
}

#[derive(Component)]
enum Source {
    Wet(Handle<AshfoxWetMaterial>),
    Standard(Handle<StandardMaterial>),
}

/// Install alongside the native Bevy rendering plugins. Insert MaterialEffects to bind,
/// remove it to restore the original material, or despawn the mesh to unload both.
pub struct MaterialEffectsPlugin;
impl Plugin for MaterialEffectsPlugin {
    fn build(&self, app: &mut App) {
        if !app.world().contains_resource::<Assets<AshfoxWetMaterial>>() {
            app.init_asset::<AshfoxWetMaterial>();
        }
        app.add_plugins(MaterialPlugin::<Slotted>::default())
            .add_systems(
                PostUpdate,
                (bind, sync, outlines, release)
                    .chain()
                    .after(crate::interiors::SyncRoomFields)
                    .before(bevy::asset::AssetEventSystems),
            );
        let mut shaders = app.world_mut().resource_mut::<Assets<Shader>>();
        for (id, shader) in [
            (
                OUTLINE,
                Shader::from_wesl(
                    concat!(
                        include_str!("outline.wgsl"),
                        "\n",
                        include_str!("effects.wgsl")
                    ),
                    "ashfox://look/outline.wesl",
                ),
            ),
            (FORWARD, effect_shader(false)),
            (DEPTH, effect_shader(true)),
        ] {
            shaders.insert(id.id(), shader).unwrap();
        }
    }
}

#[allow(clippy::type_complexity)]
fn bind(
    mut commands: Commands,
    meshes: Query<
        (
            Entity,
            &MaterialEffects,
            Option<&MeshMaterial3d<StandardMaterial>>,
            Option<&MeshMaterial3d<AshfoxWetMaterial>>,
        ),
        Without<Source>,
    >,
    standard: Res<Assets<StandardMaterial>>,
    wet: Res<Assets<AshfoxWetMaterial>>,
    mut materials: ResMut<Assets<Slotted>>,
    mut buffers: ResMut<Assets<ShaderBuffer>>,
) {
    for (entity, controls, plain, dressed) in &meshes {
        let (mut base, source) = if let Some(handle) = dressed {
            let Some(mat) = wet.get(&handle.0) else {
                continue;
            };
            (mat.clone(), Source::Wet(handle.0.clone()))
        } else if let Some(handle) = plain {
            let Some(mat) = standard.get(&handle.0) else {
                continue;
            };
            (
                AshfoxWetMaterial {
                    base: mat.clone(),
                    extension: default(),
                },
                Source::Standard(handle.0.clone()),
            )
        } else {
            continue;
        };
        if base.base.alpha_mode == AlphaMode::Opaque {
            base.base.alpha_mode = AlphaMode::Mask(0.);
        }
        let extension = Extension {
            stroke: false,
            params: controls.uniforms(),
            rects: buffers.add(ShaderBuffer::from(controls.rects.clone())),
        };
        let handle = materials.add(Slotted { base, extension });
        commands
            .entity(entity)
            .remove::<(
                MeshMaterial3d<StandardMaterial>,
                MeshMaterial3d<AshfoxWetMaterial>,
            )>()
            .insert((source, MeshMaterial3d(handle)));
    }
}

fn sync(
    meshes: Query<(&Source, &MaterialEffects, &MeshMaterial3d<Slotted>)>,
    wet: Res<Assets<AshfoxWetMaterial>>,
    mut materials: ResMut<Assets<Slotted>>,
) {
    for (source, controls, handle) in &meshes {
        let Some(mut mat) = materials.get_mut(&handle.0) else {
            continue;
        };
        let params = controls.uniforms();
        if mat.extension.params != params {
            mat.extension.params = params;
        }
        if let Source::Wet(handle) = source
            && let Some(src) = wet.get(handle)
        {
            let next = &src.extension;
            let old = &mat.base.extension;
            if old.params != next.params
                || old.layers.glow_gain != next.layers.glow_gain
                || old.layers.room_end != next.layers.room_end
                || old.rooms != next.rooms
            {
                mat.base.extension = next.clone();
            }
        }
    }
}

#[derive(Component)]
struct Stroke {
    material: Handle<Slotted>,
    children: Vec<Entity>,
}

// Bevy batches all translations of the same mesh and material. Tags address points on
// the stroke circle in screen space, preserving cutouts and disconnected silhouettes.
#[allow(clippy::type_complexity)]
fn outlines(
    mut commands: Commands,
    meshes: Query<
        (
            Entity,
            &Mesh3d,
            &MeshMaterial3d<Slotted>,
            Option<&MaterialEffects>,
            Option<&Stroke>,
            Option<&SkinnedMesh>,
        ),
        With<Source>,
    >,
    mut materials: ResMut<Assets<Slotted>>,
) {
    for (entity, mesh, handle, controls, stroke, skin) in &meshes {
        let Some(mat) = materials.get(&handle.0) else {
            continue;
        };
        let params = mat.extension.params;
        if controls.is_none() || params.stroke.x == 0. {
            if let Some(stroke) = stroke {
                for &child in &stroke.children {
                    commands.entity(child).despawn();
                }
                commands.entity(entity).remove::<Stroke>();
            }
        } else if let Some(stroke) = stroke {
            if let Some(mut ink) = materials.get_mut(&stroke.material)
                && ink.extension.params != params
            {
                ink.extension.params = params;
            }
        } else {
            let mut ink = mat.clone();
            ink.extension.stroke = true;
            ink.base.base.alpha_mode = AlphaMode::Blend;
            let material = materials.add(ink);
            let children = (0..16)
                .map(|i| {
                    let mut child = commands.spawn((
                        ChildOf(entity),
                        mesh.clone(),
                        MeshMaterial3d(material.clone()),
                        MeshTag::new(i),
                        bevy::light::NotShadowCaster,
                    ));
                    if let Some(skin) = skin {
                        child.insert(skin.clone());
                    }
                    child.id()
                })
                .collect();
            commands
                .entity(entity)
                .insert(Stroke { material, children });
        }
    }
}

fn release(mut commands: Commands, meshes: Query<(Entity, &Source), Without<MaterialEffects>>) {
    for (entity, source) in &meshes {
        let mut mesh = commands.entity(entity);
        mesh.remove::<(Source, MeshMaterial3d<Slotted>)>();
        match source {
            Source::Wet(h) => mesh.insert(MeshMaterial3d(h.clone())),
            Source::Standard(h) => mesh.insert(MeshMaterial3d(h.clone())),
        };
    }
}
