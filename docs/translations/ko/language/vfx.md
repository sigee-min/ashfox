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
  - `: flash` — `radius = 12u;`로 카메라를 향하는 사각형의 반너비를 지정합니다. 지면 파동은 별도의 `ring` 요소로 만듭니다. `ring`에 `refraction = 5;`를 추가하면 파동의 가장자리를 따라 현재 장면이 화면에서 최대 5픽셀까지 굴절됩니다. 0보다 크고 8 이하인 값을 사용합니다. 엔진의 기본 후처리는 겹치는 파동을 최대 4개까지 처리하며 깊이 정보가 없으면 굴절을 생략합니다.
  - `: ring` — `radius = inner..outer;`, `segments`, `bevel`, `ripple_amp`, `ripple_freq`
  - `: beam` — `from = (x, y, z);`, `to = (x, y, z);`, `width`, `style = column | lightning;`, `jagged`, `forks`, `fork_depth`, `seed`
  - `: dome` — `shape = hemisphere | sphere | cone | torus;`, `radius`, `inner_radius`, `height`, `subdiv = 1 | 2;`
- **텍스처 (`texture <name>`)**: 이름은 `resource <name> : texture { ... }` 레코드입니다. 접두어 없는 이름은 작성한 파일에서 먼저 찾고 그다음 표준 텍스처(`slash_streak`, `radial_flare`, `starburst`, `ring_wave`, `magic_circle`, `stylized_smoke`)에서 찾습니다. `alias.name`은 `import`를 따릅니다. 텍스처 블록이 없는 요소는 자기 프리미티브와 같은 이름의 레코드를 사용합니다. 사용하는 쪽에서는 `size = (width, height)`, `seed`, `tint`와 레코드의 params를 지정합니다. 레코드는 선택적 `params { ... }` 블록, `u`, `v`, `pi`와 앞선 단계를 읽는 텍셀 단위 단계, 그리고 `color`와 `alpha`로 이루어지며, `resource <name> : <texture> { params { ... } }`는 변형입니다. 스칼라 연산은 사칙 연산, 비교, `select`, `abs`, `min`, `max`, `clamp`, `pow`, `exp`, `sin`, `cos`, `atan2`, `hypot`, `smoothstep`, `quantize`, `noise`, `fbm`(최대 8 옥타브)이며 `color`는 팔레트 역할, `mix` 또는 `select`입니다. 레코드 하나는 연산 512개로 제한되고, 유한하지 않은 결과는 텍셀 위치를 알려 주는 진단이 됩니다.
- **실시간 침식 (`dissolve <mode>`)**: `voronoi`, `simplex`, `directional_wipe`, `radial_noise` (`edge_width`, `edge_glow = core | mid | edge | smoke;`, `direction`, `seed`). 텍셀 격자에서 노이즈를 이동하며 HDR 경계와 프레넬 림을 계산합니다. 플립북 프레임 수와 무관합니다.

## 입자 방출기 (`emitter <id> : voxel_burst`)

`emitter` 내부(`time`은 방출 구간: `count`개 중 `i`번째 파티클은 `start..end`를 균등 분할한 `i`번째 구간에서 시드 지터로 태어나 구간 전체에 걸쳐 연속 방출되며, `start..start`는 단일 버스트. 구간은 `0..duration` 안에 있어야 하며 벗어나면 빌드가 거부. 각 파티클은 작성한 `life`를 그대로 살고 `size_over_life`/`color_over_life`도 그 수명을 따름: `loop = once`에서는 클립 끝을 넘는 수명이 끝에서 잘리고, `loop = loop`에서는 넘친 부분이 `t = 0`으로 이어져 이음매가 끊이지 않음(반복 이미터의 최대 `life`는 `duration` 이하). `size_over_life`는 선형 스케일 트랙으로 `.glb`에 그대로 보존): `time = <start>..<end>;`, `seed`, `count`, `shape` (`point`, `cone(angle, radius)`, `sphere(radius)`, `ring(radius[, inner])`, `box(x, y, z)`, `arc(sweep, radius)`; 각도는 `deg`, 길이는 `u`를 쓰며 생략한 인수는 이름만 쓴 형태와 같은 기본값을 씁니다), `particle = voxel_cube | chip | shard | puff | cross_card;`, `speed = min..max;`, `life = min..max;`, `gravity`, `drag`, `turbulence = curl(freq, amp);`, `vortex { axis; at; strength; radial_pull; }`, `ground { at; bounce; friction; }`, `size_over_life`, `color_over_life`, `velocity_stretch`, `spin_speed`, `blend = additive | blend;`.

끝이 가늘어지는 파편에는 `particle = chip;`을, 블록 조각에는 `particle = voxel_cube;`을 사용합니다. 둘 다 3D 회전 트랙을 따릅니다. 이미터 안에 `texture timber_grain { seed = 151; }` 또는 `texture stone_grit {}`을 넣으면 효과 팔레트로 팩 텍스처를 그립니다. 수명에 따른 색이 이 텍셀에 곱해집니다. `ground` 블록을 넣으면 조각이 한 번 튕긴 뒤 멈추며 크기 곡선은 계속 적용됩니다.

