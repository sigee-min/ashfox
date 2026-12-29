# Ashfox spatial

Use the Rust SDK emitted alongside Bevy. Keep the sibling `voxel-core` directory and the lockfile from the same SDK revision. The crate uses Rust 1.97.1 and enables `ashfox-voxel-core/spatial`. Its default dependency tree contains no Bevy, window or renderer. The optional `projection` feature exposes voxel projection data for native subscribers. Rig evaluation remains a separate consumer dependency on `ashfox-pose` in `voxel-core/pose`.

## Open a generation

From this crate, run the example against a compiled regional world. The second argument is a cumulative byte budget.

```sh
cargo run --locked --example regional -- game-assets/worlds/beacon_cove/current.json 134217728
cargo tree --locked --edges normal,dev
```

Call `open(pointer: &[u8], source: &mut dyn RangeSource, epoch: u64, max_bytes: u64).await` to obtain a `Result<RegionalSnapshot, RegionalError>`. Supply the trusted current.json bytes and a new epoch for every open. The source fills each buffer exactly at the given offset and reports the physical file length. Resolve paths relative to the descriptor within the host's asset root. The host chooses its I/O thread. Opening reads the index, scene, block definitions, spatial sections, placements and requested brick ranges for all authored leaves. The byte budget excludes the descriptor and counts repeated reads. Decoded memory and query scratch are additional. No source is retained.

A missing read returns `Unavailable`, changed bytes return `Stale`, malformed records return `Invalid` or `Json`, and insufficient read credit returns `Budget`. An error publishes no snapshot.

## Query and edit

- Use `snapshot.next_frame()` for work credit, `snapshot.spatial().scratch()` per lane and `snapshot.spatial().query(...)` in absolute metres. Only a complete `miss` certifies a clear path. An unknown, invalid or truncated answer cannot authorize motion. Verify ground support separately.
- `snapshot.voxels().world()` provides block-space rays, masked sweeps, overlap with zero displacement, anchors and edits. Ground has owner zero. Structure cell coordinates are local to their placement. Use the spatial query for coverage across world boundaries. `World::commit` takes the expected revision and next sequence and returns an independent copy-on-write voxel snapshot. Keep using the returned snapshot for edited cells. The original contact and cell reads stay pinned.
- Placement roots use column-major bases. X and Z are authored in blocks, Y in half-block ticks. `snapshot.support(id)` returns the compiled frame in metres. Pass `SupportMotion::Static(sample)` or `SupportMotion::Sampled([Some(start), Some(end)])` to `snapshot.spatial().support_points(local, motion)`. Both samples must name the same support in the current revision. The host owns sample timing. For posed hit zones, supply that placement matrix to `ashfox_pose::hitzones_for` with the evaluated pose.
