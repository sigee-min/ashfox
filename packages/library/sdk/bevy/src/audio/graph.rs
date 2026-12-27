//! Native source graph. Only scalar controls cross the render thread boundary.
use super::room::ReturnBus;
use bevy::{
    audio::{AudioSource, ChannelCount, Decodable, SampleRate, Source},
    prelude::*,
};
use std::{
    io::Cursor,
    sync::{
        Arc,
        atomic::{AtomicU32, Ordering::Relaxed},
    },
    time::Duration,
};

#[derive(Default)]
pub(super) struct Controls {
    gain: AtomicU32,
    coefficient: AtomicU32,
    send: AtomicU32,
}

impl Controls {
    pub fn dry(&self, gain: f32) {
        self.coefficient.store(1_f32.to_bits(), Relaxed);
        self.gain.store(gain.to_bits(), Relaxed);
    }

    pub fn update(&self, gain: f32, distance: f32, occlusion: f32, room: f32) {
        let blocked = occlusion.clamp(0., 1.);
        let clear = 20000. / (1. + distance / 24.);
        let hz = clear + (700. - clear) * blocked;
        self.coefficient.store(
            (1. - (-std::f32::consts::TAU * hz / 48000.).exp()).to_bits(),
            Relaxed,
        );
        self.gain
            .store((gain * (1. - 0.75 * blocked)).to_bits(), Relaxed);
        self.send.store(
            (room.clamp(0., 0.7) * gain / (1. + distance)).to_bits(),
            Relaxed,
        );
    }
}

struct Cycle {
    bytes: Arc<[u8]>,
    frames: usize,
    channels: ChannelCount,
    pcm: Vec<f32>,
}

/// Only the voices own the decoded data. A simultaneous strike on the same
/// recording can start at an independent cursor without another decode.
#[derive(Default)]
pub(super) struct Cycles(Vec<std::sync::Weak<Cycle>>);
impl Cycles {
    fn get(&mut self, audio: &AudioSource, frames: usize) -> Option<Arc<Cycle>> {
        self.0.retain(|c| c.strong_count() != 0);
        if let Some(hit) = self
            .0
            .iter()
            .filter_map(|c| c.upgrade())
            .find(|c| c.frames == frames && Arc::ptr_eq(&c.bytes, &audio.bytes))
        {
            return Some(hit);
        }
        let input = rodio::Decoder::try_from(Cursor::new(audio.clone())).ok()?;
        let channels = input.channels();
        let n = usize::from(channels.get());
        if n > 2 || input.sample_rate().get() != 48000 {
            return None;
        }
        let pcm: Vec<_> = input.take(frames.checked_mul(n)?).collect();
        if pcm.is_empty() || !pcm.len().is_multiple_of(n) {
            return None;
        }
        let cycle = Arc::new(Cycle {
            bytes: audio.bytes.clone(),
            frames,
            channels,
            pcm,
        });
        self.0.push(Arc::downgrade(&cycle));
        Some(cycle)
    }
}

/// A Bevy source with the pack's frame boundary, distance filter and room return.
/// Decode one finite cycle on the control thread, including for looping playback.
#[derive(Asset, TypePath, Clone)]
pub struct SoundSource {
    cycle: Arc<Cycle>,
    bus: Arc<ReturnBus>,
    repeat: bool,
    controls: Arc<Controls>,
}

impl SoundSource {
    pub(super) fn new(
        audio: &AudioSource,
        frames: usize,
        repeat: bool,
        controls: Arc<Controls>,
        bus: Arc<ReturnBus>,
        cycles: &mut Cycles,
    ) -> Option<Self> {
        Some(Self {
            cycle: cycles.get(audio, frames)?,
            bus,
            repeat,
            controls,
        })
    }
}

/// Interleaved samples of a pack voice.
pub struct SoundDecoder {
    source: SoundSource,
    position: usize,
    low: [f32; 2],
    gain: f32,
    filter: f32,
    send: f32,
}

impl Decodable for SoundSource {
    type Decoder = SoundDecoder;
    fn decoder(&self) -> Self::Decoder {
        SoundDecoder {
            source: self.clone(),
            position: 0,
            low: [0.; 2],
            gain: f32::from_bits(self.controls.gain.load(Relaxed)),
            filter: f32::from_bits(self.controls.coefficient.load(Relaxed)),
            send: f32::from_bits(self.controls.send.load(Relaxed)),
        }
    }
}

impl Iterator for SoundDecoder {
    type Item = f32;
    fn next(&mut self) -> Option<f32> {
        if self.position == self.source.cycle.pcm.len() {
            if !self.source.repeat {
                return None;
            }
            self.position = 0;
        }
        let sample = self.source.cycle.pcm[self.position];
        let channel = self.position % usize::from(self.channels().get());
        self.position += 1;
        let ctrl = &self.source.controls;
        if channel == 0 {
            let chase =
                |x: &mut f32, a: &AtomicU32| *x += (f32::from_bits(a.load(Relaxed)) - *x) / 1440.;
            chase(&mut self.gain, &ctrl.gain);
            chase(&mut self.filter, &ctrl.coefficient);
            chase(&mut self.send, &ctrl.send);
        }
        if self.send > 0.000001 {
            self.source
                .bus
                .send(sample * self.send / f32::from(self.channels().get()));
        }
        let low = &mut self.low[channel];
        *low += self.filter * (sample - *low);
        Some(*low * self.gain)
    }
}

impl Source for SoundDecoder {
    fn current_span_len(&self) -> Option<usize> {
        None
    }
    fn channels(&self) -> ChannelCount {
        self.source.cycle.channels
    }
    fn sample_rate(&self) -> SampleRate {
        SampleRate::new(48000).unwrap()
    }
    fn total_duration(&self) -> Option<Duration> {
        (!self.source.repeat).then(|| {
            Duration::from_secs_f64(
                self.source.cycle.pcm.len() as f64 / f64::from(self.channels().get()) / 48000.,
            )
        })
    }
}
