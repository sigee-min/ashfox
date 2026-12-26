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
