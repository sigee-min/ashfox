# Street scatter on WebGL2

Each directory holds full PNG frames and unscaled rectangular crops. The metadata records the camera, viewport, exposure controls, sky, sun, grade, stage, tier, renderer, frame time, draw calls and crop rectangle in source pixels. The first frame starts with a fresh life controller. Both revisions use the declared one-second still step and high quality. District uses seed 21, transit 19 and CBD 504.

The measurement patch resets the Three.js renderer counters before the full render and waits for GL completion on each side of it. The time covers the world render including postprocessing, excluding loading and PNG encoding. These are single samples from concurrent software rendering jobs. They describe the captures and should not be used to infer a performance change.

## Reproduction

Run from clean checkouts of the two revisions with repository dependencies installed and Chrome available. Set PROOF to this directory and OUT to a fresh output directory per revision.

```sh
git apply "$PROOF/metrics2581.patch"
export ASHFOX_CAPTURE_EVIDENCE="$OUT"
node "$PROOF/run2581.cjs" testMetroNightCaptures day axis testSidewalk
node "$PROOF/detail2581.cjs"
node "$PROOF/eye2581.cjs"
git apply -R "$PROOF/metrics2581.patch"
```

The scripts call the existing integration gates and the CLI observation renderer. The detail script adds only camera declarations to the transit source. The eye script uses the existing district paving and transit asphalt cameras. The CBD test also renders a bare control and a no-life control. The comparison uses the dressed scene with life enabled.
