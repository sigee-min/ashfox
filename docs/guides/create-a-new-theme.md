# Create a new theme

Kepler Relay is a research outpost in a rust-coloured crater. Start by changing
the soil, then trace the route from a road lane to a furnished flight deck.
All file names below are relative to the outpost folder.

## Build a working copy

Extract the `outpost` folder from the [showcase download](/downloads/showcase.zip)
or copy `docs/showcase/outpost` from the repository. Work in that copy so the
parent showcase keeps its own list of entries. Install the [CLI](install.md)
and Node.js 24 or later.

Include the hidden `.ashfoxworkspace` file. This [workspace](workspace.md)
exports the models, structure and world as GLBs.

Run these commands from the copy. The approach view shows the landing strip
between the two buildings. The cutaway shows the rooms below the roof repeaters.

```sh
npx --no-install ashfox check .ashfoxworkspace --json
npx --no-install ashfox build .ashfoxworkspace --json
npx --no-install ashfox render assets/worlds/kepler_relay.ashfox --view approach --output approach.png
npx --no-install ashfox render assets/structures/relay.ashfox --view cutaway --output cutaway.png
```

## Change the terrain

In `assets/module/lab/crust.ashfox`, replace the three colours in
`regolith_ink.ramp` with `[#183342, #347773, #9ccda8]`. Render another approach
view with a different output name. The basin floor turns green while the
steep crater walls retain their own surface. Follow `ochre_basin` in
`basin.ashfox` to see why. Surface rules run in order and the last rule
covers every remaining cell.

The `crater_garden` patch lists five plants and their relative weights. Their shapes share the 64 × 64
sprite registered by `assets/sprites/flora/catalog.ashfox`. To change the
tree silhouette, edit the branches in `assets/structures/trees/ion_spindle.ashfox`.
Keep their dimensions inside the species limits in `basin.ashfox`.

## Connect the settlement

In `assets/worlds/kepler_relay.ashfox`, the settlement selects
`colony.zenith_colony`. Open `assets/module/lab/colony.ashfox` and follow
`launch_strip` to the central drive lane and its two walkways. Widen both
walkways together to keep the drive lane centred. The `radio_ring` and
`fuel_stop` kits request fixtures for the plaza and yards.

Two commuters use the pilot and medic models. The sled has a painted shell
and a separate emissive surface for its lights. The theme's `flock` field
selects `survey_drone`. If you rename the drone, update this field and the
world import to match the new model ID.

## Furnish the rooms

The three blocks in `crust.ashfox` form the pressure hull, roof panels and
doors. They target glTF and omit Minecraft mappings. In
`assets/structures/relay.ashfox`, follow `program` from each room into
`assets/module/lab/orbitals.ashfox`. The flight deck selects a console and
vault. Its `pilot_station` arrangement adds a stool beside the console.
The recovery bay takes the couch, charging tower and oxygen bank.

To move the stool, change the arrangement's `at` from `beside` to `around`.
Keep the anchor query aligned with the console's trait tag, then check the
project and inspect a new cutaway for a clear route from each hatch.

## Set the atmosphere

The world selects `CoralLight` from `haze.ashfox`. Change its sun elevation
to move shadows across the strip. The `red_gale` weather record in
`basin.ashfox` supplies wind and fog for the arid climate. In `receiver.ashfox`,
the biome tag `ionized` activates a sound layer whose voice lives in
`library/std/sound/orbit/power.ashfox`. Rebuild after a change and use the
reported export directories to locate the new GLBs and world sidecars.
