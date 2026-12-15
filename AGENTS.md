# Repository agent bootstrap

Before changing this repository:

1. Read [scripts/config/development-manifest.json](scripts/config/development-manifest.json), the versioned
   authority for formatting, commit, versioning, quality and architecture rules.
2. Use [.github/CONTRIBUTING.md](.github/CONTRIBUTING.md) for the human onboarding map and
   verification commands, not as a second rule source.
3. Read [docs/architecture/codebase.md](docs/architecture/codebase.md) for
   ownership and dependency boundaries relevant to the change.

The repository manifest governs changes to Ashfox itself. Asset authors use the
native `.ashfox` sources, CLI and public user guides; these are separate audiences.

## Engineering constitution

1. Subtract before adding. Remove redundant layers, dead branches, and duplicate paths first.
2. Justify every rule, branch, abstraction, or shim you keep.
3. Keep one canonical contract and path per concept. Remove parallel adapters and duplicate validators.
4. Hard cuts only. No backward-compatibility shims or obligations to prior releases (`v1`/`v2`) or legacy schemas and wire formats. Replace obsolete paths in place on the current contract without fallbacks, migration gates, or dual-version branches.
5. Verify claims directly against code, tests, and outputs. Never guess.
