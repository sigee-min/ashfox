# Troubleshooting

Project and check commands (`init --json`, `doctor --json`, `check`, `build`, `library`, `docs`) return `diagnostics[].code`, `message`, and actionable `hint` suggestions (`ashfox docs <topic>`, `ashfox library std list`) in their JSON response.
Single-asset media commands (`render`) report JSON errors on stderr. A nonzero exit
code means the new build must not be consumed as successful. Failed publication
preserves the previous selected build.

| Symptom / code                        | What to do                                                                                                                                                                                                                         |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cli.arguments`                       | `init`, `doctor`, and `build` accept `--json` (`build` also accepts `--sdk`). For `check`, `render`, `dev`, `library`, and `docs` options, see [CLI reference](cli.md) and [Render and check](observe.md).                         |
| `workspace.config`                    | Fix the reported field. The root is an exact version-1 configuration with required package/build/export fields and optional `packs`. Unknown fields fail.                                                                          |
| Unexpected assets build               | For `check` and `build`, a parent `.ashfoxworkspace` selects the whole project. Standalone observation/export commands always select their explicit input. Pass that file explicitly or move a standalone entry outside its scope. |
| Missing/undeclared source or module   | Register every selected source and reachable module; fix include/ignore rules and relative imports.                                                                                                                                |
| `source.import` / `source.cycle`      | Fix explicit module paths and cycles. Standalone imports cannot escape the entry directory.                                                                                                                                        |
| `source.symlink` / `source.path`      | Use regular files and normalized relative paths. Symlinks and traversal are rejected.                                                                                                                                              |
| `source.changed`                      | Source changed during compilation. Finish edits and start a fresh build.                                                                                                                                                           |
| `pack.source` / unknown sound variant | Reference an existing compatible export and an actual variant ID. Read the source's `variants`.                                                                                                                                    |
| `pack.collision`                      | Two bindings emit the same file, or a file conflicts with a directory. Give them distinct IDs/paths or remove the duplicate.                                                                                                       |
| `audio.encoder`                       | Built-in WebAssembly Vorbis encoding/decoding failed; verify the input WAV or rebuild the package installation.                                                                                                                    |
| `audio.clipping`                      | Lower the sound source's peak ceiling and rebuild. OGG can overshoot a WAV peak.                                                                                                                                                   |
| `audio.timeout` / `build.timeout`     | Reduce the job or investigate a hung encoder. Do not extend a timeout by editing generated receipts.                                                                                                                               |
| Writer conflict / exit 4              | Wait for the other writer; use disjoint destinations for independent jobs.                                                                                                                                                         |
| Unowned destination                   | Choose a new/empty output directory. The CLI does not overwrite unrelated existing contents.                                                                                                                                       |
| `output.integrity`                    | A generated file is missing, changed or extra. Rebuild into a fresh owned destination; never edit hashes to hide corruption.                                                                                                       |
| Output looks old                      | Read the returned immutable directory or `current.json`, not the newest folder by timestamp.                                                                                                                                       |

## Read a source diagnostic

Both `ashfox check --json` and `ashfox build --json` report independent source
errors together, up to 20 per file. Use `location.file`, `line` and `column`
to find the token. Lines and columns start at one. Span offsets count UTF-16
code units from zero and exclude the end.

A misspelled field has its original spelling in `actual`, the available names
in `expected.fields` and the closest matches in `suggestions`. The `docs`
command opens the declaration reference when available. A suggestion alone
needs review. For a `fix`, replace only `fix.span` with `fix.replacement`.
Apply edits from the highest offset down in each unchanged file and rerun
`check`. Removed spellings remain errors.

## A model target rejects the asset

`check` validates source, but `build` also validates the receiving format.
Java block rejects animation. For GeckoLib and Bedrock actors, declare
`purpose = rest;` or `purpose = aim_rest;` on a looping motion.
General GLB scene assets can be static. Read the target message; do not assume
unsupported features will be removed automatically. [Choose output](choose-a-format.md).

## Import looks or sounds wrong

- **GLB won't load:** Ashfox GLBs require `KHR_mesh_quantization` and `EXT_meshopt_compression`. In Three.js, attach `MeshoptDecoder` to `GLTFLoader` (the generated SDK does this). In Bevy 0.20.1, call `register_ashfox_glb_source` before adding `AssetPlugin` so original GLBs normalize before `bevy_gltf` parses them. Other engines need a glTF 2.0 importer with both extensions enabled. See [Load quantized Meshopt GLBs in Bevy 0.20.1](#load-quantized-meshopt-glbs-in-bevy-0-20-1).
- **Wrong model size:** check source dimensions and the importer's unit conversion.
  Apply `unitsPerMeter` once; it is a hint, not an already-baked extra scale.
- **Blurry sprite:** apply its filter and pixels-per-unit settings in the engine.
- **Missing Minecraft image:** check namespace, item ID, selected item-definition
  shape and pack-format metadata. Metadata alone does not register a new item.
- **Missing sound:** confirm the actual OGG/WAV path and variant/event mapping.
  Generated sound definitions do not attach themselves to game actions.

## Load quantized Meshopt GLBs in Bevy 0.20.1

Ashfox emits GLBs with `KHR_mesh_quantization`, `EXT_meshopt_compression`, and `KHR_texture_transform`. Stock `bevy_gltf` does not decode Meshopt or quantization on its own.

1. **Register the normalizing source before `AssetPlugin`:** call `register_ashfox_glb_source` on your `App` so original CLI GLBs normalize asynchronously before `bevy_gltf` reads them.
2. **Add `AshfoxPlugins` in order:** register `AshfoxPlugins` after `AssetPlugin` and before `CorePipelinePlugin` / `PbrPlugin` so `ashfox-bevy-look`'s `init_asset::<Image>()` does not reset `TonemappingLuts` placeholders.
3. **Failure behavior:** malformed containers, unsupported `extensionsRequired` entries, and inputs exceeding `GlbDecodeLimits` fail closed with `GlbNormalizeError` (`InvalidContainer`, `UnsupportedRequiredExtension`, and limit errors).

```rust
register_ashfox_glb_source(
    &mut app,
    AssetSourceId::Default,
    &export_dir,
    GlbDecodeLimits::default(),
);
```

## Recover after a crashed writer

Inspect each affected output's `.writer/owner.json`. Confirm its recorded process
is no longer running before removing that abandoned `.writer` directory. Do not
remove a live writer's lock. Then rerun `build`; it will verify any existing
immutable result before using it. If unsure, choose new output directories.

## Report a reproducible issue

Include the CLI command, diagnostic JSON, compiler/Node versions, relevant source
and configuration. Include the intended
engine/importer and the exact failing asset ID. Keep credentials and unrelated
project files out of the report.

For render failures, check `ASHFOX_CHROME_PATH`, unknown clip/node/variant IDs,
and the media budget in the [render guide](observe.md). `render` errors use
stderr, leaving stdout free of error text.
