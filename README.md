# Camera post verification for #1180

Chrome ANGLE Metal on an Apple M4 Pro rendered at 1920×1080 with the shipped sizing. Each group used 12 scene warmup frames, 5 isolated warmup samples and 60 retained samples via `EXT_disjoint_timer_query_webgl2`.

| Tier and preset | Resolved HDR | First bloom mip | DoF p50 / p95 | Exposure p50 / p95 |
| --- | --- | --- | ---: | ---: |
| high, portrait_subject | 984×553 | 246×138 | 0.3962 / 0.4113 ms | 0.0839 / 0.0859 ms |
| high, natural_eye | 1036×582 | 259×145 | skipped | 0.0871 / 0.0882 ms |
| balanced, portrait_subject | 1538×865 | 384×216 | 0.2385 / 0.2424 ms | 0.0825 / 0.0844 ms |

The street and tavern fixture uses `natural_eye` at 60 Hz. Exposure settled 0.07 s after the camera reached the tavern and 0.35 s after it returned to the street. Each adjacent EV sample respected its preset speed to 0.000001 EV precision. [Frame data](exposure-sequence.csv)

| Scene | Before | After |
| --- | --- | --- |
| Street | [Fixed exposure](manual-0.png) | [Natural eye](auto-0.png) |
| Tavern | [Fixed exposure](manual-12.png) | [Entry](auto-12.png) · [0.4 s](auto-24.png) · [0.8 s](auto-48.png) · [1.2 s](auto-72.png) |
| Return to street | [Fixed exposure](manual-0.png) | [Return](auto-112.png) · [2.17 s](auto-130.png) · [2.67 s](auto-160.png) |
| Showcase treasure chest | [Fixed exposure](product-before.png) | [Compiled product studio preset](product-after.png) |

Memory includes refraction, reflection, IBL and shadow reserves along with the live post attachments for `portrait_subject`. The mobile camera allocation covers exposure.

| Tier | Viewport | Resolved HDR | Camera targets | Targets and reserves | Limit |
| --- | --- | --- | ---: | ---: | ---: |
| ultra | 1920×1080 | 1553×873 | 10.3265 MiB | 255.86 MiB | 256 MiB |
| ultra | 2560×1440 | 1553×873 | 10.3265 MiB | 255.86 MiB | 256 MiB |
| high | 1920×1080 | 984×553 | 4.1446 MiB | 159.88 MiB | 160 MiB |
| high | 2560×1440 | 984×553 | 4.1446 MiB | 159.88 MiB | 160 MiB |
| balanced | 1920×1080 | 1538×865 | 2.5316 MiB | 95.89 MiB | 96 MiB |
| balanced | 2560×1440 | 1538×865 | 2.5316 MiB | 95.89 MiB | 96 MiB |
| mobile | 1920×1080 | 1440×810 | 0.0003 MiB | 44.39 MiB | 48 MiB |
| mobile | 2560×1440 | 1531×861 | 0.0003 MiB | 47.95 MiB | 48 MiB |
