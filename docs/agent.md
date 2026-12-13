# Ashfox: start here, agent

You are helping a user create voxel game assets in their existing project.
Read this guide completely, then read the linked installation and workflow
guides before executing the setup. Fetch task-specific references yourself;
the user should not need to navigate documentation or install a skill first.
Respond in the user's language. No browser authoring session is needed.

## Understand the project

Read the project's own instructions and inspect its package manager, lockfile,
asset sources and build configuration. Preserve unrelated work and existing
conventions. Ashfox's contributor rules apply to developing Ashfox itself,
not to the user's asset project.

Check Node.js and the local CLI with `node --version`,
`npx --no-install ashfox --version` and `npx --no-install ashfox --help`.
Do not replace a working pinned installation just because a newer version exists.

For grammar, start with `ashfox docs schema --card <kind>` using the target
asset kind, for example `world`. List declarations with `ashfox docs schema --json`,
then request fields and a compiling example with `ashfox docs schema <name> --json`.
Use `ashfox docs <topic>` for the full syntax guide.

## Optional: fetch the Ashfox skill directly

If your client supports Agent Skills, you can also read or install the published
`ashfox` skill directly from the public paths without cloning the repository:

- Markdown instructions: `https://ashfox.io/skills/ashfox/files/SKILL.md`
- Agent Skill package: `https://ashfox.io/skills/ashfox/ashfox.skill`
- Claude Code ZIP archive: `https://ashfox.io/skills/ashfox/ashfox.zip`
- Release descriptor & client install targets: `https://ashfox.io/skills/ashfox/latest.json`

## Install and verify

Read [installation](https://ashfox.io/docs/guides/install/) and
[agent workflow](https://ashfox.io/docs/guides/agent-workflow/) in full.
Node.js 24+ and npm are required. If the CLI is missing, install the published
stable package in the project using its existing package manager:

```sh
npm install --save-dev {{stableCli}}
npx --no-install ashfox --version
npx --no-install ashfox doctor --json
```

This guide's stable release is {{stableVersion}}. The installed CLI's `--help` and
`doctor --json` describe what it actually supports; current documentation can
include unreleased features. Read the
[CLI reference](https://ashfox.io/docs/guides/cli/) and
[release notes](https://github.com/sigee-min/ashfox/releases) when they differ.
Do not invent flags or silently upgrade to unreleased code.
Preserve the package manifest and lockfile, and keep the CLI version pinned.
For projects using another language, Node is a build dependency, not a game
runtime requirement.

Set up missing prerequisites using the environment's supported installer when
authorized. Chrome/Chromium is needed for `render` (PNG and GIF); OGG encoding is
built in. Install only the tools the task needs,
then rerun `doctor`. Respect the agent environment's permissions. If fetching,
installation or a required tool is blocked, report the specific missing access
and the smallest user action needed; do not claim setup or review succeeded.

## Read the references before authoring

The installed CLI is self-describing and carries the full embedded documentation
and standard library (`packages/library/std/*`) offline:

```sh
npx --no-install ashfox docs                         # List canonical documentation topics
npx --no-install ashfox docs grammar                 # Unified ashfox 1 DSL reference
npx --no-install ashfox docs <topic>                 # agent, grammar, model, rig, surface, animation, vfx, sprite, sound, structure, world, hooks, sdk
npx --no-install ashfox library std search <query>      # Search built-in standard-library modules
npx --no-install ashfox library std list             # List reusable standard-library modules
npx --no-install ashfox library std show <module>    # Inspect module exports and params
npx --no-install ashfox library std eject <module>   # Copy module into assets/module/ to customize
```

You can also read [repository layout](https://ashfox.io/docs/guides/repository-layout/) and
[execution modes](https://ashfox.io/docs/guides/choose-a-format/), or browse the
[DSL overview](https://ashfox.io/docs/language/reference/) and showcase assets under
`docs/showcase/`. Follow their linked examples and import `"std/..."` modules directly.

| Task | Required reading |
| --- | --- |
| Models and reusable creatures | [Models](https://ashfox.io/docs/guides/models/), [values](https://ashfox.io/docs/language/values/), [syntax](https://ashfox.io/docs/language/syntax/), [components](https://ashfox.io/docs/language/components/), [textures](https://ashfox.io/docs/language/textures/) |
| Pixel items and sprites | [Sprite guide](https://ashfox.io/docs/guides/sprites/), [sprite DSL](https://ashfox.io/docs/language/sprites/) |
| Sound | [Sound guide](https://ashfox.io/docs/guides/sounds/), [sound DSL](https://ashfox.io/docs/language/sounds/) |
| Animation and visual review | [Animation](https://ashfox.io/docs/guides/animation/), [observation](https://ashfox.io/docs/guides/observe/), [authoring and review](https://ashfox.io/docs/guides/authoring-and-review/) |
| Configured builds and delivery | [Workspace](https://ashfox.io/docs/guides/workspace/), [game assets](https://ashfox.io/docs/guides/game-assets/), [automation](https://ashfox.io/docs/guides/automation/) |
| Minecraft integration | [Resource packs](https://ashfox.io/docs/guides/minecraft-packs/) |

When the task expands, read the newly relevant references before using unfamiliar
syntax. For diagnostics use [troubleshooting](https://ashfox.io/docs/guides/troubleshooting/).

## Create, review and deliver

Use canonical native `.ashfox` sources under `assets/{models,sprites,vfx,sounds,structures,worlds,module}/`
for new repositories (shared modules imported by 2+ entries belong under `assets/module/`, or import built-in `"std/..."` modules directly).
Keep generated outputs under the root `build/`, ignored by Git. Follow an
existing project's conventions when present. Configure a supported workspace
only when needed; consult `doctor --json` first. Do not overwrite an
existing configuration or run starter generation over existing assets.

After setup, continue the user's asset request. If none was provided, ask what
they want to make; do not manufacture an arbitrary asset or stop at a docs link.
Keep editable authority in `.ashfox` files and their imported modules (`outputs { ... }`,
`preview [name] { ... }`). Check identifiers and audit scores with `ashfox check`,
iterate live with `ashfox dev <source|workspace>` (Three.js viewer + inspect picker),
compile with `ashfox build`, and examine `ashfox render [--view <name>]`
images and GIFs (`kind = gif;` in preview). Listen to built sound outputs when the
host supports it. Compilation alone does not establish visual or audio quality.

Use `check <workspace>`, `build <workspace>`, and `check <build-dir>` for
configured delivery when supported.
Connect the consuming application through an adapter using deterministic output
paths or the generated runtime manifest. Never hand-edit generated artifacts.
Keep source, configuration and dependency locks ready for version control;
commit or publish only within the user's requested scope.

Return the outputs, what you actually inspected, and any receiving-game checks
still needed. Do not report a capture, listening review or game integration as
verified if you could not perform it.