정육면체나 파편을 한 번에 방출하는 효과에 `secondary = collision(2);`를 지정하면 각 입자가 설정한 지면에 처음 닿을 때 작은 조각 2개가 튀어나옵니다. 부모 입자의 수명이 끝날 때 조각을 방출하려면 `secondary = death(2);`를 사용합니다. 자식 입자 수는 1~8개로 지정합니다. 자식 입자는 부모의 재질을 물려받고 크기와 수명은 부모의 절반이며, 다시 입자를 방출할 수 없습니다. 입자 예산에는 방출될 수 있는 자식 입자 수를 모두 포함합니다. 클립이 끝나면 남은 움직임도 중단됩니다. Bedrock으로 내보낼 때는 경고를 표시하고 2차 방출을 생략합니다.

`puff`는 수명에 따라 부드러운 네 프레임을 섞습니다. `shard`와 `cross_card`도 카메라를 향합니다. 가까이에서 볼 때는 `frame_size = 128;`로 설정합니다. 이미터마다 64부터 128까지의 정수를 쓰며 기본값은 64입니다. 각 연기 프레임의 네 변에는 한 텍셀씩 여백이 있어 2×2 시트에 `4 × (2 × (frame_size + 2))²`바이트가 필요합니다.

작성 워크플로·플립북 캡처·전달 규칙은 [스타일라이즈드 VFX 제작과 검토](../guides/vfx.md)를 참고하세요.

## 충돌 반응

`game_assets` 팩에 `"impacts": "combat/hits"`를 지정하면 `combat` 패키지에 선언한
`./hits` 모듈을 사용합니다. 같은 팩의 `assets`에 `sfx.tap`을 사운드 ID로,
`fx.spark`를 VFX ID로 연결합니다. 무기와 표면 키는 호스트가 전달합니다.

```ashfox impacts
ashfox 1 module hits {
  budget { impact = 4; }
  layer tap {
    sound = "sfx.tap"; category = Impact; gain = 0.6; pitch = -10cents;
    cooldown_ticks = 2; priority = 1; concurrency = 2;
  }
  response quiet { sounds = silent; }
  response knock { sounds = [tap]; }
  response spark {
    sounds = [tap]; effect = "fx.spark"; hitstop_ticks = 2;
    flash = ((1, 0.6, 0.2), 50, 2); shake = (0.2, 3);
  }
  impact blade { surface = stone; speeds_mps = [(0..2, quiet, knock), (2..6, knock, spark)]; }
  impact blade { surface = wood; speeds_mps = [(0..6, quiet, knock)]; }
}
```

각 튜플에는 속도 구간(m/s)과 양 끝의 반응을 적습니다. 이웃한 구간은 같은 속도와
반응에서 만나야 합니다. 범위를 벗어나면 가장 가까운 끝점의 값을 사용합니다.
게인은 선형으로 섞고 이펙트, 섬광(선형 RGB, 루멘, 틱), 히트스톱, 흔들림(진폭, 틱)은
더 가까운 끝점에서 가져옵니다. 거리가 같으면 높은 속도를 선택합니다.
예를 들어 칼이 4 m/s로 돌에 부딪히면 불꽃이 튀지만 나무에서는 불꽃이 튀지 않습니다.

의도적으로 소리를 내지 않으려면 `silent`를 씁니다. 레이어는 재생 순서대로 나열하고
범주별로(`sfx`, `impact`, `foley`, `ui`, `ambience`) 양 끝의 레이어를 함께 재생할 수
있도록 예산을 정합니다. 레이어에 `variant = "name";`을 쓰면 해당 변형으로 고정하고
생략하면 시드에 따라 선택합니다. 다른 모듈에서 내보낸 레이어나 반응은 모듈을
가져온 뒤 `alias.name`으로 참조합니다. 행에 `socket = ("model.hero", "tip");`을
쓰면 팩을 만들 때 해당 모델에 소켓이 있는지 검사합니다. 부착 위치는 이벤트가 전달합니다.

Three.js에서는 `await runtime.loadImpacts()`로 표를 읽습니다. Bevy에서는 팩의
`manifest.json` 경로로 `ImpactMatrix`를 요청합니다. 카탈로그만 읽을 때는 표와
참조된 미디어를 불러오지 않습니다.

### 발소리

루트 충격 모듈에 발소리 정책을 하나 추가합니다. 표준 팩의 설정은
`footsteps footstep { water = shallow_water; reach_m = 0.065; intensity = 0.72; seed = 77; slack_ticks = 4; }`입니다.
`footsteps` 다음 이름으로 같은 표에서 동작을 선택합니다. 물에 해당하는 키와 소리를 낼
표면마다 행을 작성합니다. 지형 레이어 번호는 따옴표로 감싼 십진수로 적습니다.
예를 들어 코르크 바닥은 위의 반응을 이용해
`impact footstep { surface = cork; speeds_mps = [(0..2, quiet, knock)]; }`로 지정할 수 있습니다.
걷기 반응에는 히트스톱과 화면 흔들림을 넣지 마세요.

