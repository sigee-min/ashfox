# ashfox-voxel-core

Unpublished `no_std` Rust for native and wasm32. The engine supplies immutable
tables. The optional `projection` feature adds meshing, seams and lighting. The
`spatial` feature provides the shared f64 contact kernel using glam and libm.
The first edit to a shared `Brick` detaches its grid. A unique grid accepts further edits in place. Meshing uses temporary
endpoint storage bounded by the local rectangles and incident pages.

## Current binary contract

Each record below occupies one exact byte slice. All scalars are little-endian with no
alignment gaps, discriminators or trailing bytes. References between slices belong to
the regional product. Validate the product's external table references when linking it.

| Record | Fields in order |
| --- | --- |
| Placement | stable ID u64, translation xyz i32 each (X/Z in blocks, Y in half-block ticks), yaw u8 in 0…3 |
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
Zero is opaque, one is a non-occluding alpha mask, and values 2 through 0xfffffffe
join transparent faces of the same group. A state with 0xffffffff on every face
belongs to retained glazing. It still collides and carries supports. Only undo
can restore it, and the mesher emits no duplicate pane. Inside one state, touching cuboids form a union. Face rows
identify all static visual properties including tint, emission joint and UV transform.
Distinct rows never merge. Material, UV, collision and transmission index external
immutable tables. The GPU arena supplies per-placement room light and corner light
and occlusion grids sampled by cell within merged faces.

## Palette ownership and foreign edits

A palette belongs to a brick. Identical palettes and grids may share storage across
placements. A region or house can use many palettes. The producer and transaction
layer use the same canonical construction when a foreign state is needed.

1. Resolve the saved logical block and orientation against the generation's immutable
   catalogue. Resolve face rows by (material, UV, rule). State equality includes
   collision, transmission, and the ordered cuboids with their physical coordinates
   and resolved faces. Never persist a transient palette index as an edit identity.
2. For a resident state, use `Brick::set`. For a missing state, build the final grid
   in scratch from the immutable base plus the logical edits. Traverse cells by
   ascending index, cuboids by lexicographic bounds and faces in wire order.
   Intern equal states and face rows on first use, omitting dead entries. Sort and
   deduplicate the used fractions numerically. Preserve the original section ranks,
   including unused ones. Refuse a union above 63 entries before publication.
   Use this same order when serializing
   a revision so undo, replay and different edit orders yield identical bytes.
3. Decode that private palette and stage the remapped grid with `Brick::empty` and
   `set`. This touches 4096 indices and the used rows. A detached grid takes
   9216 bytes plus reference counts. The palette wire cost is
   `5 + 4*fractions + 12*faces + 9*states + 18*cuboids` bytes.
   A full shared table alone never forces refusal. Reject an unrepresentable compact
   brick during projection and keep the last complete draw.

Use one sorted, deduplicated fraction table per structure archetype. Every brick
in the section carries that entire table, including unused ranks. Every terrain
leaf uses the fixed table [0.5] so neighbours across tiles agree. Direct callers
of `Mesher::mesh` must supply matching dictionaries. The projection worker
collects foreign facing ranks in reusable worker scratch and remaps touching
rectangles while clipping. Water sheets remain in the water section and leave
the terrain surface exposed. Structure cutouts and crossed terrain blocks use rule one. Linking a terrain
palette marks the latter with UV bit 6 in memory. Each occupies one selectable,
light-transmitting cell with no collision or support. Its four unmerged upright
unit records stand in the ground span, and the axis and sign of each name one card
of the plant's layout. Both sides use the same layer. Anchored models remain outside the brick grid.

## Placement and seams

Cell identity is the placement ID plus signed local xyz. Divide by 16 with floor
and use Euclidean remainder for the brick and cell. Each yaw step maps vertex
(x,z) to (−z,x) before translation, so the minimum cell corner maps to (−z−1,x).
Local cells and edits use whole blocks on all axes. `world_cell` returns X and Z
in blocks and Y in ticks, with world Y equal to twice local Y plus translation Y.
Mesh in local space and rotate both geometry and normals with the placement.
Placements half a block apart vertically have different cell grids. Never remove
hidden faces between grids of opposite tick parity. Resolve contacts in world ticks.
Pass neighbours in the same frame with the same fraction table. Each may use its
own state and face indices. An absent neighbour exposes the boundary. Remesh both
sides upon arrival or eviction. Simulation must distinguish unknown space from
known exterior air before authorizing edits.

Spans end at the brick boundary. A T vertex on an adjacent span lies on the same
axis-aligned edge. For rotated placements permute and reflect the integer cell and
fractional endpoint before projection. Normalize a high endpoint to the next cell
at rank zero. Both sides must use the same camera-relative origin in integer ticks before
adding the shared fraction, avoiding unrelated float transforms at large coordinates.
This specifies geometric continuity. GPU raster precision is verified in the adapters.

