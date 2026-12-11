import assert from 'node:assert/strict';
import { buildUseSnippets } from '../src/studio/snippets.js';

const godot = (meta) =>
  buildUseSnippets(
    {
      id: 'sound',
      domain: 'sound',
      sourceHref: '/sound.ashfox',
      outputHref: '/media/catalog/sound.wav',
      meta,
    },
    'en',
    {},
    'https://example.test/agent.md',
  ).find((snippet) => snippet.id === 'godot').code;

// API/string contract tests, not a GDScript interpreter or a Godot playback test.
// AudioStream.get_length() is seconds; AudioStreamWAV.mix_rate is frames/second.
// Resource.duplicate() returns Resource, so cast before accessing WAV properties.
// https://docs.godotengine.org/en/stable/classes/class_audiostreamwav.html
// https://docs.godotengine.org/en/stable/classes/class_resourceimporterwav.html
for (const channels of [1, 2]) {
  for (const sampleRate of [44100, 48000]) {
    const frames = sampleRate + 137;
    const pcm = new Int16Array(frames * channels);
    const length = pcm.length / channels / sampleRate;
    const durationSec = Number(length.toFixed(2));
    assert.notEqual(Math.round(durationSec * sampleRate), frames);
    assert.equal(Math.round(length * sampleRate), frames);

    const meta = { channels, sampleRate, durationSec };
    const code = godot({ ...meta, loop: true });
    assert.equal(
      code,
      `@onready var sfx := AudioStreamPlayer.new()
func _ready() -> void:
\tadd_child(sfx)
\tvar stream := preload("res://assets/sound.wav").duplicate() as AudioStreamWAV
\tstream.loop_mode = AudioStreamWAV.LOOP_FORWARD
\tstream.loop_begin = 0
\tstream.loop_end = roundi(stream.get_length() * stream.mix_rate)
\tsfx.stream = stream
\tsfx.play()`,
    );
    // Display metadata must not change runtime sample bounds, even after import resampling.
    assert.equal(code, godot({ loop: true, durationSec: 99, channels: 2, sampleRate: 8000 }));
    for (const loop of [false, undefined]) {
      assert.equal(
        godot({ ...meta, loop }),
        `@onready var sfx := AudioStreamPlayer.new()
func _ready() -> void:
\tadd_child(sfx)
\tsfx.stream = preload("res://assets/sound.wav")
\tsfx.play()`,
      );
    }
  }
}
