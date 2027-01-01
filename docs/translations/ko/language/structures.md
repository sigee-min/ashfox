# 구조물(Structure) 문법

구조물은 `.ashfox` 원본으로 매개변수형 건축물과 가구가 배치된 실내를 정의합니다.
하나의 `structure` 원본으로 Minecraft Java Edition 구조물 템플릿(`.nbt`, `/place template`용), 알베도 색조·하늘 가시도·복셀 AO만 `COLOR_0`에 담고(빛은 굽지 않으며 컴파일된 광원 정보로 엔진이 조명) 커스텀 `.ashfox` 소품을 인스턴싱한 `1 block = 1.0m` GLB 메시, 그리고 게임 엔진과 `game_assets` 팩에서 소비하는 `.structure.json`(`PlayableStructureMeta`) 런타임 메타데이터를 함께 생성합니다.

## 단위와 헤더

공용 `ashfox 1` 헤더 아래 진입점 `structure` 또는 재사용 `module`을 선언합니다.

| 단위                 | 역할                               | 허용 선언                                                                                                                                                                                                                     |
| -------------------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `structure id { … }` | 빌드 가능한 건축물 진입점          | `import`, `traits`, `density`, `seed`, `enclosure`, `size`, `origin_y`, `params`, `outputs`, `preview`, `palette`, `prefab`, `floor`, `staircase`, `roof`, `weathering`, `anchor`, `volume`, `zone`, `target`, 복셀 연산 |
| `module id { … }`    | 공용 프리팹·스키마·가구 라이브러리 | `import`, `palette`, `export schema`, `export prefab`, `prefab`                                                                                                                                                               |

