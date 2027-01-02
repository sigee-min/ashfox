//! One packed list per lit tile. Head photometry belongs to the shared archetype.
use super::spawn::{anchor_of, quarter};
use ashfox_bevy_foundation::regional::{RegionalHeader, RegionalLight, RegionalPlacement};
use ashfox_bevy_look::impact_lights::{LightInstance, LightOwnerId, RegionalLamp, RegionalLamps};
use bevy::math::DVec3;
use bevy::prelude::*;
use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
    sync::Arc,
};

pub(super) type Catalog = HashMap<usize, Vec<(usize, Vec3, Arc<RegionalLamp>)>>;

type Span = (usize, usize, usize);

/// Source indices refer to the validated archetype table, before any light selection.
#[derive(Default)]
pub(super) struct Exclusions(HashMap<(usize, usize), Vec<Span>>);
impl Exclusions {
    pub fn new(
        design: &ashfox_bevy_foundation::regional::RegionalArchetype,
        fragment: Option<&str>,
    ) -> Self {
        let mut cuts = Self::default();
        for (source, light) in design.lights.iter().enumerate() {
            for member in &light.members {
                let target = &design.targets[member.target];
                if target.fragment.as_deref() == fragment {
                    for &[m, p, start, count] in &target.exclude {
                        cuts.0.entry((m as usize, p as usize)).or_default().push((
                            start as usize,
                            (start + count) as usize,
                            source,
                        ));
                    }
                }
            }
        }
        for ranges in cuts.0.values_mut() {
            ranges.sort_unstable();
        }
        cuts
    }
    pub fn owner(&self, part: (usize, usize), index: usize) -> Option<usize> {
        let ranges = self.0.get(&part)?;
        let &(start, _, source) =
            ranges.get(ranges.partition_point(|&(_, end, _)| end <= index))?;
        (start <= index).then_some(source)
    }
    pub fn contains(&self, part: (usize, usize)) -> bool {
        self.0.contains_key(&part)
    }
}

/// Keep the authored identity and scale a cluster by its surviving members.
pub(super) fn installed<'a>(
    light: &'a RegionalLight,
    removed: Option<&HashSet<usize>>,
) -> Option<Cow<'a, RegionalLight>> {
    let Some(removed) = removed else {
        return Some(Cow::Borrowed(light));
    };
    if !light.members.iter().any(|m| removed.contains(&m.target)) {
        return Some(Cow::Borrowed(light));
    }
    let mut kept = light.clone();
    kept.members.retain(|m| !removed.contains(&m.target));
    kept.intensity *= kept.members.len() as f32 / light.members.len() as f32;
    (!kept.members.is_empty()).then_some(Cow::Owned(kept))
}

pub(super) struct Sources<'a> {
    pub header: &'a RegionalHeader,
    pub ground: &'a crate::regional::AshfoxRegionalGround,
    pub catalog: &'a mut Catalog,
    pub origin: DVec3,
    pub root: Entity,
    pub tile: RegionalLamps,
}
impl Sources<'_> {
    fn add(
        &mut self,
        at: usize,
        anchor: Vec3,
        turn: Quat,
        instance: LightInstance,
        removed: Option<&HashSet<usize>>,
    ) {
        let definitions = self.catalog.entry(at).or_insert_with(|| {
            self.header.archetypes[at]
                .lights
                .iter()
                .enumerate()
                .filter_map(|(source, l)| {
                    let lamp = RegionalLamp::outdoor(l)?;
                    Some((
                        source,
                        (DVec3::from(l.position) * self.header.block_meters).as_vec3(),
                        Arc::new(lamp),
                    ))
                })
                .collect()
        });
        self.tile
            .heads
            .extend(definitions.iter().filter_map(|(source, offset, lamp)| {
                let light = &self.header.archetypes[at].lights[*source];
                let lamp = match installed(light, removed)? {
                    Cow::Borrowed(_) => lamp.clone(),
                    Cow::Owned(l) => Arc::new(RegionalLamp::outdoor(&l)?),
                };
                let point = anchor + turn * *offset;
                let exterior = match &instance {
                    LightInstance::Placement(_, id) => Some(id.as_ref()),
                    LightInstance::Cell(..) => None,
                };
                let sheltered = self
                    .ground
                    .field(self.origin + point.as_dvec3(), false, exterior)
                    .is_some_and(|f| !f.rain);
                Some((
                    point,
                    LightOwnerId(instance.clone(), *source),
                    lamp,
                    sheltered,
                ))
            }));
    }
    pub fn placement(
        &mut self,
        p: &RegionalPlacement,
        generation: u64,
        removed: Option<&HashSet<usize>>,
    ) {
        if !self.header.archetypes[p.archetype].lights.is_empty() {
            self.add(
                p.archetype,
                anchor_of(self.header, p, self.origin),
                quarter(p.turn),
                LightInstance::Placement(generation, Arc::from(p.id.as_str())),
                removed,
            );
        }
    }
    pub fn cells(&mut self, batch: &super::clusters::CellBatches) {
        for (&at, rows) in batch {
            if self.header.archetypes[at].lights.is_empty() {
                continue;
            }
            for &[x, y, z, bits] in rows {
                if bits & 128 == 0 {
                    continue;
                }
                let pos = DVec3::new(x as f64 + 0.5, y as f64 * 0.5, z as f64 + 0.5);
                let anchor = (pos * self.header.block_meters - self.origin).as_vec3();
                let fixture = LightInstance::Cell(self.root, [x, y.div_euclid(2), z]);
                self.add(
                    at,
                    anchor,
                    quarter((4 - (bits & 3)) as u8 & 3),
                    fixture,
                    None,
                );
            }
        }
    }
}

pub(super) fn member_cell(id: &str) -> Option<[i32; 3]> {
    let mut fields = id.strip_prefix("light_")?.split('_');
    let mut cell = [0; 3];
    for n in &mut cell {
        *n = fields.next()?.parse().ok()?;
    }
    fields.next().is_none().then_some(cell)
}
