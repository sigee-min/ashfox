# Create a new theme

Fantasy Harbor is a coastal port town rising from stone quays and timber piers
to terraced rooftops and a ridge-backed skyline. Start by adjusting the harbor
theme, then inspect the docks, cobbled alleys and lighthouse breakwater.
All file names below are relative to the showcase folder.

## Build a working copy

Copy `docs/showcase` from the repository so you can iterate on a standalone
copy without altering the published showcase catalog. Install the
[CLI](install.md) and Node.js 24 or later.

Include the hidden `.ashfoxworkspace` file. This [workspace](workspace.md)
exports the showcase models, structures, sprites, VFX, sounds and the
`fantasy_harbor` world.

Run these commands from the copy. The `harbor_panorama` view frames the whole
bay, terraced roofs and lighthouse breakwater. The `alley_night` view shows the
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

In `assets/worlds/fantasy_harbor.ashfox`, adjust the `region harbor_headland`,
`region north_ridge` and `region breakwater_isle` blocks to reshape the bay,
terraced hillside and distant mountain silhouette. The `coastal_woods` scatter
uses `wild_tree` across the imported species (`english_oak`, `norway_spruce`,
`scots_pine`, `harbor_orchard_tree` and `harbor_blossom_maple`), automatically keeping clear
of settlements, roads, water and cliffs.

## Connect the settlement and quay

In `assets/worlds/fantasy_harbor.ashfox`, the `harbor_town` settlement selects
`harbor.HarborTheme` from `assets/module/harbor/theme.ashfox`. It uses
`plan = hillside`, `center = market_square`, `dressing = high` and shoreline
districts so stone quays and timber piers form automatically along the water
edge.

Open `assets/module/harbor/theme.ashfox` to tune the settlement scale, cobbled
road profiles, window glow ratios or resident population. The `port_sailor`
residents walk the harbor streets and carry lanterns after dusk, while
`harbor_gull` circles overhead. If you rename either model, update both the
theme design and the relative import in `fantasy_harbor.ashfox`.

## Style the harbor buildings

The town combines five coastal structures under `assets/structures/harbor/`:
`harbor_inn.ashfox`, `chandler_hall.ashfox`, `red_rowhouse.ashfox`,
`blue_rowhouse.ashfox` and `terra_house.ashfox`. Each declares stone-brick
plinths, brick or plaster elevations, projecting eaves, framed windows,
balconies, rails and hanging lanterns with red, blue or terracotta roofs.

Edit a building's `palette` or `roof` block to shift the town's silhouette,
then run `ashfox check` and render a fresh `harbor_panorama` view to verify
roofline layering and entrance access.

## Set the atmosphere

The world's `look` block defaults to `golden_hour` with volumetric clouds and
low valley mist. Each `preview` block can override `stage`, `weather`, `rain`
and `wetness` without duplicating world geometry—for example, `alley_night`
renders heavy rain over wet cobbles and lanterns while `dock_day` uses a clear
low sun across the bay. Rebuild after any change and inspect the exported
world manifest and chunk sidecars under `dist/worlds/fantasy_harbor`.
