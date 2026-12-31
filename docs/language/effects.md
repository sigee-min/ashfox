# Procedural sound effects

Use one `sfx` block inside a [sound](sounds.md). In a workspace with the `std` library, save this as `hit.ashfox`. The air moves, pink noise marks contact and the wood resonates.

```ashfox
ashfox 1
sound hit {
  preview inspect { sheet = inspect; }
  profile = foley; duration = 780ms; seed = 4;
  space { preset = timber_room; mix = 24%; }
  modal plank {
    ratios = [3.5, 6.1, 8.8, 10.2, 12, 14, 16, 19];
    q = 38; high_damping = 0; inharmonicity = 0.02;
    strike_noise = 0.38; scrape_noise = 0.48; compression = 0; mode_spacing = 3;
  }
  voice tick : particles {
    texture = wood; pitch = 690hz; density = 1350; burst = 6;
    impulse_ms = 3.2ms; spread = 1.15; lowpass = 1900hz;
    gain = smooth(0: 0 -> 0.02: 2 -> 0.18: 1.26 -> 0.38: 0.56 -> 0.7: 0.18 -> 1: 0);
  }
  voice scuff : noise {
    color = pink; highpass = 55hz; lowpass = 1350hz;
    gain = smooth(0: 0 -> 0.01: 2 -> 0.04: 0.16 -> 0.08: 0.024 -> 0.11: 0.03 -> 0.24: 0.16 -> 0.55: 0 -> 1: 0);
  }
  sfx {
    material = wood; bank = plank; action = mallet;
    intensity = 0.7; size = 0.5; hardness = 0.88; damping = 0.48; variation = 1;
    whoosh { duration = 128ms; }
    transient { at = 108ms; duration = 165ms; sweetener = tick; }
    body { at = 112ms; duration = 560ms; sweetener = scuff; }
  }
  master { target = -18lufs; peak = -1.5db; limit = true; }
}
```

Choose any nonempty subset of `whoosh`, `transient` and `body`, each once. Each layer starts at `at` (default `0s`) and needs a `duration` of at least 20 ms within the sound. Add `sweetener = tick;` inside a layer to play a declared voice, or use `sweetener = kit.tick;` for an imported voice. It shares the start, duration, gain multiplier and output path. Both steps count toward the same voice, tail and cost limits. The block supplies the sequences. Use explicit voices and sequences for primitive recipes.

## Material and action

A body requires a physical role. Its modal bank defaults to the role name in the usual local or workspace scope. Use `material = metal; bank = kit.steel;` to select a differently named profile from an imported module. The standard bank supplies `wood`, `stone`, `glass` and `bone` directly. Bind `metal` to e.g. `steel`. Supply your own modal profiles for `flesh`, `shell`, `jelly` and `energy_membrane`. Missing profiles fail compilation. Choose the excitation separately with `action = mallet;` (default), `scrape` or `bounce`.

## Controls

All five controls accept finite values from 0 to 1 and default to 0.5. See the [generated control ranges](README.md#sfx). Intensity increases step gain from 0.1 to 1 before mastering. A loudness target can compensate for gain changes. Size increases physical size from 0.5 to 2 and air thickness from 0.1 to 0.4. Hardness goes from soft to hard, brightening contact and air. Damping goes from ringing to muted. Variation widens pitch scatter from zero to ±100 cents on motion and body. The noise contact and accents stay unpitched by this control. Correlated timing, level and filter changes are outside this pitch-only control (#5112).

Layer and step names keep each random stream stable when other layers change. The inspect sheet shows the seed, controls and active layers.

## One passing gust

```ashfox
ashfox 1
sound gust {
  preview inspect { sheet = inspect; }
  profile = whoosh; duration = 600ms; seed = 42;
  voice wake : noise {
    color = pink; lowpass = 1280hz;
    gain = smooth(0: 0 -> 0.28: 0.08 -> 0.51: 0.34 -> 0.74: 0.16 -> 1: 0);
  }
  sfx {
    size = 0.2; hardness = 0.76; variation = 0.9;
    whoosh { duration = 540ms; sweetener = wake; }
  }
  master { target = -18lufs; peak = -1.5db; limit = true; }
}
```

Run `ashfox check .ashfoxworkspace` and `ashfox build .ashfoxworkspace` with the examples registered as sound entries. Run `ashfox render hit.ashfox --view inspect --output hit.png` beside the entry.
