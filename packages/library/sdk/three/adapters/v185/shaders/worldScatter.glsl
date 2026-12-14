// @section vert_pars
flat out vec2 vSlotDelta;
// @section vert_body
#include <uv_vertex>
// Undo the packed UNORM16 conversion before perspective interpolation.
// Each triangle lies inside one inset tile, so its integer offset is constant.
vec2 origin = floor(uv * PACKED_GRID);
float slot = float(sourceSlots[int(dot(origin, vec2(1.0, PACKED_GRID.x)))]);
vSlotDelta = origin - vec2(mod(slot, SOURCE_GRID.x), floor(slot / SOURCE_GRID.x));
vMapUv = round((uv * PACKED_GRID - vSlotDelta) / SOURCE_GRID * 65535.0) / 65535.0;
// @section frag_pars
flat in vec2 vSlotDelta;
// @section frag_body
// Translate once per sample. Moving the vertices first changes interpolation
// rounding and can select a different linear filter weight at a texel boundary.
vec2 scatterUv = (vMapUv * SOURCE_GRID + vSlotDelta) / PACKED_GRID;
#define vMapUv scatterUv
#define vMetalnessMapUv scatterUv
#define vRoughnessMapUv scatterUv
#define vNormalMapUv scatterUv
#define vEmissiveMapUv scatterUv
#include <map_fragment>
