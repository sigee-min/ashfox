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
Java block rejects animation. Actor targets require their production idle clip.
General GLB scene assets can be static. Read the target message; do not assume
unsupported features will be removed automatically. [Choose output](choose-a-format.md).

## Import looks or sounds wrong

- **GLB won't load:** Godot's stock editor importer rejects canonical world chunks that require `KHR_mesh_quantization` and `EXT_meshopt_compression`. Load unchanged chunk GLBs at runtime through the generated Godot SDK importer instead of importing them as editor `.glb` scenes (place raw chunk GLBs under a directory containing `.gdignore` so the editor skips them while keeping scripts and shaders imported). See [Load quantized Meshopt world chunks in Godot 4](#load-quantized-meshopt-world-chunks-in-godot-4).
- **Wrong model size:** check source dimensions and the importer's unit conversion.
  Apply `unitsPerMeter` once; it is a hint, not an already-baked extra scale.
- **Blurry sprite:** apply its filter and pixels-per-unit settings in the engine.
- **Missing Minecraft image:** check namespace, item ID, selected item-definition
  shape and pack-format metadata. Metadata alone does not register a new item.
- **Missing sound:** confirm the actual OGG/WAV path and variant/event mapping.
  Generated sound definitions do not attach themselves to game actions.

## Load quantized Meshopt world chunks in Godot 4

Ashfox emits canonical world chunks with `KHR_mesh_quantization`, `EXT_meshopt_compression` (`ATTRIBUTES` v0 and `TRIANGLES` v1 with `filter: "NONE"`), and `KHR_texture_transform`. Godot 4's stock editor importer rejects those required extensions if a chunk `.glb` is placed in a scanned resource directory.

1. **Keep raw chunk GLBs out of Godot's editor importer:** store streamed chunk `.glb` files in a directory containing an empty `.gdignore` file (while keeping generated `.gd` and `.gdshader` files imported normally).
2. **Import at runtime through the generated SDK:** call `AshfoxRuntime.AshfoxWorldChunkImport.import_glb(bytes, base_dir)` or `AshfoxRuntime.AshfoxWorldChunkImport.import_glb_file(path, base_dir)`, check `result["ok"]`, and pass `result["node"]` along with the unchanged `bytes` to `world.register_chunk(cx, cz, node, nav_bin, height_bin, sub_bin, bytes, gi_bin)`.
3. **Supported modes and bindings:** decodes signed/unsigned quantized `5120`/`5121`/`5122`/`5123` and float `5126` attributes, `EXT_meshopt_compression` v0 `ATTRIBUTES` and v1 `TRIANGLES` streams (`filter: "NONE"`), `TRIANGLES` primitives with `SCALAR` `5121`/`5123`/`5125` indices, normalized normals and tangents, `TEXCOORD_0` and `TEXCOORD_1` (including wet/wind UV2), vertex colors, node TRS/matrix transforms, `extras` metadata, and PBR material names with embedded or safe relative textures. Existing `AshfoxWorldBatch` sidecar readers continue to read raw bytes unchanged. Terrain materials retain raw `TEXCOORD_0` values for the SDK `uv_scale` shader uniform.
4. **Failure behavior:** malformed containers, truncated or corrupt Meshopt streams, invalid/out-of-range/non-triangle indices, cyclic node graphs, missing `POSITION`, non-finite transforms or attributes, and unsupported `extensionsRequired`, Meshopt modes, or filters fail closed by freeing any partially constructed nodes and returning `{"ok": false, "node": null, "error": "<reason>"}` before publishing a scene.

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
