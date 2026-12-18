    [Serializable] internal sealed class WaterMaterial { public WaterExtras extras; }
    [Serializable] internal sealed class WaterExtras { public WaterIndex ashfoxWater; public SurfaceAtlas ashfoxTerrainArray; }
    [Serializable] internal sealed class SurfaceLayer { public string variation; public string surfaceClass; public string weatheringClass; public int borderLayer; }
    [Serializable] internal sealed class SurfaceAtlas { public SurfaceLayer[] layers; public float[] surfaceRects; public float uvScale; public int layerCount; public float[] pomDepthM; }
    [Serializable] internal sealed class WaterIndex { public int bodyIndex; }

    [Serializable] public sealed class ResolvedWater
    {
        // @ashfox:water-binding

        internal static int FoamStyleIndex(string style) =>
            Array.IndexOf((object[])Array.Find(AshfoxWorldWire.Schemas["Water"], row => row.Key == "foamStyle").Value, style);
    }
