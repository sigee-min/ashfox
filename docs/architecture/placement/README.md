# World placement

The world compiler resolves positions on the LOD0 lattice before publishing them to dressing, lighting, navigation and export. Its origin is the negative half extent of the world. Each chunk fits a whole number of columns to its width. A one-column base sits at the column centre. A base covering an even number of columns sits between the two central columns on that axis. The measured local pivot determines the model origin.

For example, in a 64 m world with 1 m columns, the centre of the column immediately west of the origin is at X = −0.5 m. A two-column base spanning that seam has its centre at X = 0 m. Authored ground placements must supply compatible coordinates. If a diagnostic identifies a source and cell, check the complete rotated base against the final pad, neighbouring solids and other reservations.

## WebGL geometry checks

These 960 × 640 views use the LOD0 chunk loaded with Three.js GLTFLoader in Chrome. Diagnostic materials separate terrain and fixtures. The plaza fixture tests use synthetic marker models. These views show geometry and contact only.

| Lantern harbor lamp | Floating orchard vegetation |
| --- | --- |
| ![Lamp](lantern_harbor.png) | ![Vegetation](floating_orchard.png) |
| Plaza bench | Plaza eave mount |
| ![Bench](bench.png) | ![Eave mount](eave_lantern.png) |
