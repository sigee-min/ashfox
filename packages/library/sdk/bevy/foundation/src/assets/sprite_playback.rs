use super::{Clip, HitboxKind, LoopPolicy, Marker, Point, Result, SAFE, SpriteAtlas, invalid};
use bevy::math::DVec2;
#[cfg(feature = "client")]
use bevy::{
    prelude::{Mut, Sprite, Visibility},
    sprite::Anchor,
};

/// Host-driven cursor. Store alongside a native Sprite and the handle to its atlas.
#[derive(Default, bevy::prelude::Component)]
pub struct SpritePlayer {
    clip: String,
    tick: f64,
    correction: f64,
}

/// Frame and ordered events sampled at the same instant.
pub struct SpriteSample<'a> {
    /// Global frame ID.
    pub frame: &'a str,
    /// Local time in authored ticks.
    pub tick: f64,
    /// A one-shot has reached its final hold.
    pub stopped: bool,
    /// Single-pass traversal, including repeated cycles without allocating a queue.
    pub events: SpriteEvents<'a>,
    atlas: &'a SpriteAtlas,
}

/// Lazy marker traversal in authored order.
pub struct SpriteEvents<'a> {
    markers: &'a [Marker],
    index: usize,
    loops: u64,
    end: usize,
}
impl<'a> Iterator for SpriteEvents<'a> {
    type Item = &'a Marker;
    fn next(&mut self) -> Option<Self::Item> {
        if self.index == self.markers.len() && self.loops != 0 {
            self.loops -= 1;
            self.index = 0;
        }
        if self.loops == 0 && self.index >= self.end {
            return None;
        }
        let event = self.markers.get(self.index)?;
        self.index += 1;
        Some(event)
    }
}

impl<'a> SpriteSample<'a> {
    /// Socket in Y-up world units relative to the pivot.
    pub fn socket(&self, name: &str) -> Option<DVec2> {
        self.atlas.source_to_world(
            self.frame,
            self.atlas.sprites[self.frame].sockets.get(name)?,
        )
    }
    /// Active boxes as role, minimum and maximum corners in pivot-relative world units.
    pub fn hitboxes(&self) -> impl Iterator<Item = (&'a HitboxKind, DVec2, DVec2)> + '_ {
        let point = |x: u32, y: u32| {
            self.atlas
                .source_to_world(
                    self.frame,
                    &Point {
                        x: x.into(),
                        y: y.into(),
                    },
                )
                .unwrap()
        };
        self.atlas.sprites[self.frame]
            .hitboxes
            .iter()
            .map(move |b| {
                let r = &b.rect;
                (&b.kind, point(r.x, r.y + r.h), point(r.x + r.w, r.y))
            })
    }
    /// Apply to a dedicated Sprite entity. Owns visibility, preserves tint and transform.
    #[cfg(feature = "client")]
    pub fn apply(
        &self,
        mut sprite: Mut<Sprite>,
        mut anchor: Mut<Anchor>,
        mut visibility: Mut<Visibility>,
    ) {
        use bevy::prelude::DetectChangesMut;
        let Some((next, pivot)) = self.atlas.frame(self.frame) else {
            visibility.set_if_neq(Visibility::Hidden);
            return;
        };
        visibility.set_if_neq(Visibility::Inherited);
        anchor.set_if_neq(pivot);
        if sprite.rect != next.rect
            || sprite.custom_size != next.custom_size
            || sprite.image != next.image
        {
            sprite.rect = next.rect;
            sprite.custom_size = next.custom_size;
            sprite.image = next.image;
        }
    }
}

fn timeline<'a>(atlas: &'a SpriteAtlas, id: &str) -> Result<&'a Clip> {
    atlas
        .clips
        .get(id)
        .filter(|clip| !clip.ends.is_empty() && clip.ends.len() == clip.frames.len())
        .ok_or_else(|| invalid("unknown or unvalidated sprite clip"))
}

