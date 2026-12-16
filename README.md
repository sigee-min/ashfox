# Sprite evidence for #2582

Parent 46e462df54a039b84bff839e3950468cb5b719e3 and candidate 2efd0a9b2bda5acfc601495176896fe183e89412. The only additional input is the included flat, grid-aligned pixel flag in a separate explicitly nearest game pack. No image overrides. All ten showcase images come from the coastal_gallery game pack and the SDK reads their actual manifest filters and individual PNGs.

Chrome 159.0.8154.59, WebGL2 via ANGLE Vulkan SwiftShader, Three r185. The same static orthographic camera looks along -Z from z=10, bounds ±704 by ±384. Viewport 1408 × 768 at DPR 1, default tier, no tone mapping, exposure 1, unlit sRGB quads with the same baked top-left lighting and original authored seeds. No animation or runtime random inputs. After five warm frames each sample measures render through one synchronous pixel read. See the JSON files for 20 samples per view in milliseconds and actual renderer draw counts.

Full views use 320 px per asset. Native views crop out unused background above and below a native-size render without resampling. From left to right the subjects are enamel_meter, shell_badge, moss_brick and pixel_flag. Galleries show all sprites at 192 px and native resolution on the same canvas.

## Reproduction on macOS

Use a clean checkout of the candidate with npm dependencies installed and Google Chrome in Applications. Run from its root. Copy the contents of this evidence directory to an empty /tmp/sdf2582 directory. The script writes new images in its evidence subdirectory.

```sh
D=/tmp/sdf2582
npm install --prefix "$D" puppeteer-core@26.2.0 sharp@0.35.6
mkdir "$D/base"
git archive 46e462df54a039b84bff839e3950468cb5b719e3 | tar -x -C "$D/base"
ln -s "$PWD/node_modules" "$D/base/node_modules"
node "$D/base/apps/cli/build.js"
node "$D/base/apps/cli/dist/ashfox.cjs" build "$D/base/docs/showcase/.ashfoxworkspace" --json > "$D/parent-build"
node "$D/base/apps/cli/dist/ashfox.cjs" build "$D/control/.ashfoxworkspace" --json > "$D/ctl"
node apps/cli/build.js
node apps/cli/dist/ashfox.cjs build docs/showcase/.ashfoxworkspace --json > "$D/build2"
node apps/cli/dist/ashfox.cjs build "$D/control/.ashfoxworkspace" --no-cache --json > "$D/ctl2"
node "$D/render.cjs"
```
