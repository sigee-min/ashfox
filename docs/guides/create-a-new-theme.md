# Create a new theme

Fantasy Harbor is a coastal port town rising from stone quays and timber piers
to terraced rooftops and a ridge-backed skyline. Start by adjusting the harbor
theme, then inspect the docks, cobbled alleys and lighthouse point.
All file names below are relative to the showcase folder.

## Build a working copy

Copy `docs/showcase` from the repository so you can iterate on a standalone
copy without altering the published showcase catalog. Install the
[CLI](install.md) and Node.js 24 or later.

Include the hidden `.ashfoxworkspace` file. This [workspace](workspace.md)
exports the showcase models, structures, sprites, VFX, sounds and the
`fantasy_harbor` world.

Run these commands from the copy. The `harbor_panorama` view frames the whole
bay, terraced roofs and lighthouse point. The `alley_night` view shows the
rainy cobbled lane at night, and `dock_day` catches low sunlit water across the
brick frontage.

```sh
npx --no-install ashfox check .ashfoxworkspace --json
npx --no-install ashfox build .ashfoxworkspace --json
npx --no-install ashfox render assets/worlds/fantasy_harbor.ashfox --view harbor_panorama --output harbor_panorama.png
npx --no-install ashfox render assets/worlds/fantasy_harbor.ashfox --view alley_night --output alley_night.png
npx --no-install ashfox render assets/worlds/fantasy_harbor.ashfox --view dock_day --output dock_day.png
```

## Change the terrain and skyline

`assets/module/harbor/landscape.ashfox` declares the `harbor_coast` terrain. Its
`base`, `relief` and `sea` heights and its surfaces set the coast, and each
`landform` block adds a `basin` or a `ridge` at its own position, radius and
height change. Adjust them to reshape the bay, the hill behind the town and the
distant ridges. The landforms are placed for a terrain of `(256m, 256m)`.

## Lay out the town and quay

`assets/worlds/fantasy_harbor.ashfox` lays out the town. The `town` zone holds
the `plaza` squares and the `path` streets that link them, `place` puts
buildings on a street or square, and `populate` scatters lamps, cargo, trees and
people along a path or inside a zone. Boats use `support = water` in their own
zones, and the pier and quay parapet use `support = shore`.

`assets/module/harbor/theme.ashfox` names the buildings, props and residents the
world places. The `port_sailor` residents carry lanterns after dark, while
`harbor_gull` circles overhead. If you rename either model, update its import
and its design in `theme.ashfox`.

## Style the harbor buildings

The buildings under `assets/structures/harbor/` are `harbor_inn.ashfox`,
`chandler_hall.ashfox`, `harbor_warehouse.ashfox`, `port_watchhall.ashfox`,
three rowhouses (`red_rowhouse.ashfox`, `blue_rowhouse.ashfox`,
`terra_house.ashfox`) and `harbor_lighthouse.ashfox`.

Edit a building's `palette` or `roof` block to shift the town's silhouette,
then run `ashfox check` and render a fresh `harbor_panorama` view to verify
roofline layering and entrance access.

## Set the atmosphere

The world takes its `look` from the `sky` design in `theme.ashfox`, which sets
the sun, the clouds and a low valley mist. Each `preview` block can override
`stage`, `weather`, `rain` and `wetness` without duplicating world geometry—for
example, `alley_night` renders heavy rain over wet cobbles and lanterns while
`dock_day` uses a clear low sun across the bay. Rebuild after any change. The
world is published under `dist/worlds/fantasy_harbor`, where `current.json`
names the generation that holds `scene.json`, the tile packs, the models and the
textures.
