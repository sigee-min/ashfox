## Summary

<!-- What changed and why, in 1-3 bullets. Link any issue (`Closes #...`). -->

## Scope & Impact

- **Changed areas**: <!-- e.g. `packages/engine-core`, `apps/cli`, `docs/` -->
- **External contracts / compiled outputs**: <!-- Unchanged (`quality:products` ok) / Changed (explain why resealed) -->
- **Retired authorities & tombstones**: <!-- None, or list every deleted type, optional field, flag, file, barrel export, and tombstone/zeroLegacy entry; confirm 0 parallel old/new branches remain -->
- **Performance & output efficiency**: <!-- Within scope: compile speed, draw calls, material/sampler count, vertex/triangle & collider counts, texture/audio/VRAM footprint (Unchanged / Improved — note metrics & fixes applied) -->
- **Breaking change**: <!-- None / Yes (`!` in title + `BREAKING CHANGE:` in body) -->
- **Rollback**: <!-- Safe to revert squash commit / Notes if migration or reseal needed -->

## Verification

- [ ] `npm run quality:check` (format, typecheck, manifest, commits, architecture, complexity)
- [ ] `npm run quality:products` (deterministic compilation + glTF validator checks pass)
- [ ] `npm run quality` (complete release gate before ready-for-review)

<!-- Paste focused commands or key verification output here. -->

## Review Checklist

- [ ] Single mutation authority preserved; no derived write path or compatibility shim introduced.
- [ ] Stateful paths (success, cancellation, stale revision, invalid input, exception) terminate cleanly.
- [ ] User-visible behavior, CLI contracts, and docs/translations stay aligned.
- [ ] No generated output (`dist/`, local `.ashfox/`), unrelated work, or secrets included.
- [ ] Compile speed & hot-path efficiency checked and fixed within touched scope (no avoidable O(N^2) passes, redundant rasterization/re-encoding, or unnecessary allocations).
- [ ] Compiled output efficiency audited and fixed within touched scope (draw calls, material/sampler deduplication, vertex/triangle & collider budgets, texture/audio/VRAM footprint, and zero runtime leaks).
- [ ] Clean code, Clean Architecture, and SRP verified within touched scope (single responsibility per module/function, strict layer/dependency boundaries with pure core isolated from I/O, clear naming, and no duplicated logic or god-files).
- [ ] **Hard-cut replacement (zero additive layering)**: Superseded types, optional fallback fields, mode flags, and old entrypoints were physically deleted in this PR, and all secondary consumers (LOD0/1/2, horizon, lighting/AO, colliders, navigation, caches, CLI/SDKs, docs) were migrated off the old authority.
- [ ] **SSOT elevation (zero silo duplication, magic-key smuggling, or full-scan bypass)**: Shared capabilities/schemas were elevated to canonical SSOT owners first; zero local duplicate parsers/helpers, zero magic strings / node-name suffix regexes / ad-hoc userData keys, and zero avoidable linear full-tree/collection scans were added.
- [ ] **Type sealing & narrow encapsulation**: Invalid states and legacy/raw-mutation bypasses are unrepresentable at compile time via closed exact-key schemas, non-optional contracts, and minimal package barrel exports, with tombstones/zeroLegacy as secondary backstops.
- [ ] **Anti-illusion verification (K >= 2, roundtrip/reload, scale & disposal)**: Tested beyond K = 1 toy fixtures — covers K >= 2 partitions (e.g. >= 2x2 multi-chunk boundary-straddling & rotated 90/180/270 placements, >= 2 variants/locales), cold-cache / worker / binary GLB roundtrips, and leak-free disposal within production budgets.
