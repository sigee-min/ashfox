# ashfox-voxel-core

Unpublished, dependency-free Rust for native and wasm32. The engine supplies immutable
tables and six face neighbours. A worker reuses one `Mesher` and an output page.
The first edit to a shared `Brick` detaches its grid. Subsequent edits to a unique grid
and mesh calls allocate nothing. Stage each edit on a detached brick before publication.

## Current binary contract

Each record below occupies one exact byte slice. All scalars are little-endian with no
alignment gaps, discriminators or trailing bytes. References between slices belong to
the regional product. Validate the product's external table references when linking it.

| Record | Fields in order |
| --- | --- |
| Placement | stable ID u64, translation xyz i32 each, yaw u8 in 0…3 |
| Palette | fraction count u8, fractions f32[], face count u16, faces[], state count u16, states[] |
| Face | material u32, UV u32, rule u32 |
| State | collision u32, light transmission u32, cuboid count u8, cuboids[] |
| Cuboid | low xyz u8 each, high xyz u8 each, six face indices u16 each |
| Brick | 64 occupancy words u64, 4096 local state indices u16 |

Local index `i = x + 16*z + 256*y`. Bit `i % 64` of word `i / 64` is set exactly
when the state is nonzero. State zero is air. States start at one. The palette may
include unused states for later edits. Face indices start at zero, with at most
2048 rows per palette. All directional arrays use −X, +X, −Y, +Y, −Z, +Z.

A state contains 1…64 disjoint, positive-volume cuboids. Bake stairs, slabs, trim and
panes by partitioning overlaps and splitting at cell boundaries. Coordinate ranks 0
and 64 mean the endpoints 0 and 1. Ranks 1 through the fraction count index up to
63 strictly increasing f32 values inside (0,1). This preserves non-dyadic trim widths.
For example, with fractions [0.5], the lower slab runs from (0,0,0) to (64,1,64).
Ranks between the last fraction and 64 are unused.

The rule of the opposing face controls occlusion over its actual contact area.
Zero is opaque, one is a non-occluding alpha mask, and values ≥2 join transparent
faces of the same group. Inside one state, touching cuboids form a union. Face rows
identify all static visual properties including tint, emission joint and UV transform.
Distinct rows never merge. Material, UV, collision and transmission index external
immutable tables. The GPU arena supplies per-placement room light and corner light
and occlusion grids sampled by cell within merged faces.

## Placement and seams

Cell identity is the placement ID plus signed local xyz. Divide by 16 with floor
and use Euclidean remainder for the brick and cell. Each yaw step maps vertex
(x,z) to (−z,x) before translation, so the minimum cell corner maps to (−z−1,x).
Mesh in local space and rotate both geometry and normals with the placement.
Pass neighbours in the same frame with the same fraction table. Each may use its
own state and face indices. An absent neighbour exposes the boundary. Remesh both
sides upon arrival or eviction. Simulation must distinguish unknown space from
known exterior air before authorizing edits.

## Quad stream

Each quad is two u32 words. Serialize each word little-endian. The returned count
selects the written prefix. A failed call leaves the entire caller page unchanged.

| Word | Inclusive bits | Meaning |
| --- | --- | --- |
| 0 | 0…9, 10…19, 20…29 | x, y, z of the minimum corner in ranks, positive normal plane biased down by one |
| 0 | 30…31 | normal axis 0=X, 1=Y, 2=Z |
| 1 | 0…9, 10…19 | unsigned U and V rank spans minus one, each represents 1…1024 |
| 1 | 20 | positive normal |
| 1 | 21…31 | face row |

Restore the plane bias and add spans on the unsigned axes **before** converting
each endpoint `r` to `floor(r/64) + fraction(r%64)`, where fraction(0) = 0.
Signed U in face order is +Z, −Z, +X, +X, −X, +X. V = normal × U. Start at the
minimum projections onto signed U and V and visit 00, 10, 11, 01. Triangles
012 and 023 wind counterclockwise from outside. At local point P, project UV as
(dot(P,U), −dot(P,V)), interpolate unwrapped, then repeat modulo one and apply
the row's atlas transform. These frames match the compiler's cube face convention.
