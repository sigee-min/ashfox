//! The device mixer pulls its sources interleaved. Every spatial decoder adds
//! one mono send, consumed once per stereo frame by a single world source.
use crate::foundation::regional::acoustics::RoomState;
use bevy::{
    audio::{ChannelCount, Decodable, SampleRate, Source},
    prelude::*,
};
use std::{
    sync::{
        Arc,
        atomic::{AtomicI32, AtomicU32, Ordering::Relaxed},
    },
    time::Duration,
};

const LENGTHS: [usize; 4] = [1289, 1663, 2017, 2381];
const SCALE: f32 = 1048576.;
#[derive(Default)]
pub(super) struct ReturnBus {
    sum: AtomicI32,
    cut: AtomicU32,
    feedback: [AtomicU32; 4],
    cutoff: AtomicU32,
    early: AtomicU32,
    width: AtomicU32,
    reflections: AtomicU32,
    diffuse: AtomicU32,
}
impl ReturnBus {
    pub fn reset(&self) {
        self.sum.store(0, Relaxed);
        self.cut.fetch_add(1, Relaxed);
    }
    pub fn send(&self, sample: f32) {
        self.sum
            .fetch_add((sample.clamp(-4., 4.) * SCALE) as i32, Relaxed);
    }
    pub fn set(&self, state: &RoomState) {
        let rt = state.rt60.clamp(0.06, 2.) as f32;
        for (gain, n) in self.feedback.iter().zip(LENGTHS) {
            gain.store(
                10f32.powf(-3. * n as f32 / (48000. * rt)).to_bits(),
                Relaxed,
            );
        }
        let hz = state.damping.clamp(800., 16000.) as f32;
        self.cutoff.store(
            (1. - (-std::f32::consts::TAU * hz / 48000.).exp()).to_bits(),
            Relaxed,
        );
        let delay = state.reflections.iter().copied().fold(0.14, f64::min);
        self.early.store((delay * 48000.).round() as u32, Relaxed);
        let [early, late, width] = state.response;
        self.reflections
            .store((early as f32 * 0.72).to_bits(), Relaxed);
        self.diffuse.store((late as f32 * 0.86).to_bits(), Relaxed);
        self.width.store(
            ((state.size[0] + state.size[2]) as f32 * width as f32 / 32.)
                .clamp(0.2, 1.)
                .to_bits(),
            Relaxed,
        );
    }
}
#[derive(Asset, TypePath, Clone)]
pub(super) struct RoomReturn(pub Arc<ReturnBus>);
pub(super) struct ReturnDecoder {
    bus: Arc<ReturnBus>,
    lines: [Vec<f32>; 4],
    early: Vec<f32>,
    offset: usize,
    low: [f32; 4],
    right: Option<f32>,
    silent: usize,
    delay: f32,
    cut: u32,
}
impl Decodable for RoomReturn {
    type Decoder = ReturnDecoder;
    fn decoder(&self) -> ReturnDecoder {
        ReturnDecoder {
            bus: self.0.clone(),
            lines: LENGTHS.map(|n| vec![0.; n]),
            early: vec![0.; 8192],
            offset: 0,
            low: [0.; 4],
            right: None,
            silent: 0,
            delay: self.0.early.load(Relaxed) as f32,
            cut: self.0.cut.load(Relaxed),
        }
    }
}
impl Iterator for ReturnDecoder {
    type Item = f32;
    fn next(&mut self) -> Option<f32> {
        if let Some(r) = self.right.take() {
            return Some(r);
        }
        let cut = self.bus.cut.load(Relaxed);
        if cut != self.cut {
            self.cut = cut;
            for line in &mut self.lines {
                line.fill(0.);
            }
            self.early.fill(0.);
            self.low.fill(0.);
            self.delay = self.bus.early.load(Relaxed) as f32;
        }
        let input = self.bus.sum.swap(0, Relaxed) as f32 / SCALE;
        if input != 0. {
            self.silent = 0;
        }
        if self.silent >= 144000 {
            self.right = Some(0.);
            return Some(0.);
        }
        self.silent += 1;
        let i = self.offset;
        self.offset = i.wrapping_add(1);
        self.early[i & 8191] = input;
        self.delay += (self.bus.early.load(Relaxed) as f32 - self.delay) * 0.0002;
        let j = i.wrapping_sub(self.delay as usize);
        let x = self.early[j & 8191];
        let early = x + (self.early[j.wrapping_sub(1) & 8191] - x) * self.delay.fract();
        let read = |a: &AtomicU32| f32::from_bits(a.load(Relaxed));
        let alpha = read(&self.bus.cutoff);
        let y: [f32; 4] = std::array::from_fn(|k| self.lines[k][i % LENGTHS[k]]);
        let sum = y.iter().sum::<f32>() * 0.5;
        for (k, length) in LENGTHS.into_iter().enumerate() {
            let v = (sum - y[k]) * read(&self.bus.feedback[k]);
            self.low[k] += alpha * (v - self.low[k]);
            let next = early * [0.5, -0.5, 0.5, 0.5][k] + self.low[k];
            self.lines[k][i % length] = if next.abs() < 1e-12 { 0. } else { next };
        }
        let mid = early * read(&self.bus.reflections) + sum * read(&self.bus.diffuse);
        let side =
            (y[0] - y[1] + y[2] - y[3]) * 0.54 * read(&self.bus.diffuse) * read(&self.bus.width);
        self.right = Some(mid - side);
        Some(mid + side)
    }
}
impl Source for ReturnDecoder {
    fn current_span_len(&self) -> Option<usize> {
        None
    }
    fn channels(&self) -> ChannelCount {
        ChannelCount::new(2).unwrap()
    }
    fn sample_rate(&self) -> SampleRate {
        SampleRate::new(48000).unwrap()
    }
    fn total_duration(&self) -> Option<Duration> {
        None
    }
}
