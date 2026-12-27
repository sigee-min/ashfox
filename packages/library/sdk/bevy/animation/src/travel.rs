use bevy::math::DVec3;
use serde::Deserialize;
use std::collections::BTreeMap;

/// Displacement in the previous local frame. The host resolves collision once.
#[derive(Clone, Copy, Debug, Deserialize)]
pub struct LocalTravel {
    /// Local metres, Y up.
    pub translation: DVec3,
    /// Signed unwrapped yaw around +Y.
    pub radians: f64,
}

impl LocalTravel {
    pub(super) fn compose(self, b: Self) -> Self {
        let (s, c) = self.radians.sin_cos();
        let d = b.translation;
        Self {
            translation: self.translation + DVec3::new(c * d.x + s * d.z, d.y, c * d.z - s * d.x),
            radians: self.radians + b.radians,
        }
    }
    fn finite(self) -> bool {
        self.translation.is_finite() && self.radians.is_finite()
    }
}
#[derive(Debug, Deserialize)]
struct Key {
    phase: f64,
    #[serde(flatten)]
    value: LocalTravel,
}
#[derive(Debug, Deserialize)]
struct Contact {
    start: f64,
    end: f64,
}

/// Neutral animation extras. Decode once and share the validated curve across instances.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", try_from = "RawTravel")]
pub struct TravelCurve(RawTravel);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawTravel {
    duration_seconds: f64,
    axis: DVec3,
    speed: f64,
    cycle: LocalTravel,
    keys: Vec<Key>,
    contacts: BTreeMap<String, Vec<Contact>>,
    residual_meters: Option<f64>,
}

impl TryFrom<RawTravel> for TravelCurve {
    type Error = &'static str;
    fn try_from(raw: RawTravel) -> Result<Self, Self::Error> {
        let keys = &raw.keys;
        if !raw.duration_seconds.is_finite()
            || raw.duration_seconds <= 0.
            || !raw.speed.is_finite()
            || raw.speed < 0.
            || !raw.axis.is_finite()
            || (raw.axis.length() - if raw.speed > 0. { 1. } else { 0. }).abs() > 1e-6
            || raw
                .residual_meters
                .is_some_and(|r| !r.is_finite() || r < 0.)
            || !raw.cycle.finite()
        {
            return Err("invalid locomotion frame");
        }
        if keys.len() < 2
            || keys[0].phase != 0.
            || keys[0].value.translation != DVec3::ZERO
            || keys[0].value.radians != 0.
            || keys
                .iter()
                .any(|k| !k.phase.is_finite() || !k.value.finite())
            || keys.windows(2).any(|w| w[0].phase >= w[1].phase)
        {
            return Err("invalid travel keys");
        }
        let last = &keys[keys.len() - 1];
        if last.phase != 1.
            || last.value.translation != raw.cycle.translation
            || last.value.radians != raw.cycle.radians
            || raw
                .contacts
                .values()
                .flatten()
                .any(|w| !(0. <= w.start && w.start < w.end && w.end <= 1.))
        {
            return Err("invalid travel cycle or contact interval");
        }
        Ok(Self(raw))
    }
}

impl TravelCurve {
    /// Calibrated mean metres per second.
    pub fn speed(&self) -> f64 {
        self.0.speed
    }
    /// Local travel axis.
    pub fn axis(&self) -> DVec3 {
        self.0.axis
    }
    /// Authored seconds per cycle.
    pub fn duration_seconds(&self) -> f64 {
        self.0.duration_seconds
    }
    /// Largest per-step support fit error, after commanded slip.
    pub fn residual_meters(&self) -> Option<f64> {
        self.0.residual_meters
    }
    /// Planted phase intervals for one support.
    pub fn contacts(&self, id: &str) -> impl Iterator<Item = (f64, f64)> + '_ {
        self.0
            .contacts
            .get(id)
            .into_iter()
            .flatten()
            .map(|w| (w.start, w.end))
    }
    fn sample(&self, phase: f64) -> LocalTravel {
        let keys = &self.0.keys;
        let i = keys.partition_point(|k| k.phase < phase).max(1);
        let (a, b) = (&keys[i - 1], &keys[i]);
        let t = (phase - a.phase) / (b.phase - a.phase);
        LocalTravel {
            translation: a.value.translation.lerp(b.value.translation, t),
            radians: a.value.radians + (b.value.radians - a.value.radians) * t,
        }
    }
    /// Local delta between phases, with the count of crossed cycle boundaries.
    /// Rebase discontinuities by starting the next interval at the new phase.
    pub fn delta(&self, from: f64, mut wraps: u64, to: f64) -> Option<LocalTravel> {
        if !(0.0..=1.0).contains(&from) || !(0.0..=1.0).contains(&to) || (wraps == 0 && from > to) {
            return None;
        }
        let a = self.sample(from);
        let mut b = self.sample(to);
        let mut power = self.0.cycle;
        while wraps != 0 {
            if wraps % 2 == 1 {
                b = power.compose(b);
            }
            wraps >>= 1;
            power = power.compose(power);
        }
        b.translation -= a.translation;
        let delta = LocalTravel {
            translation: DVec3::ZERO,
            radians: -a.radians,
        }
        .compose(b);
        delta.finite().then_some(delta)
    }
}
