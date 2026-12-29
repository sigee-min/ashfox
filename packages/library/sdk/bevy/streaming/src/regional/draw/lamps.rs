//! One packed list per lit tile. Head photometry belongs to the shared archetype.
use super::spawn::{anchor_of, quarter};
use ashfox_bevy_foundation::regional::{RegionalHeader, RegionalPlacement};
use ashfox_bevy_look::impact_lights::{Fitting, RegionalLamp, RegionalLamps};
use bevy::math::DVec3;
use bevy::prelude::*;
use std::{collections::HashMap, sync::Arc};

pub(super) type Catalog = HashMap<usize, Vec<(Vec3, Arc<RegionalLamp>)>>;

pub(super) fn fitting(
    header: &RegionalHeader,
    root: Entity,
    index: usize,
    p: &RegionalPlacement,
) -> Option<Fitting> {
    header.archetypes[p.archetype]
        .lights
        .iter()
        .any(|l| l.source_kind == "poi" && l.room.is_none())
        .then_some(Fitting::Placement(root, index))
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
    fn add(&mut self, at: usize, anchor: Vec3, turn: Quat, fixture: Option<Fitting>) {
        let definitions = self.catalog.entry(at).or_insert_with(|| {
            self.header.archetypes[at]
                .lights
                .iter()
                .filter_map(|l| {
                    let lamp = RegionalLamp::outdoor(l)?;
                    Some((
                        (DVec3::from(l.position) * self.header.block_meters).as_vec3(),
                        Arc::new(lamp),
                    ))
                })
                .collect()
        });
        self.tile
            .heads
            .extend(definitions.iter().map(|(offset, lamp)| {
                let point = anchor + turn * *offset;
                let sheltered = self.ground.sheltered(self.origin + point.as_dvec3());
                (point, fixture, lamp.clone(), sheltered)
            }));
    }
    pub fn placements(&mut self, placements: &[RegionalPlacement]) {
        for (index, p) in placements.iter().enumerate() {
            if !self.header.archetypes[p.archetype].lights.is_empty() {
                self.add(
                    p.archetype,
                    anchor_of(self.header, p, self.origin),
                    quarter(p.turn),
                    fitting(self.header, self.root, index, p),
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
                let fixture = Fitting::Cell(self.root, [x, y.div_euclid(2), z]);
                self.add(
                    at,
                    anchor,
                    quarter((4 - (bits & 3)) as u8 & 3),
                    Some(fixture),
                );
            }
        }
    }
}
