# Your first asset

Start with one item, inspect a model, then make a small change. No workspace
configuration is required. [Install Ashfox and extract the starter](install.md)
before running these commands from your asset folder.

## 1. Produce an item PNG

```sh
npx --no-install ashfox check assets/sprites/wayfinder_dial.ashfox
npx --no-install ashfox build assets/sprites/wayfinder_dial.ashfox --json
```

Open the built PNG in `assets/sprites/dist/wayfinder_dial/exports/`. It is a transparent 64×64 item, ready to
use as an image asset. This step needs no browser or audio encoder.

## 2. Look from the angle you want

With Chrome/Chromium installed, use the named `preview` blocks in `assets/models/tideline_heron.ashfox` and render them with `--view`:

```sh
npx --no-install ashfox render assets/models/tideline_heron.ashfox --view portrait --output portrait.png
npx --no-install ashfox render assets/models/tideline_heron.ashfox --view movement --output fishing.gif
```

You have a PNG of the chosen view and an animated GIF. These commands do not
create build directories or read a parent workspace. Omit `--output` to receive
bytes through a pipe or process API. See [observe an asset](observe.md).

## 3. Make one change

Ask an agent with file and command access:

```text
Make the dial rim lighter while keeping its silhouette and dimensions.
Read assets/sprites/wayfinder_dial.ashfox and inspect its palette. Edit source only.
Inspect and capture the result at native size and enlarged scale.
Export a new dial-light.png and tell me what changed.
```

You can also edit the source in a text editor. Export/capture again with a new
filename; existing files are never overwritten by `--output`. Compare the
results and keep the source version you prefer. Passing compilation does not
replace looking at the image or listening to a sound.

## 4. Choose your next task

- [Create a model](models.md), [draw an item](sprites.md), or [make a sound](sounds.md).
- [Render, check, and pass source from stdin/JSON](observe.md).
- [Run the assets in a web game](web-game.md).
- [Build a Minecraft resource pack](minecraft-packs.md).
- [Manage several assets](workspace.md) when shared output rules become useful.