impl SpritePlayer {
    pub(super) fn with_capacity(n: usize) -> Self {
        Self {
            clip: String::with_capacity(n),
            ..Default::default()
        }
    }
    fn select(&mut self, id: &str) {
        self.clip.clear();
        self.clip.push_str(id);
    }
    pub(super) fn clip_id(&self) -> &str {
        &self.clip
    }
    pub(super) fn remaining(&self, atlas: &SpriteAtlas) -> Result<f64> {
        let c = timeline(atlas, &self.clip)?;
        Ok((c.duration() - self.tick) / c.ticks_per_second as f64)
    }
    // Sampling the full duration lands on the last hold or wraps to the loop start.
    pub(super) fn sample_at<'a>(
        &mut self,
        atlas: &'a SpriteAtlas,
        id: &str,
        fraction: f64,
    ) -> Result<SpriteSample<'a>> {
        let clip = timeline(atlas, id)?;
        self.select(id);
        self.correction = 0.;
        Ok(self.sample(atlas, clip, fraction * clip.duration(), None))
    }
    /// Start or replace a clip and emit its initial markers once.
    pub fn play<'a>(&mut self, atlas: &'a SpriteAtlas, id: &str) -> Result<SpriteSample<'a>> {
        let clip = timeline(atlas, id)?;
        self.select(id);
        self.correction = 0.;
        Ok(self.sample(atlas, clip, 0., Some(-1.)))
    }
    /// Cancel playback. Despawn or hide the entity to remove its last pose.
    pub fn stop(&mut self) {
        *self = Self::default();
    }
    /// Seek silently, including backwards.
    pub fn seek<'a>(&mut self, atlas: &'a SpriteAtlas, tick: f64) -> Result<SpriteSample<'a>> {
        if !(0.0..=SAFE as f64).contains(&tick) {
            return Err(invalid("invalid sprite tick"));
        }
        let clip = timeline(atlas, &self.clip)?;
        self.correction = 0.;
        Ok(self.sample(atlas, clip, tick, None))
    }
    /// Supply host elapsed seconds and a nonnegative multiplier. Zero speed pauses.
    pub fn advance<'a>(
        &mut self,
        atlas: &'a SpriteAtlas,
        seconds: f64,
        speed: f64,
    ) -> Result<SpriteSample<'a>> {
        if !seconds.is_finite() || !speed.is_finite() || seconds < 0. || speed < 0. {
            return Err(invalid("invalid sprite time or speed"));
        }
        let previous = self.tick;
        let clip = timeline(atlas, &self.clip)?;
        let delta = seconds * speed * clip.ticks_per_second as f64;
        if delta == 0. || previous == clip.duration() {
            return Ok(self.sample(atlas, clip, previous, Some(previous)));
        }
        let increment = delta - self.correction;
        let target = previous + increment;
        if target > SAFE as f64 {
            return Err(invalid("sprite tick overflow"));
        }
        let result = self.sample(atlas, clip, target, Some(previous));
        self.correction = self.tick.min(target - previous - increment);
        Ok(result)
    }
    fn sample<'a>(
        &mut self,
        atlas: &'a SpriteAtlas,
        clip: &'a Clip,
        target: f64,
        previous: Option<f64>,
    ) -> SpriteSample<'a> {
        let duration = clip.duration();
        let (loops, tick) = match clip.policy {
            LoopPolicy::Loop => ((target / duration) as u64, target % duration),
            LoopPolicy::Once => (0, target.min(duration)),
        };
        self.tick = tick;
        let i = clip
            .ends
            .partition_point(|&end| end as f64 <= tick)
            .min(clip.frames.len() - 1);
        let after = |t| clip.events.partition_point(|m| m.offset as f64 <= t);
        let end = after(tick);
        let events = SpriteEvents {
            markers: &clip.events,
            index: previous.map_or(end, after),
            loops: if previous.is_some() && !clip.events.is_empty() {
                loops
            } else {
                0
            },
            end,
        };
        SpriteSample {
            atlas,
            frame: &clip.frames[i].frame,
            tick,
            stopped: tick == duration,
            events,
        }
    }
}
