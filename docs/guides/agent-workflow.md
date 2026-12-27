# Work with an asset agent

Give the agent access to the native source folder and CLI. It can author models,
sprites and sounds, configure delivery, run the build, and report exact outputs.
A browser connection is not required for the file-based pipeline.

Start with `ashfox docs schema --card <kind>` and one complete example of
that kind. Keep the `ashfox 1` header. Run `ashfox check <input> --json` and
apply edits from [structured diagnostics](troubleshooting.md) in descending
`fix.span` order. Check `expected` for field names, units and choices. Recheck
after each round. If errors remain after two rounds, inspect the declaration
with `ashfox docs schema <name> --json`.

## Task prompt

```text
Read the selected .ashfox source and imported modules. Preserve unrelated assets.
For a single asset, check it, edit source, render declared preview views and animated GIFs,
and build declared outputs. For a configured game delivery, run check, build,
and bundle check against the workspace and build folder. Report the observed result
and what remains to be checked in the receiving game.
```

Add the subject, dimensions, palette, motion/sound intent, and destination.

## Working sequence

1. Choose the [execution mode](choose-a-format.md): one asset, stdin/JSON memory graph,
   or configured workspace build. Run `ashfox docs <topic>` for offline syntax guides and
   `ashfox library std search <query>` or `ashfox library std list` to reuse built-in `"std/..."` modules (or `eject` one into `assets/module/`).
   To see which entries use each module, run `ashfox library std catalog --workspace .ashfoxworkspace`. The workspace imports section includes each entry, source path and workspace file. Repeat `--workspace` to inspect several projects.
2. Run `ashfox check` to inspect identifiers, declared `outputs`/`previews`, and quality audit metrics. Single-asset
   flags (`--stdin`, `--input-json`) ignore
   ancestor workspace files; workspace checks validate project rules and canonical layout.
3. Edit `.ashfox` source files (or pipe full source graphs via `--input-json`), declaring `outputs { ... }` and `preview [name] { ... }` blocks directly in `.ashfox`. Use `ashfox dev <source|workspace>` for live incremental rebuilds and click-to-inspect source refs.
4. Run `ashfox render <source> --view <name>` for key views/atlases and changed
   motions (`kind = gif;` in preview), and listen to built WAV variants from `ashfox build`.
5. Build the selected asset (`ashfox build <source>`), or `check` + `build` + `check <build-dir>`
   for a configured delivery.
6. Return media or output locations and distinguish observed results from
   receiving-game behavior that has not been checked.

For `check` and `render`, raw `--stdin` and JSON sources without `libraries` use no external providers. To import from std, pass `--input-json` with `{"source":"...","libraries":[{"name":"std"}]}`. Workspace aliases use the same `as` field here. Memory sources ignore nearby workspaces. A JSON `file` uses its own workspace and cannot include `libraries`.

## Delivery choices

Use [Project configuration](workspace.md) for source selection and output rules.
Use [Game assets](game-assets.md) for runtime IDs and import hints or
[Minecraft packs](minecraft-packs.md) for item and sound-event mappings. Choose
explicit format settings; do not infer compatibility from a version label.

Edit source files directly. Project `build` publishes complete output after validation.

## Observe while editing

Use [single-asset render and check](observe.md) after edits: inspect IDs, declarations, and
quality scores with `ashfox check`, and render key angles, texture atlases, and motion clips declared via
`preview` blocks with `ashfox render --view <name>`.
Single-asset commands work directly from files or stdin/JSON without workspace publication.