- 필요하면 구조물마다 [배치 특성](model.md#placement-traits)을 한 번 선언합니다.

- `density = 1 | 2;`: 절차적 멀티타일 텍스처 해상도(`1`이면 `16px`, `2`이면 `32px`, 기본값 `2`).
- `seed = 101;`: `mix(...)` 팔레트, 풍화, 표면 입자에 쓰이는 결정론적 PRNG 시드.
- `size = (9b, 13b, 9b);`: 지하 공간을 포함해 각 축이 `32767b` 이하인 양의 정수 크기입니다. 브릭 주소는 부호 없는 32비트 정수 범위에 들어야 합니다. 컴파일러는 펼친 연산 수, 셀 처리량, 메모리 사용량과 출력 바이트 수를 제한합니다. 빈 공간에는 복셀 페이지를 할당하지 않습니다.
- `outputs { java_structure data_version = 3955; }`: `.nbt`에 기록할 Minecraft Java DataVersion입니다(기본값 `3955`, Minecraft 1.21). 구조물마다 한 번만 선언할 수 있습니다.
- `enclosure = enclosed;`가 기본값입니다. 실내 공간과 지붕, 외벽의 누수 및 동선을 검사합니다. 지붕 없는 승강장이나 다리는 `enclosure = open;`을 사용합니다. 방이나 지붕이 없어도 되지만 안뜰을 제외한 방은 계속 밀폐 상태를 검사합니다. 나무와 모듈에는 이 항목을 선언할 수 없습니다.
- 개방형 구조물은 지면에서 이어지는 한 덩어리여야 하며, 발판과 두 블록 높이의 여유 공간이 있는 칸이 6개 이상 필요합니다. 모든 층과 출입구(`std.entry` 포함)가 하나의 경로로 이어져야 합니다. 한 번에 오르는 높이는 최대 반 블록입니다. `check`의 `open_access`와 `playable_circulation`에서 결과를 확인하고 내보낸 `.structure.json`의 `navigation`에서 칸 수와 층 높이를 확인하세요.
- 개방형 구조물에서는 지면 진입로부터 각 보행 구역까지 이름이 있는 `floor` 안에 `room`으로 표시하세요. 예를 들어 `floor upper { at = 1b; height = 3b; room deck { kind = courtyard; from = (3b, 0b); size = (6b, 3b); floor = wood; } }`는 팔레트 키 `wood`로 야외 데크를 만듭니다. 방의 평면 범위와 층의 `at` 값으로 바닥 위치가 결정됩니다. 층 사이는 `staircase`로 연결하세요. 발판이 있는 방 바닥과 계단의 디딤판, 계단참, 양쪽 접근 구역, 사다리, 출입구를 모두 오갈 수 있어야 합니다. 차양과 난간, 덮개돌은 계속 이동을 막지만 윗면을 바닥으로 지정하지 않으면 그 위까지 갈 필요는 없습니다. 방을 지정하지 않으면 출입구 앵커가 있어도 설 수 있는 모든 표면을 검사합니다.
- `origin_y = -2;`: 지면 아래 그리드 바닥을 정하는 정수 `-32767b..0b`. 작성 좌표 `y = origin_y`가 그리드 바닥이 되므로 묻힌 뿌리와 지하실은 `y = 0` 아래에 놓입니다(음수 `y` 층은 바닥을 더 낮춥니다).
- `params { w = 13; half = floor(w / 2); }`: 스칼라 식과 `(x, z)` / `(x, y, z)` 좌표에서 쓰는 매개변수와 수학 함수(`floor`, `ceil`, `round`, `min`, `max`, `abs`, `clamp`).
- 좌표 `(x, y, z)`는 `0`부터 시작하는 복셀 격자이며 `+y`가 위쪽, `-z`가 북쪽(`forward = north`)입니다.

### 구조물 태그

`traits { tags = [workshop, forge]; activities = [smithing]; }`처럼 태그와 활동을 선언합니다. `structure_audit` 레코드의 태그 조건으로 대지, 마당, 감사 방법을 선택합니다. 일치하는 규칙이 없으면 지정한 위치에만 건물을 배치합니다.

### 나무 구조물

`traits { tags = [tree]; }`는 가늘어지는 서브복셀 나무 구조물입니다. 살아 있는 나무의 `limb`와 `canopy` 연산은 연속 중심선, 양의 반지름 테이퍼, 부모-자식 가지 연결(`root`, `trunk`, `bough`, `branch`, `twig`), 가지에 부착된 수관 로브를 담은 하나의 결정적 `TreeHierarchy`로 컴파일됩니다. 블록 래스터화는 Minecraft `.nbt` 내보내기 내부에서만 수행되며 실시간 렌더링으로 되돌아가지 않습니다. 나무는 건물 프로필 대신 `tree` 감사 프로필을 쓰므로 빈 벽·박공, 외피, 실내, 방수, 파사드 검사는 실행하지 않습니다. 하드 게이트는 `visible_geometry`, `tree_grounded`(`origin_y`로 뿌리를 아래에 묻어도 작성 좌표 지면 `y = 0`에 닿는 수피), `tree_trunk_mass`, `tree_canopy`(`deadwood_log`만 쓴 고사목만 잎 없이 허용), `tree_species_states`(수종 수피 원목, 수종 잎, `vine`만 허용), `tree_connected`(모든 가지가 지면 뿌리로 이어지고 모든 수관 로브가 연결된 가지에 지지됨)입니다. `architecture` 축은 양의 테이퍼, 1m 미만 잔가지를 포함한 다단 분기, 키를 채점하고, `craft` 축은 수관·가지 부착과 가늘어지는 실루엣 비율을 채점합니다.

수종 수피 원목은 `oak_log`, `spruce_log`, `dark_oak_log`, `birch_log`, `palm_log`, `pine_log`, `willow_log`, `cherry_log`, `deadwood_log`입니다. 컷아웃 잎은 모든 잎 수종(`oak`, `birch`, `conifer`, `palm`, `shrub`, `berry`, `willow`, `sakura`, `maple_autumn`, `spruce_snow`, `larch_gold`, `linden_urban`, `cypress`, `acacia`, `moss_vine`, `ginkgo_gold`)의 `<species>_leaves`와 `spruce_leaves`입니다. 기본 Java `.nbt` 출력은 계층을 래스터화해 Ashfox 전용 수종을 가장 가까운 바닐라 블록으로 기록하며(예: `willow_log`는 `minecraft:mangrove_log`, `palm_leaves`는 `minecraft:jungle_leaves`) 작성된 비나무 블록과 파낸·보호된 공기 셀을 그대로 보존합니다.

구조물 자체의 각 `export design`은 변형입니다. 필드(가져온 `alias.Design.field` 값 포함)가 같은 이름의 params를 덮어쓰고 파생 params는 순서대로 다시 계산됩니다. 워크스페이스 컴파일은 각 디자인(예: `young`, `mature` 성장 단계)을 `variants.<design>` 아래 별도의 결정적 구조물 산출물로 제공합니다.

표준 나무 수종은 `std/asset/tree/<species>`(가로수는 `std/asset/street/urban_street_tree`)에 정의됩니다. 가로수 등급(`urban_street_tree`)은 1.4m 그레이트 구덩이 안에 곧은 줄기를 세우며 높이 6.2~7.5m, 수관 폭 3~4m, 최소 통과 높이 2.4m입니다. 마당 등급(`orchard_tree`, `blossom_maple`)은 높이 5~8m, 수관 폭 최대 6m, 최소 통과 높이 2.2m입니다. 숲 등급 수종은 더 큰 개별 크기 범위와 경사면에 밀착하는 버팀뿌리를 유지합니다. `alpine_larch`, `blossom_maple`, `savanna_cypress`, `urban_street_tree`처럼 디자인에 따라 수피·잎·수관 형태가 바뀌는 나무는 각 형태의 연산을 `repeat`으로 묶고 디자인에서 `count`를 정합니다(`1`은 선택 형태를 실행, `0`은 깔끔하게 생략).

{{source-code:0}}

### 월드 소품

`traits { tags = [prop]; }` 구조물에는 월드에 배치할 소품의 블록 격자를 작성합니다. 월드 임포트와 배치 방법은 [월드 소품과 키트](worlds.md#world-props-and-kits)를 참고하세요.

## 팔레트, 재질 믹스, 커스텀 모델 결합

`palette { … }` 안에서 블록 참조, 가중치 기반 `mix(...)` 팔레트, 커스텀 `.ashfox` 소품을 선언합니다.

{{source-code:1}}

- 블록의 팔레트 키나 가져온 레코드 이름을 사용합니다. 예를 들어 `import "std/structure/block/shapes" as shapes;`를 선언하면 `shapes.block_oak_stairs(facing = east)`를 쓸 수 있습니다. 블록 형태에 맞는 속성만 허용하며, 따옴표로 묶은 블록 ID는 오류와 함께 수정안을 표시합니다. 솔버가 모서리 계단(`inner_left|inner_right|outer_left|outer_right`)과 울타리·담장·유리판 연결(`north|east|south|west`)을 자동 계산하며 `std.entry`, `std.road`, `std.wall_join` `anchor` 커넥터를 `.nbt` `minecraft:jigsaw` 블록 엔티티로 기록합니다.
- 각 속성 키는 블록 상태마다 한 번만 쓸 수 있습니다. 믹스 항목과 에셋 폴백에도 같은 규칙이 적용됩니다.
- `key = alias.Design.field;`는 가져온 `export design` 문자열 필드에서 블록 상태를 가져옵니다(예: `"std/structure/tree/palette"`).
- `mix(stone_bricks * 70%, cobblestone * 30%)`는 구조물 시드로 블록마다 한 번씩 재질을 뽑습니다. 가중치는 비율이나 백분율로 지정합니다. 정육면체마다 한 번씩 뽑으려면 `mix(3b, stone_bricks * 70%, cobblestone * 30%)`처럼 첫 인수에 양의 정수 블록 길이를 씁니다. 기본값은 `1b`입니다. 각 구조물 좌표축에서 길이의 배수가 경계이므로 길이가 `3b`이면 `-3`부터 `-1`까지 한 구간이고 `0`부터 다음 구간이 시작됩니다.
- `asset(alias, fallback)`은 GLB·`render` 미리보기에서는 import한 커스텀 `.ashfox` 모델(`model Name { … }`)을 인스턴싱 배치하고 `.nbt`에서는 지정한 Minecraft 폴백 상태로 기록합니다.
- 블록 이름은 닫힌 구조물 블록 카탈로그에 있어야 합니다. 그 밖의 이름은 `mix` 항목과 `asset` 폴백을 포함해 모두 `structure.unknown-block` 진단과 가장 가까운 이름 제안으로 실패하며, Ashfox는 대체 블록을 추측하지 않습니다.

### 팔레트 키별 충돌

`palette`와 같은 범위에 바꿀 키마다 `collision` 블록을 하나 둡니다. `mix`의 모든 결과를 포함해 해당 키를 쓰는 모든 곳에 적용됩니다. 예외가 필요하면 같은 재질에 다른 키를 지정하세요. 없거나 중복되거나 모호한 대상은 오류입니다.

```text
palette { trim = stone_bricks; wall = stone_bricks; }
collision trim { mode = exclude; }
collision wall {
  mode = proxy;
  box { from = (0b, 0b, 0b); to = (1b, 0.5b, 1b); }
}
```

생략하면 기본 충돌체를 유지합니다. `exclude`는 상자 없이 쓰며 셀은 그대로 보입니다. `proxy`는 하나 이상의 상자로 충돌체를 대체합니다. 회전 전 셀의 최소 모서리 또는 장착한 에셋의 배치 원점에서 `b` 단위로 측정합니다. 끝점은 기하학적 경계이므로 `0b`부터 `1b`까지가 한 블록입니다. 좌표는 유한해야 하고 세 축 모두 길이가 양수여야 합니다. 장착된 에셋의 충돌체를 바꿔도 가져온 모델은 그대로입니다. 물리 판정, 스윕, 경로 탐색과 편집은 컴파일된 형상을 사용합니다.

## 시맨틱 레이아웃과 건축 연산

`prefab Name { … }`(모듈에서는 `export prefab Name { … }`)와 `structure` 최상위에서 `{ key = value; }` 블록으로 건축을 구성합니다.

층의 `jetty`는 변환이 적용된 프리팹 배치로 추가한 방을 포함한 전체 방 영역의 바깥쪽 가장자리를 확장합니다.

| 연산                                                                                                                                                     | 동작                                                                                                                                                                                               |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `floor name { at = 0b; height = 4b; [jetty = 1b;] … }`                                                                                                    | 한 층(`height >= 3b`) 단위로 방과 파사드 범위 지정 및 선택적 목재 `jetty` 돌출(`0b..2b`)                                                                                                           |
| `room id { from = (x, z); size = (w, d); kind = …; floor = k; wall = k; … }`                                                                             | 시맨틱 방 선언(`living`, `tavern`, `bedroom` 또는 사용자 정의 역할 식별자)                                                                                                                         |
| `facade <targets> { door { … } window { … } arch { … } bay_window { … } arcade { … } }`                                                                  | 문(`porch { … }` 포함), 덧창 창문, `bay_window`, `arcade`, 아치 배치                                                                                                                               |
| `staircase { in_room = r; style = straight\|l_turn\|u_turn\|spiral; at = (x, z); … }`                                                                    | 최소 머리 공간(`>= 2b`)과 상층 바닥 개구부를 갖춘 계단 생성                                                                                                                                        |
| `roof { on = r; style = gable\|hip\|pyramid\|spire\|flat_parapet\|cantilever\|armored_bulkhead; axis = x\|z; … }`                                        | 처마·트림·도머·굴뚝이 포함된 경사 지붕, `spire` 첨탑, 또는 데크형 지붕(`flat_parapet`, `cantilever`, `armored_bulkhead`) 생성                                                                      |
| `interior { dna { … } architecture { … } … }`                                                                                                            | 장르별 5겹 실내 외피, 볼륨 분할, 소품·천장 조명(`pendant`/`chandelier`)·드레이퍼리·스토리 비네트, 접촉 차폐(AO) 및 `sun_shaft` 힌트                                                                |
| `weathering { ground_moss { … } corner_quoin { … } chimney_soot { … } rust_streak { … } wall_breach { … } shattered_glass { … } vine_overgrowth { … } }` | 시드 기반 바닥 이끼·모서리 굄돌·굴뚝 그을음·금속 녹 얼룩·동선 보존 벽 파손과 잔해·깨진 유리창·외벽 덩굴 풍화 적용                                                                                  |
| `anchor id : std.entry\|std.road\|<schema> { room = r; wall = …; … }`                                                                                    | `.structure.json`, `.hooks.json`, glTF `anchor_*` 빈 노드 및 `.nbt` 지그소·블록 엔티티용 앵커 정의                                                                                                 |
| `zone id [: std.courtyard] { … }`                                                                                                                        | 시맨틱 동선 또는 중정 개방 영역 선언                                                                                                                                                               |
| `for i in start..end { … }`                                                                                                                              | `${i}` 보간과 `(expr)b` 정수 산술을 지원하는 결정론적 컴파일 타임 반복 언롤링(최대 128회, 중첩 깊이 3)                                                                                             |
| `set`, `box`, `hollow`, `walls`, `frame`, `carve`, `repeat`, `mirror`, `place`                                                                           | 저수준 복셀, 반복·대칭, 프리팹 배치                                                                                                                                                                |
| `repeat { axis = y; count = n; [step = 1;] … }`                                                                                                          | 내부 연산을 `step` 블록 간격으로 `count`번 반복. `count`는 `0..64` 범위의 리터럴 또는 파라미터 식이며 `0`이면 아무것도 쓰지 않으므로 0/1 디자인 플래그로 공기 블록 없이 형태 전체를 끌 수 있습니다 |
| `limb { from = …; to = …; [mid = …;] radius = r0; [end_radius = r1;] block = k; }`                                                                       | 연속적으로 가늘어지는 서브복셀 줄기·큰가지·잔가지·뿌리 구간(`radius`, `end_radius`는 `(0, 12]` 양수). 선택한 `mid`를 지나는 곡선으로 부모 가지에 자연스럽게 결합됩니다                                      |
| `canopy { at = …; radii = (rx, ry, rz); block = k; [density = 82;] [hollow = 0;] [droop = 0;] }`                                                     | 시드 기반 가지 부착 수관 로브(`radii`는 `(0, 24]` 양수): `density` % 밀도, `hollow` % 내부 개방도, `droop` 늘어진 길이(m). `.nbt` 내보내기 시에만 블록으로 래스터화됩니다                                  |

계단의 `facing`에는 동서남북 중 한 방향을 지정하며 기본값은 `north`입니다. 이동 후 계단의 시작점은 그리드 안에 있어야 하며, 출구에서는 마지막 계단 바로 위 두 칸이 비어 있어야 합니다. 대칭 배치하면 계단이 꺾이는 방향과 폭이 늘어나는 방향이 반대로 바뀌고 난간의 좌우 위치도 바뀝니다. 파사드의 오프셋을 계산하거나 중앙 정렬을 위해 좌표를 정수로 내릴 때는 배치 전 벽의 로컬 X축 또는 Z축 값이 증가하는 방향을 기준으로 삼습니다. 대칭 배치하면 문 경첩의 좌우가 바뀝니다.

지붕의 `under_eave`와 `battlement`, 굴뚝의 `cap`에는 불리언 리터럴 `true`와 `false`를 사용합니다.

문의 `porch` 안에서 `canopy = timber;`로 기둥 위 덮개에 쓸 팔레트 키를 지정합니다. `canopy`를 생략하면 `floor`를 사용합니다. 아케이드의 인방과 `sill` 재질을 재사용하는 돌출창 덮개를 포함해 수평 인방에는 축이 있는 블록을 벽과 나란히 놓습니다. 북쪽과 남쪽 벽에서는 X축, 동쪽과 서쪽 벽에서는 Z축을 따릅니다.

단독 구조물 메시와 월드 메시 모두 문과 창의 인방에서 위아래 단 사이에 드러나는 면만 표시합니다. 아치형 인방에서는 이맛돌 아래의 모든 칸에 단단한 받침이 있어야 하고 각 칸의 앞쪽 공간이 비어 있어야 합니다. 폭이 짝수이면 가운데 두 칸 모두 이 조건을 충족해야 합니다.

자동으로 생성되는 다락 창은 트림 프로필에 지정된 유리 재질과 렌더 레이어를 사용합니다. SF 스타일의 방에서 띠 조명을 호박색으로 설정하면 박공창의 유리도 호박색으로 빛납니다. 굴뚝 트림은 단독 구조물 메시와 월드 메시 모두에서 덮개 아래에 가려지는 굴뚝 몸체의 끝면을 숨깁니다.

## 실내 건축, 소품 및 조명

각 `interior`에서 `dna`, `architecture`, `lighting`, `sun_shaft` 블록은 종류별로 한 번만 선언할 수 있습니다. 볼륨, 그룹, 소품, 드레이퍼리, 스토리는 여러 번 선언할 수 있습니다.

그룹이 생성한 ID를 포함해 소품 ID는 방 안에서 고유해야 합니다. 서로 다른 방에서는 같은 ID를 사용할 수 있습니다. 스토리의 `on` 값과 정확히 일치하는 소품 ID가 있으면 소품 종류보다 우선합니다.

`room` 블록 내부에 `interior { … }`를 중첩하면 계단/반블록 편법 없이 `1/16` 서브복셀 정밀도의 장르별 실내가 컴파일됩니다. 구조물은 표준 프로필을 이름만으로(`shoji_lattice`), 또는 선언한 모듈을 가져와 `alias.name`으로(`shell.tatami`) 지정합니다.

{{source-code:2}}

직접 만든 팩의 프로필은 항상 `alias.name`으로 지정합니다. 표준 라이브러리에는 파티션 프로필이 없으므로 팩이 모듈에 선언합니다. 여기서는 구조물 옆의 `atelier.ashfox`입니다. `import "./atelier.ashfox" as atelier;`를 추가하면 위의 방에 `partition screen { style = atelier.lattice_screen; on = north; at = 3; doorway_at = 4; doorway_width = 2; }`를 넣을 수 있습니다:

{{source-code:3}}

- `dna { arch = …; [furn = …;] [mood = …;] [organic = 0..1;] }`: 방 스타일과 조명 분위기를 이름으로 지정합니다. 표준 스타일은 `rustic`, `japanese`, `modern`, `scifi`, `gothic`, `desert`, `industrial`, `nordic`이고, 표준 분위기는 `warm_hearth`, `zen_daylight`, `minimal_bright`, `cyber_neon`, `arcane_dusk`, `sunbaked_ochre`입니다. 가져온 팩은 자체 `structure_style`과 분위기 레코드를 추가할 수 있습니다.
- `architecture`: 5겹 실내 쉘(`floor_pattern`, `baseboard`, `wainscot`, `molding`, `ceiling`)을 바꿉니다. 각 값은 해당 레이어의 `interior_profile` 레코드 이름(표준은 이름만, 가져온 팩의 것은 `alias.name`)이거나 `none`입니다. `partition { style = …; }`, `alcove { kind = …; }`, `mezzanine { railing = …; }`, `drapery` 블록의 이름도 같은 방식으로 프로필을 지정합니다. 프로필은 표면 역할을 지정한 1/16블록 단위 상자 목록이며, `baseboard`, `wainscot`, `molding` 프로필은 벽면에서 3/16 안에 머뭅니다.
- `platform`과 `sunken`, `mezzanine`, `open_truss`, `alcove`, `partition`, `wall_line`으로 공간을 나눕니다. 가구와 조명은 가져온 에셋을 `place`의 `asset`에 지정해 배치합니다. `group`에 배치 레코드를 지정하면 기준 가구에 맞춰 주변 소품도 함께 놓입니다.
- 식탁에 조리 도구를 놓으려면 `std/structure/arrangement/surfaces`를 `sets`로, `std/asset/furniture/decor`를 `decor`로 가져옵니다. 식탁의 `place` 블록에 `group = sets.KitchenPrep;`을 추가하면 가져온 소품에서 조리에 쓸 항목을 선택합니다.
- 정본 형상에 따른 여유 공간 판정: 최종 서브복셀 형상이 보행 가능 여부, 머리 공간, 출입구와 창문의 막힘, 좌석과 작업대의 접근 가능 여부를 결정합니다. 창문에 인접한 천장 보는 머리 공간 검사에서 머리 위 구조물로 판정되지만, 창문 개구부 안으로 들어오는 보는 여전히 개구부를 막습니다. 폭이 넓은 좌석과 작업대는 확정된 가구 바닥 면적을 기준으로 도달 가능한 접근 셀을 찾으며, 탁상 스토리는 이를 받치는 작업대의 접근 셀을 사용하며, `on = floor`로 지정한 스토리는 방 바닥을 기준으로 접근 가능 여부를 판정합니다. `stair_at`을 지정한 메자닌에는 도달 가능한 계단 하단이 있어야 하며, 이용 가능한 상부 계단참이나 데크로 이어지는 다른 출입구가 필요합니다. 여유 공간 검증 영수증에는 막힌 개구부·좌석/작업대·계단의 수, 측정된 머리 공간, 도달 가능한 셀 수가 기록됩니다. 바닐라 NBT의 여유 공간은 별도의 증거로 남습니다. 최소 2블록의 머리 공간은 필수 게이트로 유지되며, 이동 품질 점수에는 머리 공간이 3블록 이상인 도달 가능한 셀의 비율(`comfortable_headroom_ratio`)이 반영됩니다.
- 실제 격자 점유: 이동 경로와 소품 배치는 `set`, `box`, `carve` 편집을 포함한 최종 평가된 방 형태, 실제 블록, 바닥 지지를 사용합니다. 명시적으로 배치한(`at`) 소품이 실제 고체 블록과 겹치거나 필요한 지지를 받지 못하면 방, 소품, 충돌 셀을 나타내는 컴파일 오류가 발생합니다. 앵커 기반 소품은 지지된 빈 셀을 탐색하며 적합한 셀이 없으면 배치 불가 진단을 보고합니다. 러그는 바닥 지지가 필요하지만 이동 셀을 막지 않고, 벽과 천장 고정 소품은 대신 고정할 표면이 필요하며 소품 본체가 있는 높이에서만 이동을 방해합니다.
- 표면의 `surface_finish`, `relief_pattern`, `contact_profile`은 같은 모듈이나 가져온 팩에서 선택합니다. 예를 들어 `kit`으로 가져오는 모듈에 `export design satin : surface_finish { roughness = 0.25; }`을 선언하고 표면에 `finish = kit.satin;`을 지정하세요. 패턴에는 `depth = 0.013m;`처럼 깊이를 설정할 수 있습니다. `roughness`와 `relief_depth`는 표면에 직접 설정한 값, 프로필, 텍스처 순으로 적용합니다. 접촉 프로필 이름은 충돌체와 지지 규칙을 식별합니다. 벽에는 `boundary = solid;`, 유리판에 연결되고 맞닿은 면을 숨기는 개구부에는 `transmitting`, 투과성 수관에는 `porous`를 사용하세요.
- 한 구조물에서만 옆으로 뻗을 수 있는 거리를 바꾸려면 구조물 본문에 `support { wood = 32; stone = 9; }`를 넣으세요. 표준 셸을 쓰는 다른 구조물에서는 나무 8블록, 돌 5블록이 그대로 적용됩니다. `support` 블록은 하나만 두고 `support_rule`의 각 접촉 재료에 0~32 사이의 값을 한 번씩만 지정하세요. 0이면 옆으로 뻗을 수 없습니다. 생략한 재료에는 팩의 해당 재료 규칙, 팩 기본값, 0 순으로 적용됩니다. 구조물에 값을 지정해도 팩 규칙끼리 충돌하면 오류가 발생합니다.
- 방을 선언한 구조물에는 하중 규칙이 적용됩니다. 모든 블록은 아래나 옆의 블록을 거쳐 지면까지 이어져야 하며, 팩의 `support_rule`이 재료별로 옆으로 뻗을 수 있는 거리를 정합니다. 빌드는 해당 셀을 마지막으로 바꾼 작업에서 다음 메시지 중 하나와 함께 멈춥니다.
  - `structure.unsupported`: `Nothing carries <block> at (x,y,z)`
  - `structure.stair-blocked`: `Stair <id> is blocked at (x,y,z)`
  - `structure.wall-intrusion`: `A block juts into <room> at (x,y,z)`
  - `structure.blocked-exhaust`: `<prop> has no exhaust to the sky at (x,y,z)`. `asset_traits`에 `exhaust = true`를 지정한 에셋에 적용됩니다.
  - `structure.invalid-profile`: `<layer>: expected <allowed>; got <name>`
- 시맨틱 방향과 실내 게이트: `facing`을 생략하거나 자동으로 결정하게 하면 배치 후 솔버가 좌석을 인접한 중심 가구(`table`, `counter`, `terminal`, `fireplace`) 쪽으로 돌리고, 벽에 붙는 수납장과 벽난로는 벽을 등지게 정렬하면서 출입구와 작업대 앞에 `>= 1b` 여유를 유지합니다. 실내 감사 하드 게이트는 `chair_facing_wall`, `backwards_wall_furniture`, `blocked_seat_entry`, `blocked_station_access`, `unpaired_seat_misaligned`를 위반하면 실패합니다. `no_floating_blocks`는 GLB로 내보내는 것과 같은 서브복셀 형상을 검사합니다. 모든 소품·잡동사니·스토리 박스는 바닥이나 벽의 실제 블록, 또는 매달리거나 벽에 고정된 설치물까지 접촉으로 이어져야 합니다. 접촉은 실제 표면과 회전된 바닥 면적(`rotate`)으로 판정하므로, 아래에 받치는 것 없이 바닥보다 높게 띄우거나 `sunken` 구덩이 위에 원래 바닥 높이로 두거나 뚫린 아치에 붙인 가구는 실패합니다.
- 조명·선샤프트·스테인드글라스: Ashfox는 정점 색에 빛을 굽지 않습니다. 실내 `COLOR_0`에는 알베도 색조와 시점과 무관한 접촉 차폐(AO)만 담기며, `lighting { contact_ao_strength = 0..1; }`로 분위기 기본값을 덮어쓸 수 있습니다(`kind`, `along`, `color`도 허용). 조명 기구는 런타임 광원 정보로 내보내져 대상 엔진의 조명·그림자·전역 조명이 음영을 처리합니다. `facade`의 `window`/`bay_window`에 `stained_glass_color = "#hex"`를 주면 양면 반투명 유리가 생성됩니다. `sun_shaft`는 지정한 해 방향을 향한 개구부만 표시하며(실내 조명 감사에 사용), GLB에는 광선 쿼드나 빛 색을 굽지 않으므로 햇빛은 엔진 자체의 태양이 처리합니다. BFS 솔버는 `.nbt` (`data_version = 3955`) 머리 공간(`>= 2b`), 부유 블록 0개, 개구부 막힘 없음을 검증합니다.

## 완전한 표준 예제

{{source-code:4}}

## 검사, 미리보기 시트 및 빌드

{{source-code:5}}

내장 `"std/structure/..."` 건축(`medieval`), 나무(`tree/palette` 수종 수피·잎 디자인, `tree/anatomy` 참나무 수피 `RootFlare`, `ButtressFlare`, `Bough`, `Twig` 프리팹) 및 모듈형 던전(`dungeon/corridor`, `dungeon/chamber`, `dungeon/trap_gate` 및 `TrapPlate` 훅) 모듈은 `ashfox library std list structure`로 조회할 수 있습니다. 단독 `ashfox build`는 선언된 `outputs = [...];`(또는 `outputs { ... }`)를 따르며 기본값으로 같은 `.ashfox` 원본에서 `.nbt`(`java_structure`)와 `1 block = 1.0m` `.glb`, 그리고 `.structure.json`(`PlayableStructureMeta` 시맨틱 구역·조명·소켓·상호작용 요소)을 함께 생성합니다. 물리 충돌체는 [게임 매니페스트](../guides/game-assets.md)의 에셋이나 단독 `.hooks.json`의 `colliders`에서 읽습니다. GLB 빌드는 은면·트림 스트립 컬링, 서브복셀 아틀라스 배칭, 반복 커스텀 소품 GPU 인스턴싱(`EXT_mesh_gpu_instancing`), 3단계 시맨틱 LOD(`_LOD0`, 삼각형 `<= 25%`(`traits { tags = [tree]; }` 컷아웃 수관은 `<= 60%`이며, 나무는 두 단계가 함께 쓰는 잎 수관 껍질을 전부 인정하고 나머지에만 비율을 적용) 단순 외피 `_LOD1`, 단일 드로우 정점 컬러 원거리 헐 `_LOD2` 및 `extras.ashfoxTier`/`extras.ashfoxLod`)를 적용하며 구조물은 `<= 18` 드로우 콜 / `<= 18,000` 삼각형 / `<= 350 KB`(`compound`는 `<= 28` / `<= 45,000` / `<= 1.1 MB`) 예산 내에서 출력됩니다. 구조물은 적용되는 모든 필수 검사를 통과하고 100점 중 75점 이상을 받아야 합니다. 밀폐형은 건축·입면·실내·제작 품질을 평가하며, 개방형은 보행 면적(40점), 접근성(40점), 제작 품질(20점)을 평가합니다. `preview exterior { sheet = exterior; }`, `preview cutaway { sheet = cutaway; }`, `preview interior { sheet = interior; }`를 선언해 외관 입면·층별 수평 단면·실내 눈높이 시점을 점검할 수 있으며, 미사용 팔레트 키·import·비공개 프리팹은 컴파일 단계에서 차단됩니다.
