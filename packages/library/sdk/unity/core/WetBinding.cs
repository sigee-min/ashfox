// @ashfox:wet-binding-start
    internal sealed class AshfoxShelterGrid { public float minX, minZ, cellSize; public int cols, rows; public float[] maxTopY; }
    internal static class AshfoxWetBinding
    {
        internal static AshfoxShelterGrid Build(IEnumerable<(float[] min, float[] max, string kind)> colliders)
        {
            if (colliders == null) return null;
            float minX = float.PositiveInfinity, maxX = float.NegativeInfinity, minZ = float.PositiveInfinity, maxZ = float.NegativeInfinity;
            int count = 0;
            foreach (var c in colliders)
            {
                if ((c.kind != "structure" && c.kind != "overhang" && c.kind != "bridge")) continue;
                if (c.min == null || c.max == null || c.min.Length < 3 || c.max.Length < 3) continue;
                count++;
                if (c.min[0] < minX) minX = c.min[0]; if (c.max[0] > maxX) maxX = c.max[0];
                if (c.min[2] < minZ) minZ = c.min[2]; if (c.max[2] > maxZ) maxZ = c.max[2];
            }
            if (count == 0) return null;
            float span = Math.Max(Math.Max(0.5f, maxX - minX), Math.Max(0.5f, maxZ - minZ));
            float cellSize = Math.Max(0.5f, MathF.Ceiling((span / 128f) * 2f) * 0.5f);
            float originX = MathF.Floor(minX / cellSize) * cellSize;
            float originZ = MathF.Floor(minZ / cellSize) * cellSize;
            int cols = Math.Max(1, (int)Math.Ceiling((maxX - originX) / cellSize));
            int rows = Math.Max(1, (int)Math.Ceiling((maxZ - originZ) / cellSize));
            var tops = new float[cols * rows];
            for (int i = 0; i < tops.Length; i++) tops[i] = float.NegativeInfinity;
            foreach (var c in colliders)
            {
                if ((c.kind != "structure" && c.kind != "overhang" && c.kind != "bridge")) continue;
                if (c.min == null || c.max == null || c.min.Length < 3 || c.max.Length < 3) continue;
                int gx0 = Math.Clamp((int)Math.Floor((c.min[0] - originX) / cellSize), 0, cols - 1);
                int gx1 = Math.Clamp((int)Math.Floor((c.max[0] - 1e-4f - originX) / cellSize), 0, cols - 1);
                int gz0 = Math.Clamp((int)Math.Floor((c.min[2] - originZ) / cellSize), 0, rows - 1);
                int gz1 = Math.Clamp((int)Math.Floor((c.max[2] - 1e-4f - originZ) / cellSize), 0, rows - 1);
                if (gx1 < gx0) gx0 = gx1 = Math.Clamp((int)Math.Floor(((c.min[0] + c.max[0]) * 0.5f - originX) / cellSize), 0, cols - 1);
                if (gz1 < gz0) gz0 = gz1 = Math.Clamp((int)Math.Floor(((c.min[2] + c.max[2]) * 0.5f - originZ) / cellSize), 0, rows - 1);
                float topY = c.max[1];
                for (int gz = gz0; gz <= gz1; gz++)
                {
                    int rowOff = gz * cols;
                    for (int gx = gx0; gx <= gx1; gx++) if (topY > tops[rowOff + gx]) tops[rowOff + gx] = topY;
                }
            }
            return new AshfoxShelterGrid { minX = originX, minZ = originZ, cellSize = cellSize, cols = cols, rows = rows, maxTopY = tops };
        }
        internal static bool Open(AshfoxShelterGrid grid, int x, int z, float y) =>
            grid == null || x < 0 || x >= grid.cols || z < 0 || z >= grid.rows || grid.maxTopY[z * grid.cols + x] < y + 0.35f;

        internal static float RoofExposure(AshfoxShelterGrid grid, float wx, float wy, float wz, Func<float, float, AshfoxShelterGrid> neighbor)
        {
            if (grid == null) return 1f;
            int gx = (int)Math.Floor((wx - grid.minX) / grid.cellSize);
            int gz = (int)Math.Floor((wz - grid.minZ) / grid.cellSize);
            if (Open(grid, gx, gz, wy)) return 1f;
            bool IsOpen(int x, int z)
            {
                if (x >= 0 && x < grid.cols && z >= 0 && z < grid.rows) return Open(grid, x, z, wy);
                float px = grid.minX + (x + 0.5f) * grid.cellSize, pz = grid.minZ + (z + 0.5f) * grid.cellSize;
                var other = neighbor(px, pz);
                if (other == null) return true;
                return Open(other, (int)Math.Floor((px - other.minX) / other.cellSize), (int)Math.Floor((pz - other.minZ) / other.cellSize), wy);
            }
            float cx = grid.minX + gx * grid.cellSize, cz = grid.minZ + gz * grid.cellSize;
            float edge = float.PositiveInfinity;
            if (IsOpen(gx - 1, gz)) edge = Math.Min(edge, wx - cx);
            if (IsOpen(gx + 1, gz)) edge = Math.Min(edge, cx + grid.cellSize - wx);
            if (IsOpen(gx, gz - 1)) edge = Math.Min(edge, wz - cz);
            if (IsOpen(gx, gz + 1)) edge = Math.Min(edge, cz + grid.cellSize - wz);
            return edge < 0.5f ? 0.28f * (1f - Math.Max(0f, edge) / 0.5f) : 0f;
        }

        internal static T BindChunkMaterial<T>(T imported, bool hasExposure, bool supportsExposure, Func<T> allocate, AshfoxOwnedVariants<T> owned)
        {
            return hasExposure && supportsExposure ? owned.Track(allocate()) : imported;
        }

        internal static float EntityExposure(float x, float y, float z, Func<float,float,float,float> owningQuery) =>
            Math.Clamp(owningQuery(x,y+0.9f,z),0f,1f);

        internal static int LodTier(float[] transitions, float relativeHeight, int maxLevel)
        {
            for (int tier = Math.Min(maxLevel, transitions.Length - 1); tier < transitions.Length; tier++)
                if (relativeHeight >= transitions[tier]) return tier;
            return -1;
        }

        internal static float[] MergeExposureParts(IReadOnlyList<(int vertexCount, float[] exposure)> parts, int totalVertices)
        {
            var values = new float[totalVertices];
            int offset = 0;
            bool any = false;
            foreach (var part in parts)
            {
                if (part.vertexCount < 0 || offset + part.vertexCount > values.Length) return null;
                if (part.exposure != null)
                {
                    if (part.exposure.Length != part.vertexCount) return null;
                    Array.Copy(part.exposure, 0, values, offset, part.vertexCount);
                    any = true;
                }
                else for (int i = 0; i < part.vertexCount; i++) values[offset + i] = -1f;
                offset += part.vertexCount;
            }
            return any && offset == totalVertices ? values : null;
        }
    }

    internal sealed class AshfoxOwnedVariants<T>
    {
        private readonly HashSet<T> allocated = new HashSet<T>();
        internal bool Contains(T resource) => allocated.Contains(resource);
        internal T Track(T resource) { allocated.Add(resource); return resource; }
        internal void Release(Action<T> destroy)
        {
            foreach (var resource in allocated) destroy(resource);
            allocated.Clear();
        }
    }
// @ashfox:wet-binding-end

// Layer 2 Unity core: water elevation grid, water/flora stepping, atmosphere stage lookup, underwater optics, orient-mask packing, and terrain depth validation.
