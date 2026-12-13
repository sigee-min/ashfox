            float4 _AshfoxBlockLight;
            float4 DecodeLight(float4 lightSt)
            {
                uint tint = (uint)lightSt.x;
                uint mask = (1u << ASHFOX_TINT_BITS) - 1u;
                uint3 channels = uint3(tint, tint >> ASHFOX_TINT_BITS, tint >> (2 * ASHFOX_TINT_BITS)) & mask;
                float3 bounce = 1.0 + min(float3(channels), float(ASHFOX_TINT_MAX)) * ASHFOX_TINT_STEP;
                return float4(bounce, saturate(lightSt.y / ASHFOX_BLOCK_RANGE));
            }
