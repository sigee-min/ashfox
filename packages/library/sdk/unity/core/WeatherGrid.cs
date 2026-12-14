        private float WeatherTop(float x, float z)
        {
            float gx = AshfoxGltfSpace.ToGltfX(x);
            float half = Manifest.size * 0.5f;
            int cx = Mathf.FloorToInt((gx + half) / Manifest.chunkSize);
            int cz = Mathf.FloorToInt((z + half) / Manifest.chunkSize);
            if (!_chunks.ContainsKey((cx, cz))) return float.NegativeInfinity;
            float top = SampleSurfaceHeightGltf(gx, z) ?? float.NegativeInfinity;
            var grid = ShelterGrid(cx, cz);
            if (grid == null) return top;
            int col = Mathf.FloorToInt((gx - grid.minX) / grid.cellSize);
            int row = Mathf.FloorToInt((z - grid.minZ) / grid.cellSize);
            if (col < 0 || col >= grid.cols || row < 0 || row >= grid.rows) return top;
            return Mathf.Max(top, grid.maxTopY[row * grid.cols + col]);
        }

        // World-aligned half-metre cells. Scroll the overlap and query only newly visible columns.
        private sealed class WeatherGrid : IDisposable
        {
            private const int Size = 64;
            private const float Span = 32f;
            private const float Cell = Span / Size;
            private float[] _heights, _previous;
            private int _revision;
            private Vector2Int _origin;
            internal Texture2D texture;
            internal Vector4 mapping;

            internal void Sync(AshfoxWorldHandle world, Vector3 eye)
            {
                var origin = new Vector2Int(Mathf.FloorToInt(eye.x / Cell) - Size / 2,
                    Mathf.FloorToInt(eye.z / Cell) - Size / 2);
                bool reset = texture == null || _revision != world._weatherRevision;
                if (!reset && origin == _origin) return;
                if (texture == null)
                {
                    texture = new Texture2D(Size, Size, TextureFormat.RFloat, false, true) {
                        filterMode = FilterMode.Point, wrapMode = TextureWrapMode.Clamp
                    };
                    _heights = new float[Size * Size];
                    _previous = new float[Size * Size];
                }
                var delta = origin - _origin;
                (_previous, _heights) = (_heights, _previous);
                for (int row = 0; row < Size; row++)
                {
                    for (int col = 0; col < Size; col++)
                    {
                        int x = col + delta.x, z = row + delta.y;
                        bool cached = !reset && x >= 0 && x < Size && z >= 0 && z < Size;
                        _heights[row * Size + col] = cached ? _previous[z * Size + x] :
                            world.WeatherTop((origin.x + col + 0.5f) * Cell, (origin.y + row + 0.5f) * Cell);
                    }
                }
                texture.SetPixelData(_heights, 0);
                texture.Apply(false, false);
                mapping = new Vector4(origin.x * Cell, origin.y * Cell, Span, Cell);
                _origin = origin;
                _revision = world._weatherRevision;
            }

            public void Dispose()
            {
                if (texture == null) return;
                UnityEngine.Object.Destroy(texture);
                texture = null;
                _heights = _previous = null;
            }
        }
