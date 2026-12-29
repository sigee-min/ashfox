//! One packed list per lit tile. Head photometry belongs to the shared archetype.
use super::spawn::{anchor_of, quarter};
use ashfox_bevy_foundation::regional::{RegionalHeader, RegionalPlacement};
use ashfox_bevy_look::impact_lights::{LightInstance, LightOwnerId, RegionalLamp, RegionalLamps};
use bevy::math::DVec3;
use bevy::prelude::*;
use std::{collections::HashMap, sync::Arc};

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
        present: impl Fn(usize) -> bool,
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
        self.tile.heads.extend(
            definitions
                .iter()
                .filter(|(source, _, _)| present(*source))
                .map(|(source, offset, lamp)| {
                    let point = anchor + turn * *offset;
                    let sheltered = self.ground.sheltered(self.origin + point.as_dvec3());
                    (
                        point,
                        LightOwnerId(instance.clone(), *source),
                        lamp.clone(),
                        sheltered,
                    )
                }),
        );
    }
    pub fn placements(
        &mut self,
        placements: &[RegionalPlacement],
        lost: &std::collections::BTreeSet<String>,
        generation: u64,
        live: Option<&crate::regional::voxels::Resident>,
    ) {
        let snapshot = live.map(|v| v.snapshot());
        for p in placements {
            if !lost.contains(&p.id) && !self.header.archetypes[p.archetype].lights.is_empty() {
                let placement = live.and_then(|v| {
                    v.borrow_linked()
                        .owners
                        .iter()
                        .find(|(_, (_, name, _))| name == &p.id)
                        .map(|(&id, _)| id)
                });
                let design = &self.header.archetypes[p.archetype];
                self.add(
                    p.archetype,
                    anchor_of(self.header, p, self.origin),
                    quarter(p.turn),
                    LightInstance::Placement(generation, Arc::from(p.id.as_str())),
                    |source| {
                        placement.zip(snapshot.as_ref()).is_none_or(|(id, world)| {
                            design.lights[source].members.iter().any(|m| {
                                member_cell(&m.id).is_none_or(|at| {
                                    let cell = ashfox_voxel_core::Cell(id, at);
                                    world
                                        .base(cell)
                                        .map_or(true, |base| world.cell(cell) == Ok(base))
                                })
                            })
                        })
                    },
                );
            }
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
                    |_| true,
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
