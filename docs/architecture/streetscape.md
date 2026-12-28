# Street geometry and night lighting

Inspect the same installed game pack in each SDK. Use source ranks and lot boundaries
to locate the streets. Measure the finest tile meshes, collision boxes, heights,
navigation bits and placements. Count contiguous walkable cells across a straight
street, excluding junctions and squares. From each entrance check the porch in
structure collision, then search from its level outside step to the nearest cell of
its frontage. Use cardinal moves with at most half a block of rise. A diagonal curb
may touch at a corner. Its faces must stay on the block grid.

## Partial survey at ec3c4cc19f

Both worlds use one metre per block. Hillside is an independent green coast with
a boulevard, a flower square, a climbing alley, a diagonal lane and three row houses.

| Installed product                           |  Harbor (714) | Hillside (823) |
| ------------------------------------------- | ------------: | -------------: |
| Reachable land entrances                    |         24/24 |            3/3 |
| Shortest walks from lot edge, in blocks     |          3–10 |           9–13 |
| Width in blocks, central / local / access   | 5 / 4–5 / 3–4 |      7 / 4 / 5 |
| Full-width straight sections sampled        |           218 |             86 |
| Maximum centreline step, in metres          |           0.5 |            0.5 |
| Unsupported cells / blocked street cells    |         0 / 0 |          0 / 0 |
| Slanted terrain triangles / isolated kerbs  |         0 / 0 |          0 / 0 |
| Street fixtures with night lights           |         62/62 |          19/19 |
| Nearest fixture distance, in metres         |       2–21.84 |     1.41–21.21 |
| Overlapping fixtures / duplicate placements |         0 / 0 |          0 / 0 |

**Harbor bay entrances.** All five passed separately from the land counts.
The brig and three skiffs have level entries. At the pier (−20.5, 5, 28.5),
the doorway, porch and landing stay at y = 5 with at least two metres of
clearance. Quarter-metre collision samples along x = −20.5 show four 0.25 m
rises between z = 31 and 32, then a level deck at y = 6 through z = 44.

The separate Three.js walking check for #4378 used a 1.75 m capsule with
a 0.25 m radius and a 0.5 m step. With both automatic and explicit loading,
opening the door let the capsule walk from (−20.5, 5, 27.5) to (−20.5, 6, 43.5)
and back without jumping. At 3 m/s and 60 Hz each leg took 320 steps.
Closing the door restored the centre ray hit at z = 28.5625.

## Night lighting by fixture

| World    | Renderer | Lamps checked | Lit ground | Not lit | Not proven |
| -------- | -------- | ------------: | ---------: | ------: | ---------: |
| Harbor   | Three.js |            62 |         62 |       0 |          0 |
| Harbor   | Bevy     |            62 |         62 |       0 |          0 |
| Hillside | Three.js |            19 |         19 |       0 |          0 |
| Hillside | Bevy     |            19 |         19 |       0 |          0 |

For each fixture, move the camera close enough to bring its light into the
default budget. Match the active point light to the rotated emitter position
plus the placement anchor. Capture a 480 × 300 night view of the foot, then
repeat with only that light’s intensity set to zero. Check that exposed ground
darkens in the second frame. Where foliage covers the centre, inspect a clear
patch alongside it. This measures individual contributions at close range.
It does not establish simultaneous residency at a distance.

At 7457905faa a separate night drive crossed the harbor from x = −65 to 65 and
back at z = 3, 80 frames in each engine. In all 4,960 lamp observations the finest
tile and its fixture were present. For lamps at least 50 m away, 209 of 2,645
observations had a live point light in Three.js and 38 of 2,645 in Bevy. Both
engines cap live point lights. The contribution of baked light was not measured.

## Street views

Three.js on Chrome WebGL2 (ANGLE Metal) and Bevy 0.20.1 on Metal each showed
stepped edges and continuous paving across x = 0 at default budgets. For Three.js
set `renderer.shadowMap.enabled = true` before `createAshfoxRuntime`.
In the noon junction views, shadows were visible on the Harbor path about 40 m
from the eye and on the Hillside steps about 60 m away. These are sampled
distances. No abrupt loss of shadows was apparent in the views.

Raw and composed RGB matched in both worlds at night before and after a pan
and at a second pixel ratio.

## Reproduce

Run the test at the repository root. In each workspace select the world in a
`game_assets` pack, then build and check the bundle. Install the generated SDKs and
open the pack in each. Capture the junction, steps and frontage at noon, the plaza at
low sun and in rain, and the street at night. Use 2880 × 1800 and cross the
tile boundary in one-metre steps. For rain, use the Three.js rain preset and
set wetness in both engines to 0.72 rain intensity, full surface wetness,
0.6 puddle coverage and 4 Hz ripples. The Bevy view uses the wetness resource
without a separate rain particle effect.

```sh
node packages/engine-core/run.js worldFrontage
ashfox build .ashfoxworkspace --sdk three,bevy
ashfox check dist/build
```