## Quad stream

Each record is two u32 words. Axes 0–2 describe greedy rectangles. Serialize each word little-endian. The returned count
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
the row's atlas transform. On linked ground pages the UV word carries the
side's vertical phase in 1/256 units. A lip ending halfway up a block has phase
128 on both halves, including the portion below the cell boundary. A wire UV of 2
marks the sides of a whole block that overhang its bottom face. Under an opaque cube
they show the bottom face row. Decoding clears the mark. These frames match the compiler's cube face convention.

Axis 3 adds cuts to one rectangle edge. Each record immediately follows its
owner or another record of that owner in the same signed material range.
`quad_owner` resolves a record in the final page. Stable material and direction
partitioning keeps each group together, so the relative distance survives draws
that start partway through the page.

| Word | Inclusive bits | Meaning |
| --- | --- | --- |
| 0 | 0…12 | distance back to the rectangle, in records |
| 0 | 13…14 | side 0 low V, 1 high V, 2 low U, 3 high U, on unsigned axes |
| 0 | 15…24 | previous pair's last cut, initially zero |
| 0 | 25…29, 30…31 | zero, axis 3 |
| 1 | 0…9, 10…19 | first and optional second cut, zero second means absent |
| 1 | 20…31 | zero |

Measure offsets in ranks from the low endpoint along the varying axis. Sort
distinct interior offsets and take successive pairs. For a side with N cuts
append ceil(N/2) records, four vertices and two indexed triangles per record.
Corners 0, 1, 2, 3 are the high endpoint, previous offset, first cut and second
cut (or the high endpoint). Reverse to 0, 3, 2, 1 when the owner's outward
boundary runs toward the low endpoint. Use indices 012 and 023 as for the
rectangle. The fan covers differences in raster rounding along the boundary
without changing geometric area or splitting the opposite edge. A lone cut
repeats the apex. Compute position, UV, normal and material in the owner frame.
Interpolate decoded corner attributes by physical distance along its side.

A crown draws no cube faces. Each face beside a leaf or an open side keeps a closed wall, recessed
by `RECESS` from every open side of its cell, and the strips of a wall that the leaf in front leaves
open. Walls are ordinary rectangles whose face row carries UV bit 5. In front of them each exposed
cell grows sprigs, two records of axis 3 with bit 29 set for each. A side is open when its
neighbour is neither a leaf nor a solid block, also across brick borders.

| Word | Inclusive bits | Meaning |
| --- | --- | --- |
| 0 | 0…11, 12…22 | cell, row of `SPRIGS` |
| 0 | 23, 24…25, 26…27 | wing, quarter turns, distance tier |
| 0 | 28, 29…31 | zero, ones |
| 1 | 0…2, 21…31 | the open side that lights the cell, face row |

`SPRIGS` is the recipe of engine-core as data, and the open sides and the world cell select its
rows. Sprigs end the masked range and their tiers descend, so a draw may stop before the near ones.
`quad_owner` resolves a sprig to the side that lights it. An edit remeshes every brick with a crown
that shares a face or an edge with the cell. A page keeps at most half its records as sprigs and
drops near ones first.

`World` compares the endpoints of incident drawn rectangles in placement-local
coordinates, including diagonal bricks sharing a line. Foreign cuts enter the
destination fraction dictionary before packing. On edits, remesh affected face
contacts and refresh changed boundary cuts from the final rectangles. Opening
a new cover recomputes the incident sets from its draws. Invalid or indirect
references, unordered or exterior cuts, an exhausted dictionary or a page over
budget abort publication. All record types count toward the same page limit.

## Local edit boundary

Link each physical state with `Block::link` or supply its resolved values and
surface flags to `Block::resolved`. The state selects
the collision mask and light row by its existing table indices. Supply two six-bit
masks for opening connectivity and local movement in face order. A link needs
matching ports on both cells. Air admits all six directions. A light row gives
emission and loss on entry, with air losing one and fully opaque material losing
255. Sort the catalogue by logical name. The first physical variant of a name is
the canonical addition. Restoring that name at an original cell recovers its
exact baked variant. AFXD never carries a physical index.

An edit that leaves less of the top face under a crossed plant removes that plant
in the same commit, so the diff and the saved cut name both cells. Editing the
ground back does not return the plant; restoring an earlier cut does. A restore
applies its cut as written.

`World::open` borrows that catalogue and a tile directory sorted by placement ID
then signed local brick XYZ. Each resident base is a flat array of one-based
catalogue IDs with zero for air. Resolve the product's local indices when linking.
A listed tile with no base is unloaded. Omit known exterior space. Residents of a
placement share its transform. Use `terrain_demand` for visible surfaces, interaction reach and their halo.
Prepare the next cover with `resume` using the verified generation and sparse
changes. Keep the prior revision pinned until readers and GPU work finish.
Discard stale completions. A residency change preserves the edit ordinal.

