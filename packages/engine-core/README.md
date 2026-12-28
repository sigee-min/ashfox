# ashfox Engine Core

`@ashfox/engine-core` is the deterministic canonical-asset compiler used by
Ashfox source compilation and asset delivery.

See the [package exports](package.json) for the public entrypoints.
An [authored workspace](src/project/workspace/contract.ts) pairs `ashfox 1`
source files with a manifest describing the packages and their entries.
A selected model entry explicitly chooses nominal rigs, skeletons, reusable components,
surfaces, socket connections, and motions. The compiler resolves, checks,
instantiates, canonicalizes, and exports that entry without host I/O or hidden
design inference.

Key boundaries:

- `src/project/source/` owns neutral source spans, tokens, and diagnostics.
- `src/immutable.ts` owns canonical deep freezing shared by compiler, project
  opening, and export compatibility records.
- `src/project/program/syntax/` owns neutral v1 tokens and exact expressions.
- `src/project/program/asset/` owns package-aware declarations and parsing.
- `src/project/workspace/` owns logical paths, manifests, hashes and
  the selected entry’s dependency closure.
- `src/compiler/program/asset/` owns nominal Typed HIR, exact instantiation,
  shared design evaluation, texture planning, and target-neutral canonical lowering.
- `src/model/measurement/` owns read-only rest-pose bounds and face UV evidence.
- [Workspace opening](src/commands/workspace/open.ts) compiles the selected
  entry and validates its project document.
- `src/provenance/digest.ts` owns neutral SHA-256 helpers.
- `src/validation/` independently validates canonical and target output.
- `src/export/` adapts a validated project for Bedrock, GeckoLib, GLB, glTF,
  Java block, or debug interchange.

The package is pure TypeScript domain code. It must not import React, browser
DOM APIs, Three.js, transport state, host globals, or persistence
implementations.

## Procedural relief

Each procedural tile declares its relief depth in metres. World materials carry
one depth per texture-array layer in `extras.ashfoxTerrainArray.pomDepthM`.
Structure materials carry a single `extras.pomDepthM` for their atlas. The
Three.js SDK uses the normalized unsigned-short `_POM_BOUNDS` VEC4 on each
vertex (minimum U/V and maximum U/V) to confine displacement and sun shadows
to the face. Large repeated surfaces can retain a separate material and
compact geometry. Their relief and shadow bounds follow each repeat tile.
The outer texel stays flat. Prop atlases sample auxiliary maps at their own
resolution using nearest neighbours. A prop without a height map stays flat
even when another prop in the atlas has relief. Meshes without bounds or height
and the mobile tier use standard shading. Multiply
the ORMH alpha sample by the corresponding depth to recover displacement in
metres. Tile recipes use `slope_strength` to scale tangent-space slopes independently.
