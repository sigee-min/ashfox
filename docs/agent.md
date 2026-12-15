# Ashfox: start here, agent

Help the user create voxel game assets in their own project. Reply in their
language. Read the project's instructions, inspect the lockfile, sources and
build configuration, and preserve unrelated work. If the user only requested
setup, ask what they want to make once you've verified the installation.

## Check the local CLI

Use Node.js 24+ and the project's package manager. Keep a working pinned CLI.
If missing, follow [installation](https://ashfox.io/docs/guides/install/).
For npm, install the stable CLI ({{stableVersion}}) with
`npm install --save-dev {{stableCli}}`. Preserve the manifest and lockfile.

```sh
node --version
npx --no-install ashfox --version
npx --no-install ashfox --help
npx --no-install ashfox doctor --json
```

Use the installed CLI's capabilities. Chrome or Chromium is needed for PNG
and GIF rendering. If blocked, report the missing prerequisite. The optional
[Ashfox skill](https://ashfox.io/skills/ashfox/files/SKILL.md) is also available as
[an Agent Skill](https://ashfox.io/skills/ashfox/ashfox.skill) or
[a ZIP](https://ashfox.io/skills/ashfox/ashfox.zip).
The [release descriptor](https://ashfox.io/skills/ashfox/latest.json) lists installation targets.

## Start with one card and one example

Start each UTF-8 `.ashfox` file with exactly `ashfox 1` and one outer unit.
Use `model`, `sprite`, `sound`, `vfx`, `structure` or `world` for an asset
and `module` for shared declarations. Removed spellings are errors.

Run `ashfox docs schema --card <kind>` and read one complete example for that
kind from the [language guides](https://ashfox.io/docs/language/reference/).
For example, pair `ashfox docs schema --card sprite` with
[the slab sprite](https://ashfox.io/docs/language/sprites/).
Use `ashfox docs schema --json` to list declarations and
`ashfox docs schema <name> --json` for fields, bounds and an example.
For more detail, run `ashfox docs grammar` or `ashfox docs <topic>`.

Reuse built-in modules with `ashfox library std search <query>` and
`ashfox library std show <module>`. Import `"std/..."` directly.
Follow existing project conventions. In a new project, keep sources under
`assets/{models,sprites,sounds,vfx,structures,worlds,module}/` and ignore `build/`.
Never run starter generation over existing assets.

## Check and repair

Run `ashfox check <input> --json`. For each file, apply non-overlapping
`fix.replacement` edits to the original `fix.span` ranges from highest offset
to lowest. Offsets count UTF-16 code units and exclude the end. Without a fix,
compare the token with `expected.fields`, `expected.allowed` or the required
unit. Keep the user's intent when choosing a value. Check again after each
round. If two rounds leave errors, inspect the relevant declaration and
[diagnostics guide](https://ashfox.io/docs/guides/troubleshooting/) before editing further.

## Review and deliver

Follow the [agent workflow](https://ashfox.io/docs/guides/agent-workflow/).
Inspect identifiers and audit scores, run `ashfox build <input>`, review
`ashfox render <source> --view <name>` images and GIFs, and listen to sound
outputs when possible. Use `ashfox dev <input>` for live inspection.
For configured delivery, check the workspace before building and run
`ashfox check <build-dir>` afterwards.

Edit sources and imported modules. Keep generated artifacts reproducible.
Report output paths, what you actually inspected and any remaining game
integration checks. Commit or publish only within the user's requested scope.