`Cell(id, xyz)` always names a placement-local cell. Sweep and ray inputs use world
blocks and a displacement over time 0…1. Hits report local identity and a world
normal. A stationary sweep checks overlap. Material masks select solid cuboids.
Traversal stops at the nearest certain contact. An unloaded owner, including
one whose collision boxes reach across a brick boundary, makes the result
unavailable if it could tie or precede that contact. A miss requires a known
path through the endpoint. The directory's solid flag only guides residency.
A cast walks the terrain and the placements whose brick columns meet the swept
envelope. The step budget holds for each walked one. Choosing them spends no
step, allocates nothing and compares a column rectangle for each placement.
Light and route searches cross touching placement faces in their local frames.
A half-height offset connects both overlapping rows across a horizontal step.
`route` writes a predecessor tree into borrowed scratch. Follow the returned row
back to the start. A missing goal returns `None` and unknown space or exhausted
credit returns an error. These are cell links for local routing. Agent clearance
and locomotion use the sweep query.

### Lighting pages

The regional light slice is one scalar for a uniform page or a complete array.
Structures use a sky byte per cell. Ground uses a little-endian u16 per half
block at x + 16z + 256tick, with sky in bits 0–7, block level in bits 8–11,
open sky in bit 12 and all higher bits zero. Standalone mesh fixtures can use
`Lighting::Unlit`. Structure flags in bit order are AO occlusion, sky blocking,
foliage attenuation, sampling the current cell, solidity, raised movement barrier
and emissive shading. Supply linear RGB albedo for ground bounce.

`shade` fills a caller-owned [sky, AO] pair for every structure face and cell,
indexed by face × 4096 + cell. Sky bits 1–7 encode access. Bit 0 admits direct
rain, independent of light that spread sideways under a roof. Covered air keeps the two wall
cells below it dry. The four two-bit levels start at the low bits in
corner order 00, 10, 11, 01. `ground_vertices` reserves four samples per record in low/high U then V order.
An edge record leaves its slots zero and reads its rectangle’s samples.
Each sample holds sky, rain, packed RGB tint steps and block half-levels.
Only points on exposed spans are initialized and sampled. Both adapters derive these values on demand.

### Publication

1. Check permissions in the adapter. Pass the exact world, digest, generation
   and revision with the next contiguous command sequence (revision plus one).
   A batch gives one absolute before and after per cell. Use `block_id` and `resolve` to select
   a linked variant for a write. Air removes a block. Supply current occupant bounds.
2. `World::commit` and `restore` validate the batch and return one immutable
   `Snapshot` and an ordered `WorldDiff`. The single writer publishes this root
   once. Signed brick keys identify dirty regions. Cells carry prior and resulting
   values. Cue references address the adapter's transient table in command order.
   Restore and cover replacement never replay cues.
3. Clone the root to pin a revision for a query or job. Its cells, collision and
   sparse patch remain valid until the last pin drops. `Limits` defaults to eight
   live roots and 512 MiB, including the candidate. Charge borrowed inputs once
   per cover with `with_input`. The host budgets its own scratch. Exhaustion returns `Error::Capacity` before publication.
4. A drawing client calls `Projection::subscribe` on the current snapshot, then
   `consume` for each contiguous diff. Upload dirty ranges to inactive storage
   and publish the draw together. On a gap, subscribe again from the latest
   snapshot. A failed projection leaves the committed revision available.

### AFXD v2

The codec checks the world ID and base digest, revision, tick, period and application
sections. Sort changes by signed absolute X, Y and Z. Each row stores those three
little-endian i32 coordinates, a one-based little-endian u16 definition ID and
one byte with facing in bits 0–1 and pose in bits 2–5. The top two bits are zero.
Air is the all-zero triple. Omit cells equal to their baked values.

Use the immutable delivery to resolve placement and local coordinates, then sort
by local cell identity for `restore`. The kernel checks each final value against
the linked definitions and stages omitted changes back to their baked values.
The saved cut is independent of the monotonic command revision. Restore never
dispatches presentation cues.

## Local WebAssembly artifact

Run `node scripts/buildVoxel.js` at the repository root with Rust 1.97.1 and
the wasm32-unknown-unknown target installed. It builds from two directories,
checks identical output and replays the native vectors. Commit the single raw
module and its receipt together. The ordinary CLI ships that binary without
invoking Rust. The native wire shard runs `node scripts/buildVoxel.js --rebuild`
to compare both modules with the native trace. Byte comparison against the
tracked artifact applies on its recorded builder.

Each private browser generation owns one module instance with a 512 MiB linear
memory maximum. The host copies immutable input through `reserve` and reads page
slices through `page` after an explicit `project` call. Read each slice before requesting the next. Views must be reacquired after
growth. Disposing the instance releases its generation and its immutable data.
