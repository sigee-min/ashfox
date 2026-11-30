## Summary

<!-- What changed and why, in 1-3 bullets. Link any issue (`Closes #...`). -->

## Scope & Impact

- **Changed areas**: <!-- e.g. `packages/engine-core`, `apps/cli`, `docs/` -->
- **External contracts / compiled outputs**: <!-- Unchanged (`quality:products` ok) / Changed (explain why resealed) -->
- **Performance & output efficiency**: <!-- Within scope: compile speed, draw calls, material/sampler count, vertex/triangle & collider counts, texture/audio/VRAM footprint (Unchanged / Improved — note metrics & fixes applied) -->
- **Breaking change**: <!-- None / Yes (`!` in title + `BREAKING CHANGE:` in body) -->
- **Rollback**: <!-- Safe to revert squash commit / Notes if migration or reseal needed -->

## Verification

- [ ] `npm run quality:check` (format, typecheck, manifest, commits, architecture, complexity)
- [ ] `npm run quality:products` (example output bytes unchanged, or reseal explained above)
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
