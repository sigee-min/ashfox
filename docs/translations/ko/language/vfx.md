# VFX 문법 레퍼런스

네이티브 VFX 파일은 `ashfox 1` 헤더 뒤에 `vfx <name> { ... }` 또는 공유 팔레트·텍스처 `module <name> { ... }`를 선언합니다.

모든 VFX 블록의 키 집합은 닫혀 있습니다. 알 수 없거나 중복된 키, 알 수 없는 열거값(blend, loop, primitive, dissolve, shape, particle, easing), 알 수 없는 텍스처 이름, 알파 `#rrggbbaa` 팔레트 색은 컴파일 진단입니다. 팔레트 색은 불투명 `#rrggbb`이며 투명도는 `alpha` 곡선으로 표현합니다. 곡선 이징은 `linear`, `ease_in`, `ease_out`, `ease_in_out`, `snap`입니다.

## 루트 계약

| 선언 / 필드 | 계약 |
| --- | --- |
| `duration` | 이펙트 길이(초 단위, 예: `0.65s`) |
| `fps` | 정수 재생 샘플 레이트 |
| `loop` | `once` 또는 `loop` |
| `palette` | 팔레트 참조(`pal.Name`) 또는 인라인 `palette { core = #...; mid = #...; edge = #...; smoke = #...; }` |
| `import` | 공유 팔레트 모듈(`import "../module/palettes.ashfox" as pal;`) |
| `preview` | 이름 있는 캡처 뷰(`time`, `sheet = flipbook`, `background = dark | studio | transparent`, `size = (width, height)`) |
| `element <id> : <primitive>` | 절차적 지오메트리 요소(`slash_arc`, `ribbon`, `ring`, `beam`, `dome`) |
| `emitter <id> : voxel_burst` | 결정적 입자 시뮬레이션 방출기 |

`element`와 `emitter` 모두 `emissive`와 `emissive_over_life`를 지원합니다. 두 값의 기본값은 각각 1입니다. SDK는 블룸 적용 전에 선형 RGB에 두 값을 곱하고 알파는 그대로 유지합니다. 0 이상의 유한한 값을 사용하세요. 예를 들어 `emissive = 4; emissive_over_life = 1 -> 0.25 -> 0;`은 원래 밝기의 4배로 시작해 요소 또는 개별 입자의 수명이 절반 지났을 때 원래 밝기에 도달한 뒤 검은색으로 페이드합니다. 요소를 투명하게 만들려면 `alpha`를 조절하세요.

## 지오메트리 요소 (`element <id> : <primitive>`)

`element` 공통 속성: `time = <start>..<end>;`, `blend = additive | blend;`, `texture <name> { ... }`, `dissolve <mode> { ... }`, `at`, `rotate`, `spin`, `scale`, `alpha`, `color = core | mid | edge | smoke;`.

- **프리미티브**:
  - `: slash_arc` — `radius = inner..outer;`, `arc = startDeg..endDeg;`, `pitch`, `segments`, `tip_taper`, `crossed`
  - `: ribbon` — `points = [(x, y, z), ...];`, `width_start`, `width_end`, `profile = crossed | tube;`
  - `: ring` — `radius = inner..outer;`, `segments`, `bevel`, `ripple_amp`, `ripple_freq`
  - `: beam` — `from = (x, y, z);`, `to = (x, y, z);`, `width`, `style = column | lightning;`, `jagged`, `forks`, `fork_depth`, `seed`
  - `: dome` — `shape = hemisphere | sphere | cone | torus;`, `radius`, `inner_radius`, `height`, `subdiv = 1 | 2;`
- **텍스처 (`texture <name>`)**: 이름은 `resource <name> : texture { ... }` 레코드입니다. 접두어 없는 이름은 작성한 파일에서 먼저 찾고 그다음 표준 텍스처(`slash_streak`, `radial_flare`, `starburst`, `ring_wave`, `magic_circle`, `stylized_smoke`)에서 찾습니다. `alias.name`은 `import`를 따릅니다. 텍스처 블록이 없는 요소는 자기 프리미티브와 같은 이름의 레코드를 사용합니다. 사용하는 쪽에서는 `size = (width, height)`, `seed`, `tint`와 레코드의 params를 지정합니다. 레코드는 선택적 `params { ... }` 블록, `u`, `v`, `pi`와 앞선 단계를 읽는 텍셀 단위 단계, 그리고 `color`와 `alpha`로 이루어지며, `resource <name> : <texture> { params { ... } }`는 변형입니다. 스칼라 연산은 사칙 연산, 비교, `select`, `abs`, `min`, `max`, `clamp`, `pow`, `exp`, `sin`, `cos`, `atan2`, `hypot`, `smoothstep`, `quantize`, `noise`, `fbm`(최대 8 옥타브)이며 `color`는 팔레트 역할, `mix` 또는 `select`입니다. 레코드 하나는 연산 512개로 제한되고, 유한하지 않은 결과는 텍셀 위치를 알려 주는 진단이 됩니다.
- **디졸브 스트립 (`dissolve <mode>`)**: `voronoi`, `simplex`, `directional_wipe`, `radial_noise` (`frames`, `edge_width`, `edge_glow = core | mid | edge | smoke;`, `direction`, `seed`).

## 입자 방출기 (`emitter <id> : voxel_burst`)

`emitter` 내부(`time`은 방출 구간: `count`개 중 `i`번째 파티클은 `start..end`를 균등 분할한 `i`번째 구간에서 시드 지터로 태어나 구간 전체에 걸쳐 연속 방출되며, `start..start`는 단일 버스트. 구간은 `0..duration` 안에 있어야 하며 벗어나면 빌드가 거부. 각 파티클은 작성한 `life`를 그대로 살고 `size_over_life`/`color_over_life`도 그 수명을 따름: `loop = once`에서는 클립 끝을 넘는 수명이 끝에서 잘리고, `loop = loop`에서는 넘친 부분이 `t = 0`으로 이어져 이음매가 끊이지 않음(반복 이미터의 최대 `life`는 `duration` 이하). `size_over_life`는 선형 스케일 트랙으로 `.glb`에 그대로 보존): `time = <start>..<end>;`, `seed`, `count`, `shape` (`point`, `cone(angle, radius)`, `sphere(radius)`, `ring(radius[, inner])`, `box(x, y, z)`, `arc(sweep, radius)`; 각도는 `deg`, 길이는 `u`를 쓰며 생략한 인수는 이름만 쓴 형태와 같은 기본값을 씁니다), `particle = voxel_cube | shard | puff | cross_card;`, `speed = min..max;`, `life = min..max;`, `gravity`, `drag`, `turbulence = curl(freq, amp);`, `vortex { axis; at; strength; radial_pull; }`, `ground { at; bounce; friction; }`, `size_over_life`, `color_over_life`, `velocity_stretch`, `spin_speed`, `blend = additive | blend;`.

작성 워크플로·플립북 캡처·전달 규칙은 [스타일라이즈드 VFX 제작과 검토](../guides/vfx.md)를 참고하세요.
