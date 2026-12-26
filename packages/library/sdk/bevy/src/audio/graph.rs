//! Native source graph. Only scalar controls cross the render thread boundary.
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
        self.send.store(room.clamp(0., 1.).to_bits(), Relaxed);
    }
}

/// A Bevy source with the pack's frame boundary, distance filter and room return.
/// The source streams decoded frames without collecting an unbounded loop.
#[derive(Asset, TypePath, Clone)]
pub struct SoundSource {
    audio: AudioSource,
    samples: usize,
    repeat: bool,
    controls: Arc<Controls>,
}

impl SoundSource {
    pub(super) fn new(
        audio: &AudioSource,
        frames: usize,
        repeat: bool,
        controls: Arc<Controls>,
    ) -> Option<Self> {
        // Use the same decoder as AudioSource, but reject a failed load before
        // Bevy's infallible Decodable interface hands it to the device.
        let input = rodio::Decoder::try_from(Cursor::new(audio.clone())).ok()?;
        let channels = usize::from(input.channels().get());
        if channels > 2 || input.sample_rate().get() != 48000 {
            return None;
        }
        Some(Self {
            audio: audio.clone(),
            samples: frames * channels,
            repeat,
            controls,
        })
    }
}

/// Interleaved samples of a pack voice.
pub struct SoundDecoder {
    source: SoundSource,
    input: <AudioSource as Decodable>::Decoder,
    position: usize,
    low: [f32; 2],
    delay: Vec<f32>,
    tap: usize,
}

impl Decodable for SoundSource {
    type Decoder = SoundDecoder;
    fn decoder(&self) -> Self::Decoder {
        let input = self.audio.decoder();
        let channels = usize::from(input.channels().get());
        SoundDecoder {
            source: self.clone(),
            input,
            position: 0,
            low: [0.; 2],
            delay: vec![0.; channels * 1777],
            tap: 0,
        }
    }
}

impl Iterator for SoundDecoder {
    type Item = f32;
    fn next(&mut self) -> Option<f32> {
        if self.position == self.source.samples {
            if !self.source.repeat {
                return None;
            }
            self.input = self.source.audio.decoder();
            self.position = 0;
        }
        let sample = self.input.next()?;
        let channel = self.position % usize::from(self.channels().get());
        self.position += 1;
        let ctrl = &self.source.controls;
        let low = &mut self.low[channel];
        *low += f32::from_bits(ctrl.coefficient.load(Relaxed)) * (sample - *low);
        let wet = self.delay[self.tap];
        self.delay[self.tap] = *low * f32::from_bits(ctrl.send.load(Relaxed)) + 0.42 * wet;
        self.tap = (self.tap + 1) % self.delay.len();
        Some((*low + wet) * f32::from_bits(ctrl.gain.load(Relaxed)))
    }
}

impl Source for SoundDecoder {
    fn current_span_len(&self) -> Option<usize> {
        None
    }
    fn channels(&self) -> ChannelCount {
        self.input.channels()
    }
    fn sample_rate(&self) -> SampleRate {
        self.input.sample_rate()
    }
    fn total_duration(&self) -> Option<Duration> {
        (!self.source.repeat).then(|| {
            Duration::from_secs_f64(
                self.source.samples as f64 / f64::from(self.channels().get()) / 48000.,
            )
        })
    }
}
