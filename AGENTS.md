# Repository agent bootstrap

- Delete or simplify existing code before adding more.
- Give each concept one authoritative source of truth.
- Avoid temporary guards, duplicate branches and unnecessary wrappers.
- Verify claims by running the relevant checks and showing their output.
- Finish and verify one small unit of work at a time.

Before changing this repository:

1. Read [scripts/config/development-manifest.json](scripts/config/development-manifest.json), the versioned
   authority for product experience, engineering, workflow, commit,
   versioning, quality, and architecture rules. Its closed schema is
   [scripts/config/development-manifest.schema.json](scripts/config/development-manifest.schema.json).
2. Use [.github/CONTRIBUTING.md](.github/CONTRIBUTING.md) for the human onboarding map and
   verification commands, not as a second rule source.
3. Read [docs/architecture/codebase.md](docs/architecture/codebase.md) for
   ownership and dependency boundaries relevant to the change.

The repository manifest governs changes to Ashfox itself. Asset authors use the
native `.ashfox` sources, CLI and public user guides; these are separate audiences.
Repository PR workflows (`open-pr`, `review-pr`) live in `.agents/skills/`;
do not confuse them with the published asset-authoring skill in `docs/skills/ashfox/`.
Do not copy the manifest's rules into this bootstrap file.
