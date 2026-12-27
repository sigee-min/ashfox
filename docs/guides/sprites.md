# Create item sprites and tiles

Start with a small canvas and a dark outline. Check the silhouette at native size before adding highlights. The compiler writes only the exact ramp colors you choose.

## Build a complete sprite

Save the following as `gem.ashfox` outside an existing workspace.

```ashfox
ashfox 1
sprite gem {
  import "std/sprite/item/currency" as coins;
  import "std/sprite/finish" as finishes;
  profile = item;
  canvas = (48px, 48px);
  preview inspect { sheet = inspect; }
  export resource amethyst : material { ramp = [#251b38, #52337a, #9351bd, #dd8ae4, #fff2dd]; }
  part stone {
    mask = coins.gem_lozenge;
    at = (0px, 0px);
    material = amethyst;
    tone = 2;
    finish = finishes.metal;
  }
}
```

```sh
npx --no-install ashfox check gem.ashfox
npx --no-install ashfox render gem.ashfox --view inspect --output gem-sheet.png
npx --no-install ashfox build gem.ashfox --json
```

Open `gem.png` in the export directory reported by the build. Try changing the third color to change the body, then the fifth to change the brightest facets. Keep the stops in increasing brightness order.

## Shape the light

A plane uses one base tone. Its default outline takes the darkest stop. Keep a bright edge on the upper left so the silhouette remains readable on a dark background. For cloth, draw two or three bands. For a blade, place a lit face, a shadow face and a narrow fuller within one mask. The [syntax reference](../language/sprites.md) shows how a mask combines shapes and how to inset a plane.

Study `seed_pouch.ashfox`, `wayfinder_dial.ashfox` and `stitched_panel.ashfox` under `docs/showcase/assets/sprites/`. The panel leaves 36 pixels on each side. For seamless 2D art, use `profile = tile;` and view the 3×3 repeat of `reed_mat.ashfox`. Browse the shared colors in `std/sprite/palette` and the masks under `std/sprite/item`.

## Review pixels

The CPU inspection sheet shows the art, silhouette or tile repeat, brightness and exact swatches. Check the first reported coordinates in the enlarged view. The audit lists each reason, its count and the first affected cell. It flags isolated colors, extra diagonal steps, spikes, weak contrast, framing and silhouette detail lost at small size. These findings guide review. Delivery fails for empty output, a visible RGB and alpha combination outside the materials used by the planes, or a color budget overrun. Set `audit.spriteColorLimit` to cap distinct visible RGBA values. The same color at two opacities counts twice if the alpha bytes differ.

See [observation controls](observe.md), [Minecraft packs](minecraft-packs.md) and [game assets](game-assets.md) for further use.

## Play the Quay screen

Start in an Ashfox checkout with its Node dependencies installed. The example builds the standard windows, controls, HUD, map and labels as one game pack. The installer recreates `dist/source`, `dist/game` and `dist/sdk`. Keep your edits in the source files.

```sh
node apps/cli/build.js
cd packages/library/assets/sprites/ui/example
node install.mjs ../../../../../../apps/cli/dist/ashfox.cjs
npx --no-install esbuild web.js --bundle --format=esm --outfile=dist/web.js
cp index.html dist/
python3 -m http.server 8080 --directory dist
```

To run the Three.js example, open the local server on port 8080 in your browser. In a second terminal in the example directory, run `cargo run --locked` for Bevy. Use `/?replay` or `cargo run --locked -- --replay` to play the same eight seconds from `trace.json`. The timestamps schedule input at 24 ticks per second. The players advance clips by elapsed seconds.

For your game, export a `game_assets` pack with nearest filtering, run `ashfox build .ashfoxworkspace --sdk three,bevy`, then `ashfox check dist/build`. Install the entire named export’s `game-assets` directory and the generated SDK. In `web.js`, the runtime loads the manifest URL with `loadSpriteAtlas()` and adds the screen mesh to the scene. In `main.rs`, point Bevy’s asset root there, add `AshfoxAssetsPlugin` and load `manifest.json` as a `SpriteAtlas`. Use the same atlas across screens. Release the screen, textures and handles when the game unloads.

### Connect input

- Convert mouse and touch positions to the screen’s pixel grid. Hit-test the control, capture on press and route release or cancellation to that same control. Touch skips hover. Drag the slider and scrollbar to change their values.
- Move focus with arrows or the controller D-pad. Left and right adjust a focused value. Enter or the south button activates the focused control. Escape or the east button goes back. Apply the returned action once. Releasing outside or disabling a held control cancels it.
- A control follows its state and stands settled when it appears. Play a triggered effect, such as damage digits, impact, a window opening or a glint, with an explicit clip call. See `effects.play` and `SpritePlayer::play` in the two screen files. Wait for the window’s content marker before showing its children.
- Press M to toggle reduced motion. Pass the preference to every control as `reducedMotion` or `reduced_motion`. Clear transient effects and show current values immediately. Keep the gameplay cooldown running.

### Make a theme

In your copy of `controls/plate_button.ashfox`, replace the declaration of `part art` with the material and part from this standalone sprite. Both lines of the hover edge now use the cool ramp. Keep the part name, anchors, stretch guides, hit area, frame names and bindings so the same host can still place text and play the states.

```ashfox
ashfox 1
sprite frost_button {
  import "std/sprite/ui/buttons" as kit;
  profile = ui_9slice;
  canvas = kit.plate_button.canvas;
  slice = kit.plate_button.slice;
  export resource frost : material {
    ramp = [#101820, #213241, #395265, #527890, #94c0cc, #e1f2ee];
  }
  part art {
    use = kit.plate_button;
    override { target = "hover.edge"; material = frost; }
    override { target = "hover.highlight"; material = frost; }
  }
}
```

Rebuild and reinstall the pack. Check the minimum and wide layouts on both backgrounds. The host places button text at `art:content` and item icons at `surface:item` after resolving the final size.

Compose labels from `std/sprite/ui/type`. Give each letter a name and place the next one relative to its `advance` anchor. For example, with the module imported as `font`, write `part t { use = font.upper_t_before_upper_o; }` followed by `part o { use = font.upper_o; relative = t.advance; }`. Use the pair variant when the module exports it, otherwise use the ordinary letter. For a word break add `at = font.metrics.space;` to the following part. Digits all advance five pixels. The installer discovers pairs with `ashfox library std show sprite/ui/type --json`. Both hosts center labels on the atlas frame’s trimmed ink.
