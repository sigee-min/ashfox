# WebGL2 comparison for Ashfox #2580

Parent 46e462df54a039b84bff839e3950468cb5b719e3 is above candidate bed09b6b2302ce0a3e612dc0a6ef05affa230acd in each GIF. PNGs are full unscaled WebGL canvas outputs. The crop files copy original frame 3 pixels without resampling. GIF palettes are quantized for playback. Use PNGs for color comparisons.

| Scene | Seed | Stage | Exposure | Camera | Target | Crop x,y,w,h |
|---|---:|---|---:|---|---|---|
| lantern_harbor | 216 | night | 1.515716566510398 | 44,3,47 | 92,6,62 | 110,100,500,220 |
| floating_orchard | 532 | noon | 1 | 39,33,40 | 1,36,1 | 0,142,284,184 |
| cbd_boulevard | 504 | noon | 1 | -85,25,-18 | -38,22,-29 | 225,48,405,96 |

The renderer uses Chrome 159.0.8154.59, ANGLE Metal on Apple M4 Pro and Three r185. Both builds use the same CLI export inputs and landing viewer world loader, atmosphere, water and post passes. The CBD workspace uses the repository's cbddress test sources. Lighting and weather use the compiled world defaults. The camera is perspective at 60 degrees, 720 × 432, pixel ratio 1. Frames 0–6 advance yaw by 0.006 rad and time by 0.25 s per frame, starting with sky time 0 and water time 1.2 s. Frame 7 uses direct rendering without the scene depth post pass. The reversed run records the actual camera flag after rendering.

## Reproduce

Use a clean temporary directory at /tmp/h2580 and copy the capture scripts from this branch there. From the parent checkout with dependencies installed, run the following commands.

```sh
T=/tmp/h2580
npm install --prefix "$T" puppeteer-core pngjs gifenc
cp -R docs/showcase "$T/show"
TS_NODE_COMPILER_OPTIONS='{"module":"commonjs","moduleResolution":"node"}' node -r ts-node/register/transpile-only "$T/setup.cjs"
node apps/cli/build.js
bash "$T/build" before
node "$T/run.mjs" before > "$T/pre.log" 2>&1
```

From the candidate checkout, use the same workspace and browser.

```sh
T=/tmp/h2580
node apps/cli/build.js
bash "$T/build" after
node "$T/run.mjs" after > "$T/post.log" 2>&1
node "$T/compare.cjs"
```

## Interpretation

The logs record wall time through a one-pixel synchronized read, draw counts, exposure, depth convention and WebGL errors. Frame numbers 2–6 supply the median after warmup. Cost arrays measure direct harbor rendering for ten draws of the scene per timed batch, alternating full and half linear resolution. Median full minus half time estimates resolution-sensitive work including rasterization and bandwidth. This is a proxy for fragment cost. The first cost measurement in each batch is discarded. Only harbor has the extra cost run. The metrics file repeats the balanced harbor cost in the other balanced rows.

Scanlines use absolute changes between adjacent row means of Rec.709 weighted display RGB, across all seven PNG frames. Harbor uses x [0,720), y [245,293), orchard x [0,280), y [253,303) and CBD x [300,420), y [105,125). The paired crops show the change in cloud edges, water stripes and cliff shading. The CBD ridge retains its original stepped outline.
