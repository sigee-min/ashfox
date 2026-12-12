# Thornhold GTAO verification for #1602

All frames are 960×600 CLI captures from the same asset sources, based on 379824ddd8894faab7dcea3b2d534a408a4d50c6. Only the GTAO shader differs in the patched build. Both builds use the CLI headless Chrome SwiftShader path. The controls clear only the GTAO target alpha to 1 immediately after the visibility draw with SSR still active. The grade pass, lighting, geometry, exposure settings and preview cameras stay fixed.

| Thornhold | Original | Patched | AO neutral |
| --- | --- | --- | --- |
| Noon | ![Day before](before/plaza_day.png) | ![Day after](after/plaza_day.png) | ![Day control](neutral/plaza_day.png) |
| Night | ![Night before](before/plaza_night.png) | ![Night after](after/plaza_night.png) | ![Night control](neutral/plaza_night.png) |

Offsets use mean RGB on x 0–599. For each starting row y, subtract the mean of y−3, y−2, y+3 and y+4 from the mean of y and y+1. Coordinates start at zero from the top. See [the adjacent-row measurements](offsets.csv) for all pairs starting at rows 512 through 528.

## Reflection controls

| View | Original | Patched | Nonblack SSR texels in both | SSR checksum in both | Final image mean absolute RGB difference |
| --- | --- | --- | ---: | ---: | ---: |
| Metro Crossing night_neon | ![Wet before](before/wet.png) | ![Wet after](after/wet.png) | 37,099 | −1016594432 | 0.703 |
| Aethelgard Openworld vista | ![Water before](before/water.png) | ![Water after](after/water.png) | 40,135 | 1873502208 | 0.071 |

The Metro pair sets rain intensity and surface wetness to 1 and puddle coverage to 0.85 on both sides through the WebGL uniforms. The vista uses its default water. The readback samples the 480×300 reflection buffer immediately after the SSR draw. The checksum starts at zero and accumulates the RGBA float bit patterns in order with signed 32-bit arithmetic, multiplying by 31 and adding each word. These checks cover the two named cameras only.
