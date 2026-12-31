# Procedural sound effects

Use one `sfx` block inside a [sound](sounds.md). This fragment shows how to time a strike. Contact and the material response start together, 100 ms after the motion begins.

```text
sfx {
  material = wood; action = mallet;
  whoosh { duration = 120ms; }
  transient { at = 100ms; duration = 40ms; }
  body { at = 100ms; duration = 300ms; }
}
```

| Field | Role |
| --- | --- |
| `whoosh` | Sets the motion leading into or continuing through contact. |
| `transient` | Marks the initial contact. |
| `body` | Gives the material response. Requires `material`. |
| `material`, `bank`, `action` | Select the material and modal profile, then choose how to excite it. |
| `sweetener` | Names an optional accent voice inside a layer. |
| `intensity`, `size`, `hardness`, `damping`, `variation` | Set controls for the block as a whole. |

Choose any nonempty subset of `whoosh`, `transient` and `body`, each once. Each layer starts at `at` (default `0s`) and needs a `duration` of at least 20 ms within the sound. Add `sweetener = tick;` inside a layer to play a declared voice, or use `sweetener = kit.tick;` for an imported voice. It shares the start, duration, gain multiplier and output path. Both steps count toward the same voice, tail and cost limits. The block supplies the sequences. Use explicit voices and sequences for primitive recipes.

## Material and action

The modal bank defaults to the material name in the usual local or workspace scope. Use `material = metal; bank = kit.steel;` to select a differently named profile from an imported module. The standard bank supplies `wood`, `stone`, `glass` and `bone` directly. Bind `metal` to e.g. `steel`. Supply your own modal profiles for `flesh`, `shell`, `jelly` and `energy_membrane`. Missing profiles fail compilation. Choose the excitation separately with `action = mallet;` (default), `scrape` or `bounce`.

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

Save the example as `gust.ashfox` and register it as a sound entry in your workspace. Run `ashfox check .ashfoxworkspace` and `ashfox build .ashfoxworkspace`. Beside the entry, run `ashfox render gust.ashfox --view inspect --output gust.png`.
