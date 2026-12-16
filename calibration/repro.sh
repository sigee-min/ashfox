#!/usr/bin/env bash
set -euo pipefail
D=/tmp/sdf2582-cal
PARENT=6be68b8c30f7f655b5fd2c0e1203fd9f24351432
FINAL=5d6930e8342ac097cd72e5ada551e42135aba09a
rm -rf "$D"
mkdir -p "$D/parent" "$D/lift" "$D/final"
git archive "$PARENT" | tar -x -C "$D/parent"
git archive "$FINAL" | tar -x -C "$D/lift"
cp "$D/parent/docs/showcase/assets/models/finishes/clockwork_tram.ashfox" "$D/lift/docs/showcase/assets/models/finishes/clockwork_tram.ashfox"
cp "$D/parent/docs/showcase/outpost/assets/module/hull/enamel.ashfox" "$D/lift/docs/showcase/outpost/assets/module/hull/enamel.ashfox"
git archive "$FINAL" | tar -x -C "$D/final"
for v in parent lift final; do
  ln -s "$PWD/node_modules" "$D/$v/node_modules"
  (cd "$D/$v" && node apps/cli/build.js)
  mkdir -p "$D/renders/$v"
  (cd "$D/$v" && \
    node apps/cli/dist/ashfox.cjs render docs/showcase/assets/models/clockwork_tram.ashfox --view portrait --look modern_daylight --quality high --output "$D/renders/$v/clockwork_tram.png" && \
    node apps/cli/dist/ashfox.cjs render docs/showcase/outpost/assets/models/phase_console.ashfox --look modern_daylight --quality high --output "$D/renders/$v/phase_console.png" && \
    node apps/cli/dist/ashfox.cjs render docs/showcase/outpost/assets/models/probe_pilot.ashfox --look modern_daylight --quality high --output "$D/renders/$v/probe_pilot.png")
done
