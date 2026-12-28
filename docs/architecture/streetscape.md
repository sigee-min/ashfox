# Street geometry and night lighting

Inspect the same installed game pack in each SDK. Use source ranks and lot boundaries
to locate the streets. Measure the finest tile meshes, collision boxes, heights,
navigation bits and placements. Count contiguous walkable cells across a straight
street, excluding junctions and squares. From each entrance check the porch in
structure collision, then search from its level outside step to the nearest cell of
its frontage. Use cardinal moves with at most half a block of rise. A diagonal curb
may touch at a corner. Its faces must stay on the block grid.

## Partial survey at 0594284dc7

Both worlds use one metre per block. Hillside is an independent green coast with
a boulevard, a flower square, a climbing alley, a diagonal lane and three row houses.

| Installed product | Harbor (714) | Hillside (823) |
| --- | ---: | ---: |
| Reachable land entrances | 24/24 | 3/3 |
| Shortest walks from lot edge, in blocks | 3–10 | 9–13 |
| Width in blocks, central / local / access | 5 / 4–5 / 3–4 | 7 / 4 / 5 |
| Full-width straight sections sampled | 218 | 86 |
| Maximum centreline step, in metres | 0.5 | 0.5 |
| Unsupported cells / blocked street cells | 0 / 0 | 0 / 0 |
| Slanted terrain triangles / isolated kerbs | 0 / 0 | 0 / 0 |
| Street fixtures with night lights | 62/62 | 19/19 |
| Nearest fixture distance, in metres | 2–21.84 | 1.41–21.21 |
| Overlapping fixtures / duplicate placements | 0 / 0 | 0 / 0 |

**Known blocked entrance.** The Harbor pier shack faces south at (−20.5, 5, 28.5).
The boards in `harbor_pier.ashfox` start at z = 29 with their top at y = 6.
That metre of rise blocks the door. The four vessel entrances have level decks.
These five bay ports are separate from the land frontage counts.

Three.js on Chrome WebGL2 (ANGLE Metal) and Bevy 0.20.1 on Metal each showed stepped
edges and continuous paving across x = 0 at default budgets. Nearby lamps lit the
ground in each night view. Overlapping pools and occlusion prevent attribution of
every distant light. Raw and composed RGB matched in both worlds at night before
and after a pan and at a second pixel ratio. Scale and visual approval remain open.

## Reproduce

Run the test at the repository root. In each workspace select the world in a
`game_assets` pack, then build and check the bundle. Install the generated SDKs and
open the pack in each. Capture junction, plaza, steps, frontage and night at
2880 × 1800, then cross the tile boundary in one-metre steps.

```sh
node packages/engine-core/run.js worldFrontage
ashfox build .ashfoxworkspace --sdk three,bevy
ashfox check dist/build
```