액터의 발 앵커에 소리가 연결된 Footstep 지점을 사용하세요. 이벤트 전용 지점은 소리가
나지 않습니다. Three.js에서는 직접 관리하는 충돌 데이터를 월드에 전달하고 런타임을
갱신합니다. Bevy에서는 고정 스텝 액터를 쓰고 `SpatialWorld`를 쿼리 예산과 함께 등록합니다.

{{source-code:1}}

`ground`는 호스트가 `frame()`으로 갱신하고 직접 해제하는 `SpatialWorld`입니다. 액터 자신의
충돌체는 `actor.root.uuid`로 등록해야 발 검사에서 제외됩니다. 발이 닿는 시점마다 앵커 위아래의
허용 거리 안에 받침면이 있는지 확인합니다. 그 위에 물이 있으면 물 행을 선택합니다.
속도는 접촉 지점의 받침면을 기준으로 한 루트의 초당 이동량입니다. 시드는 Three.js에서
클립 시각에 따라, Bevy에서 고정 틱에 따라 바뀝니다.

Three.js는 두 갱신 사이의 이동량을 잽니다. 탐색, 정지, 부모 변경 뒤에는 새로 재기
시작합니다. 순간 이동한 뒤에는 `actor.update(0)`을 호출해 그 거리가 이동량에 포함되지
않게 하세요.

Three.js의 `runtime.impacts.onFootstep`은 `contact`, `silent`, `airborne`, `unbound`, `unknown`을
보고합니다. Bevy에서는 확인된 접촉은 `Add<PlayImpact>`로 관찰하고 재생 시 `ImpactPlayback.silent`로 무음 여부를 확인합니다. 공중에 뜬 발,
누락된 행, 불완전한 충돌 데이터는 `FootstepMiss`로 관찰합니다. 별도 사운드 바인딩은 필요 없습니다.

### 한 번의 타격 재생하기

준비 단계에서 반응 표를 읽습니다. UI에서 소비한 입력을 제외하고 전투 판정이 끝난 뒤
확정된 타격만 전달합니다. 타격이 없어도 고정 스텝마다 이벤트 시계를 갱신합니다.
Three.js의 시계는 `runtime.impacts.advance`를 처음 호출할 때까지 `runtime.update`를 따라 초당 120틱으로 움직입니다.
표준 물리 반응은 초당 120틱을 기준으로 합니다. 중간 타격은 42~58ms, 강한 타격은
75~90ms 동안 동작을 멈추며 약한 타격은 멈추지 않습니다. 표가 없으면 타격을 건너뜁니다.
즉시 재생하려면 주변 미디어를 미리 불러 두세요. 마지막 허용 틱까지 시작하지 못한
출력은 만료됩니다.

Three.js에서는 조명을 위해 불러온 월드를 전달합니다. 조준을 계산한 뒤 매번 새로 구한
카메라 자세를 사용합니다. 충격이 끝날 때까지 핸들을 보관하고 스텝마다 값을 읽습니다.

{{source-code:2}}

한 타격에는 바인딩한 포인트와 직접 호출 중 하나만 사용합니다. 바인딩한 포인트는
기본 큐 재생을 대신하고 같은 중지 핸들을 `runtime.feedback.onPlay`에 전달합니다.
취소할 때는 `hit.stop()`을, 세대가 끝나면 `runtime.impacts.release('sword', 1)`을
호출합니다. 늦게 도착한 출력은 `hit.late`에 표시됩니다. 부착 대상을 따라가려면
해석한 오브젝트를 세 번째 인수로 전달합니다.

Bevy에서는 같은 매니페스트로 `AshfoxEffects`와 선택 사항인 `audio::AshfoxSounds`를
등록합니다. 룩 카메라에 `AshfoxImpactLights`를 추가하고 불러온 핸들을
`Impacts.matrix`에 지정합니다. 고정 스텝의 디스패치 단계에 타격을 제출하고
Update에서 전달이 끝나면 `ImpactPlayback`를 읽습니다. 반환된 엔티티를 제거하면 취소됩니다.
늦게 도착한 레이어는 `ImpactExpired`로 확인합니다.

{{source-code:3}}

포즈 기반 타격은 `Impacts.bindings`의 `(CueKind::Sound, "contact".into())`에
등록합니다. `examples/combat/mod.rs`의 `sample_impact(playback, tick as f64, true, 0.7, reduced_motion)`으로 참여자의
시간 배율과 카메라 로컬 XY 오프셋(m)을 구합니다. 오프셋을 카메라 방향으로 회전해
새로 계산한 뷰 위치에 더합니다. 충격이 겹치면 가장 강한 값만 한 번 적용합니다.
투영, 조준, 오디오, 이펙트, 네트워크, 고정 시계는 그대로 유지합니다.
