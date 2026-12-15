# District tavern, issue 2567

Google Chrome 159.0.8154.59 on macOS. Each directory holds the PNG buffers saved by the CLI before decoding. hashes.txt lists the original path, SHA-256 of the PNG and SHA-256 of the decoded RGBA bytes using decodePngBytesRgba. Independent Pillow decoding gave the same hashes for the base, native and both passing pairs.

| Directory | Revision or diagnostic | Full-frame mean absolute RGB difference |
|---|---|---|
| base | 96f3f8e9f at 160 × 100 | 2.37175 |
| native | base with declared 640 × 400 | 2.479404 |
| fog | base retaining rain weather with wetness and streak intensity set to zero | 1.899958 |
| volume | base with only volumetric density held at stage level | 2.262208 |
| pass1, pass2 | b97304318 at 160 × 100 | 0.551083 |
| shelter | b97304318 | 0 sheltered, 230 exposed |
| plaza | b97304318 | median 158 to 131, p99 202 to 228 |

Each difference image shows 12 times the absolute RGB difference, clipped at 255 and shown at 640 × 400. The last line per run in regions.txt records RGB shape, absolute sum, mean, self-comparison sum, window and remaining sums, window and remaining means, and signed change per remaining channel. The diagnostic uses the existing throughWindow bounds at inset zero with coordinates scaled by 640 / width. The gate always uses every pixel.

The dry detail, median and p95 on all three stock 160 × 100 captures were 5.9653125, 176 and 219. Run with ASHFOX_CAPTURE_GROUP=optics-tavern npm run test:cli:capture and distinct ASHFOX_CAPTURE_EVIDENCE roots.
