# Interiors

A room has one spatial description. A standalone structure, a cutaway and a streamed
placement use that description at different scales of presentation. A room remains an
enclosure even when its geometry needs no separate interior file.

## 1. Engine core owns space

The compiler resolves occupancy, support, navigation and visibility on the block grid.
It identifies each room by structure, floor and room. The clear volume, slab, ceiling,
walls and solid obstructions use half-open boxes in integer sixteenths of a block, with
+Y up. An opening records its rectangle, outward direction, transmission, blockers,
remaining clear area in square sixteenths and the room or exterior beyond it. A stair
connects the two floors through the actual slab opening. Validate adjacency, surface
ownership, fixture positions and support contacts against the same geometry.

The [regional index](../../packages/library/sdk/spec/regionalIndex.ts) carries room
records on the archetype. Divide a local coordinate by 16 and add the grid origin
relative to the pivot before applying the placement's quarter turn and translation.
Regional X and Z use blocks and Y uses half-block ticks. Walk surfaces must be exactly
representable. Convert to metres with the world's block scale once. Repeated buildings
share the archetype and retain independent placement identities and switch states.

## 2. Packs own furnishing and intent

Standard and user packs describe occupied space, circulation, materials, texels per
block, fixtures and their supports. A hanging lamp needs a ceiling contact just as a
chair needs feet on a floor. Combustion and lamp definitions supply emission, motion
and switching intent. Pack fires and lanterns use warm light at 2200–2700 K. The
compiler applies the same rules to every pack without consulting a theme or world name.
Preserve voxel silhouettes, slabs and stairs through export. Surface detail belongs in
materials and lighting.

## 3. Viewers and SDKs own presentation

Three.js WebGL2 and Bevy 0.20.1 consume the same placements, room records and assets.
Each owns its native batching, visibility, shading, shadow budget and exposure. A
cutaway changes what the camera sees. Keep the physical apertures and supports intact.
In a standalone GLB each animated placement identifies its clip, duration and loop
behavior. In either delivery mode the flame shape must move independently of changes
in light intensity.

In a regional world, `shell` indicates whether interior geometry is present.
The exterior, interior and distant roles each list independently authenticated fragments.
A fragment has one owner on the local 16-block grid. Its signed half-open box covers
its geometry and the complete sweep of its moving leaves. Trim indices refer to the
fragment alone. Select visible fragments in placement-local coordinates and share
the bytes across turns while tracking poses and edits by placement. Validate
required files and prop references before revealing the room. Keep the window backing
on a failed or incomplete load and release any failed reservation. Blend between the
backing and the room inside the load radius on both approach and retreat. Hysteresis
keeps files resident beyond that radius. Clear panes transmit the view without adding
diffuse room light. Masked solid furniture still receives room light.

Start with a dark enclosure. Only transmitting, unblocked openings, enabled local
sources and their bounce admit energy. This holds even when the shadow pool is full.
When a surface falls outside the clear volume, use the adjoining opening and its
blockers to determine whether light reaches a reveal or stair throat. Keep the room
bounds intact. Switching a fixture off stops its emission and flame motion together.
Preserve a black point, directional daylight, sky falloff toward corners, fixture
detail and contact shadows. Bound adaptation as the eye moves between exterior and
interior. Exposure and bloom cannot supply missing illumination.

## Verification

Use the same pack structures and world-space camera poses in both engines. Check each
renderer independently. Lock the camera, time and exposure for repeated linear
readbacks before bloom and tone mapping. Compare open and blocked apertures and enabled
and disabled emitters against the measured repeat noise. Check sealed walls, floor
and ceiling separately. Isolate indirect light on a receiver shielded from direct rays.

Inspect day and night display crops for glass, flame detail and contact. Track moving
silhouettes, the walk through the doorway and the window during both streaming
transitions. Record the poses, product revisions and per-engine costs with the images.
The [visual suite](../../packages/render-core/tests/integration/interiorvisual.test.ts)
checks light relationships and detector controls. The
[export suite](../../packages/engine-core/tests/export/interiortavern.test.ts) checks
furnished structures and the playback references shared by both SDKs.
