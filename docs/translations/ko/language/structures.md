# 구조물(Structure) 문법

구조물은 `.ashfox` 원본으로 매개변수형 건축물과 가구가 배치된 실내를 정의합니다.
하나의 `structure` 원본으로 Minecraft Java Edition 구조물 템플릿(`.nbt`, `/place template`용), 알베도 색조·하늘 가시도·복셀 AO만 `COLOR_0`에 담고(빛은 굽지 않으며 컴파일된 광원 정보로 엔진이 조명) 커스텀 `.ashfox` 소품을 인스턴싱한 `1 block = 1.0m` GLB 메시, 그리고 게임 엔진과 `game_assets` 팩에서 소비하는 `.structure.json`(`PlayableStructureMeta`) 런타임 메타데이터를 함께 생성합니다.

## 단위와 헤더

공용 `ashfox 1` 헤더 아래 진입점 `structure` 또는 재사용 `module`을 선언합니다.

| 단위                 | 역할                               | 허용 선언                                                                                                                                                                                                                             |
| -------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `structure id { … }` | 빌드 가능한 건축물 진입점          | `import`, `traits`, `density`, `seed`, `size`, `role`, `origin_y`, `data_version`, `params`, `outputs`, `preview`, `palette`, `prefab`, `floor`, `staircase`, `roof`, `weathering`, `anchor`, `volume`, `zone`, `mc_block`, 복셀 연산 |
| `module id { … }`    | 공용 프리팹·스키마·가구 라이브러리 | `import`, `palette`, `export schema`, `export prefab`, `prefab`                                                                                                                                                                       |

- 필요하면 구조물마다 [배치 특성](model.md#placement-traits)을 한 번 선언합니다.

- `density = 1 | 2;`: 절차적 멀티타일 텍스처 해상도(`1`이면 `16px`, `2`이면 `32px`, 기본값 `2`).
- `seed = 101;`: `mix(...)` 팔레트, 풍화, 표면 입자에 쓰이는 결정론적 PRNG 시드.
- `size = (9b, 13b, 9b);`: 정수 복셀 크기(`1b..96b`, 전체 부피 `<= 131072`).
- `data_version = 3955;`: `.nbt`에 기록할 Minecraft Java DataVersion입니다(기본값 `3955`, Minecraft 1.21). 구조물마다 한 번만 선언할 수 있습니다.
- `origin_y = -2;`: 지면 아래 그리드 바닥을 정하는 정수 `-96b..0b`. 작성 좌표 `y = origin_y`가 그리드 바닥이 되므로 묻힌 뿌리와 지하실은 `y = 0` 아래에 놓입니다(음수 `y` 층은 바닥을 더 낮춥니다).
- `params { w = 13; half = floor(w / 2); }`: 스칼라 식과 `(x, z)` / `(x, y, z)` 좌표에서 쓰는 매개변수와 수학 함수(`floor`, `ceil`, `round`, `min`, `max`, `abs`, `clamp`).
- 좌표 `(x, y, z)`는 `0`부터 시작하는 복셀 격자이며 `+y`가 위쪽, `-z`가 북쪽(`forward = north`)입니다.

### 구조물 역할

`role`은 월드에 건물의 용도를 알립니다. 선택 항목이며 `dwelling`, `row_house`, `farmhouse`, `shop`, `inn`, `chapel`, `hall`, `keep`, `forge`, `barn`, `mill`, `watchtower`, `gate`, `camp`, `tree`, `prop` 중 하나를 씁니다. 정착지는 이 값으로 구역·대지·마당을 고르고 [채움 건물](worlds.md#settlement-layout)로 반복할 수 있는지 정합니다. 역할이 없는 구조물은 반복되지 않습니다.

### 나무 구조물

`role = tree`는 순수 복셀 블록 구조물 나무입니다. 나무는 건물 프로필 대신 `tree` 감사 프로필을 쓰므로 빈 벽·박공, 외피, 실내, 방수, 파사드 검사는 실행하지 않습니다. 하드 게이트는 `visible_geometry`, `tree_grounded`(`origin_y`로 뿌리를 아래에 묻어도 작성 좌표 지면 `y = 0`에 닿는 수피), `tree_trunk_mass`, `tree_canopy`(`deadwood_log`만 쓴 고사목만 잎 없이 허용), `tree_species_states`(수종 수피 원목, 수종 잎, `minecraft:vine`만 허용), `tree_connected`(복셀의 `>= 95%`가 작성 좌표 `y = 0`에 닿은 수피와 연결)입니다. `architecture` 축은 나무 해부 구조(수관 부피, 뿌리 퍼짐, 키)를, `craft` 축은 수관 실루엣과 수종 다양성을 채점합니다.

수종 수피 원목은 `minecraft:oak_log`, `spruce_log`, `dark_oak_log`, `birch_log`, `palm_log`, `pine_log`, `willow_log`, `cherry_log`, `deadwood_log`입니다. 컷아웃 잎은 모든 잎 수종(`oak`, `birch`, `conifer`, `palm`, `shrub`, `berry`, `willow`, `sakura`, `maple_autumn`, `spruce_snow`, `larch_gold`, `linden_urban`, `cypress`, `acacia`, `moss_vine`, `ginkgo_gold`)의 `minecraft:<species>_leaves`와 `spruce_leaves`입니다. 잎은 월드 `leaf_base.png` 아틀라스와 같은 16x16 픽셀을 쓰므로 단독 나무 GLB가 월드 안 잎과 일치합니다. 기본 Java `.nbt` 출력은 Ashfox 전용 수종을 가장 가까운 바닐라 블록으로 기록하며(예: `willow_log`는 `minecraft:mangrove_log`, `palm_leaves`는 `minecraft:jungle_leaves`) 블록 상태 속성은 유지합니다.

구조물 자체의 각 `export design`은 변형입니다. 필드(가져온 `alias.Design.field` 값 포함)가 같은 이름의 params를 덮어쓰고 파생 params는 순서대로 다시 계산됩니다. 워크스페이스 컴파일은 각 디자인(예: `young`, `mature` 성장 단계)을 `variants.<design>` 아래 별도의 결정적 구조물 산출물로 제공합니다.

나무 카탈로그를 만들려면 수종마다 구조물 하나를 `assets/structures/<structureRef>.ashfox`에 작성합니다(예: `mature`, `spreading`, `grand_oak` 디자인을 가진 `trees/english_oak`). 엔진의 `TreeSpeciesMeta` 레지스트리는 `TREE_SCALE_TIERS` 등급 안에서 각 수종의 디자인 이름과 크기 범위를 관리합니다. 가로수 등급(도시 가로수)은 줄기 단면 1m², 높이 6.2~7.5m, 수관 폭 3~4m, 최소 통과 높이 2.4m입니다. 마당 등급(과수원 나무와 벚나무·단풍나무)은 줄기 단면 1m², 높이 5~8m, 수관 폭 최대 6m, 최소 통과 높이 2.2m입니다. 숲 등급의 수종은 기존의 더 큰 개별 크기 범위를 유지합니다. 디자인은 params만 덮어쓰므로, 수관을 없애는 디자인(예: 잎이 있는 디자인을 가진 수종의 맨 고사목)은 수관을 묻힌 뿌리 목 안의 한 복셀 크기로 접고 뒤따르는 줄기 `limb`가 덮어쓰게 해서 잎 없는 나무로 유지합니다. `blossom_maple`, `savanna_cypress`, `urban_street_tree`처럼 디자인에 따라 수피와 잎 형태가 바뀌는 나무는 각 형태의 연산을 `repeat`으로 묶고 디자인에서 `count`를 정합니다. `count`가 `1`이면 선택한 형태의 연산을 한 번 실행합니다. `0`이면 그 형태의 연산을 모두 건너뛰므로 내보낸 `.nbt`에 해당 형태의 블록이 기록되지 않습니다. 가로수와 마당 나무는 지면 위에 뿌리 돌출부나 버팀뿌리를 두지 않습니다. 가로수 뿌리는 1.4m 그레이트 구덩이 안에 묻습니다.

```text
structure oak_sapling {
  import "std/structure/tree/anatomy" as anatomy;
  import "std/structure/tree/palette" as tree;
  role = tree; origin_y = -2; density = 1; seed = 4127; size = (15b, 15b, 15b);
  params { trunk_h = 7; crown_r = 4; crown_y = trunk_h + 1; }
  export design young { trunk_h: int = 5; crown_r: int = 3; }
  palette { bark = tree.Oak.bark; leaves = tree.Oak.leaves; }
  limb { from = (7b, -2b, 7b); to = (7b, trunk_h, 7b); radius = 1; end_radius = 0; block = bark; }
  place anatomy.RootFlare { at = (7b, -2b, 7b); rotate = 0; }
  canopy { center = (7b, crown_y, 7b); radii = (crown_r, 3, crown_r); block = leaves; density = 85; hollow = 40; }
}
```

### 월드 소품과 토목 키트

`role = prop` 구조물에는 월드에 배치할 소품이나 키트 조각의 블록 격자를 작성합니다. 예를 들어 `assets/structures/nature/`에 바위(`natural_boulder`), 쓰러진 나무와 그루터기(`deadfall`), 관목과 생울타리(`shrub_hedge`) 구조물을 둘 수 있습니다. 각 구조물의 `export design` 이름은 월드에서 배치할 수 있는 에셋 ID입니다. 기존 쓰러진 나무 구조물 이름, 파일 이름, 월드 임포트 별칭은 `deadfall`로 바꾸세요. `oak_log`, `spruce_log`, `mossy_stump` 디자인 이름은 그대로 사용합니다.

`assets/structures/civil/`의 `fort_bastion_tower`와 `fort_gatehouse`는 각각 하나의 구조물로 배치됩니다. `bridge_arch`, `bridge_timber`, `bridge_girder`, `bridge_ford`는 `deck_slice`, `abutment`, `pier_shaft` 같은 이름의 디자인으로 반복 배치할 조각을 제공합니다. 월드 컴파일러는 가져온 구조물의 격자를 계획된 위치와 방향에 맞춰 배치합니다. 월드 임포트와 배치 방법은 [월드 소품과 키트](worlds.md#world-props-and-kits)를 참고하세요.

## 팔레트, 재질 믹스, 커스텀 모델 결합

`palette { … }` 안에서 Minecraft 블록 상태, 가중치 기반 `mix(...)` 팔레트, 커스텀 `.ashfox` 소품을 선언합니다.

{{source-code:0}}

- 모든 블록 상태는 `namespace:block_id[key=value,...]` 형식을 따릅니다. 솔버가 모서리 계단(`inner_left|inner_right|outer_left|outer_right`)과 울타리·담장·유리판 연결(`north|east|south|west`)을 자동 계산하며 `std.entry`, `std.road`, `std.wall_join` `anchor` 커넥터를 `.nbt` `minecraft:jigsaw` 블록 엔티티로 기록합니다.
- 각 속성 키는 블록 상태마다 한 번만 쓸 수 있습니다. 믹스 항목과 에셋 폴백에도 같은 규칙이 적용됩니다.
- `key = alias.Design.field;`는 가져온 `export design` 문자열 필드에서 블록 상태를 가져옵니다(예: `"std/structure/tree/palette"`).
- `mix("block" * weight, ...)`는 복셀마다 결정론적 시드 기반 표면 변주를 선택합니다(소수 비율 또는 `%` 지원).
- `asset(alias, "fallback")`은 GLB·`render` 미리보기에서는 import한 커스텀 `.ashfox` 모델(`model Name { … }`)을 인스턴싱 배치하고 `.nbt`에서는 지정한 Minecraft 폴백 상태로 기록합니다.
- 블록 이름은 닫힌 구조물 블록 카탈로그에 있어야 합니다. 그 밖의 이름은 `mix` 항목과 `asset` 폴백을 포함해 모두 `structure.unknown-block` 진단과 가장 가까운 이름 제안으로 실패하며, Ashfox는 대체 블록을 추측하지 않습니다.

## 시맨틱 레이아웃과 건축 연산

`prefab Name { … }`(모듈에서는 `export prefab Name { … }`)와 `structure` 최상위에서 `{ key = value; }` 블록으로 건축을 구성합니다.

층의 `jetty`는 변환이 적용된 프리팹 배치로 추가한 방을 포함한 전체 방 영역의 바깥쪽 가장자리를 확장합니다.

| 연산                                                                                                                                                     | 동작                                                                                                                                                                                               |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `floor name { y = 0b; height = 4b; [jetty = 1b;] … }`                                                                                                    | 한 층(`height >= 3b`) 단위로 방과 파사드 범위 지정 및 선택적 목재 `jetty` 돌출(`0b..2b`)                                                                                                           |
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
| `limb { from = …; to = …; [mid = …;] radius = r0; [end_radius = r1;] block = k; }`                                                                       | 가늘어지는 정수 줄기·가지·뿌리 구간(`radius 0..12`). 선택한 `mid` 점을 반드시 지나는 곡선이며 모든 점은 그리드 안에 있어야 하고, `axis`가 없는 수피 원목은 구간 방향을 따릅니다                    |
| `canopy { center = …; radii = (rx, ry, rz); block = k; [density = 82;] [hollow = 0;] [droop = 0;] }`                                                     | 시드 기반 유기적 잎 타원체(`radii 1..24`): `density` % 외곽 채움, `hollow` % 내부 빈 공간, `droop` 최대 늘어진 잎 길이. 빈 칸만 채우며 수피는 덮어쓰지 않습니다                                    |

계단의 `facing`에는 동서남북 중 한 방향을 지정하며 기본값은 `north`입니다. 이동 후 계단의 시작점은 그리드 안에 있어야 하며, 출구에서는 마지막 계단 바로 위 두 칸이 비어 있어야 합니다. 대칭 배치하면 계단이 꺾이는 방향과 폭이 늘어나는 방향이 반대로 바뀌고 난간의 좌우 위치도 바뀝니다. 파사드의 오프셋을 계산하거나 중앙 정렬을 위해 좌표를 정수로 내릴 때는 배치 전 벽의 로컬 X축 또는 Z축 값이 증가하는 방향을 기준으로 삼습니다. 대칭 배치하면 문 경첩의 좌우가 바뀝니다.

지붕의 `under_eave`와 `battlement`, 굴뚝의 `cap`에는 불리언 리터럴 `true`와 `false`를 사용합니다.

단독 구조물 메시와 월드 메시 모두 문과 창의 인방에서 위아래 단 사이에 드러나는 면만 표시합니다. 아치형 인방에서는 이맛돌 아래의 모든 칸에 단단한 받침이 있어야 하고 각 칸의 앞쪽 공간이 비어 있어야 합니다. 폭이 짝수이면 가운데 두 칸 모두 이 조건을 충족해야 합니다.

자동으로 생성되는 다락 창은 트림 프로필에 지정된 유리 재질과 렌더 레이어를 사용합니다. SF 스타일의 방에서 띠 조명을 호박색으로 설정하면 박공창의 유리도 호박색으로 빛납니다. 굴뚝 트림은 단독 구조물 메시와 월드 메시 모두에서 덮개 아래에 가려지는 굴뚝 몸체의 끝면을 숨깁니다.

## 실내 건축, 소품 및 조명

각 `interior`에서 `dna`, `architecture`, `lighting`, `sun_shaft` 블록은 종류별로 한 번만 선언할 수 있습니다. 볼륨, 그룹, 소품, 드레이퍼리, 스토리는 여러 번 선언할 수 있습니다.

그룹이 생성한 ID를 포함해 소품 ID는 방 안에서 고유해야 합니다. 서로 다른 방에서는 같은 ID를 사용할 수 있습니다. 스토리의 `on` 값과 정확히 일치하는 소품 ID가 있으면 소품 종류보다 우선합니다.

`room` 블록 내부에 `interior { … }`를 중첩하면 계단/반블록 편법 없이 `1/16` 서브복셀 정밀도의 장르별 실내가 컴파일됩니다.

{{source-code:1}}

- `dna { arch = …; [furn = …;] [mood = …;] [organic = 0..1;] }`: 폐쇄형 건축 스타일 DNA(`rustic`, `japanese`, `modern`, `scifi`, `gothic`, `desert`, `industrial`, `nordic`)와 조명 분위기(`warm_hearth`, `zen_daylight`, `minimal_bright`, `cyber_neon`, `arcane_dusk`, `sunbaked_ochre`)를 지정합니다.
- `architecture`: 5겹 실내 쉘(`floor_pattern`, `baseboard`, `wainscot`, `molding`, `ceiling`)을 제어하며 `open_truss`, `slatted`, `coffered`, `vault`, `led_strip`, `neon_channel`을 지원합니다. 선택적 `ceiling_finish = full | exposed`(기본값 `full`)는 천장 마감 형상이 구조 천장 높이 아래로 돌출할지 제어합니다. `exposed`는 천장 트림(스킨·슬랫·둘레 플레이트·코퍼 리브·코브)을 생략하고 `open_truss` 부재를 천장 높이에서 시작해 아래로 내려오지 않게 합니다.
- 볼륨·배치·스토리: `platform`/`sunken`, `mezzanine`, `open_truss`, `alcove`, `partition`, `wall_line`, `centerpiece`, `corner` 안에 가구(`dining_set`, `l_counter`, `low_table`, `cushion`, `sofa`, `shelving`, `terminal`, `console_terminal`, `holo_screen`, `barrel_rack`, `cabinet`), 드레이퍼리(`curtains`, `noren`, `banner`, `chains`, `cables`, `pipes`), 탁상 스토리(`tavern_meal`, `tea_ceremony`, `scholar_study`, `modern_workspace`, `scifi_diagnostics`, `hearth_prep`, `alchemy_brew`)를 조합합니다.
- 정본 형상에 따른 여유 공간 판정: 최종 서브복셀 형상이 보행 가능 여부, 머리 공간, 출입구와 창문의 막힘, 좌석과 작업대의 접근 가능 여부를 결정합니다. 창문에 인접한 천장 보는 머리 공간 검사에서 머리 위 구조물로 판정되지만, 창문 개구부 안으로 들어오는 보는 여전히 개구부를 막습니다. 폭이 넓은 좌석과 작업대는 확정된 가구 바닥 면적을 기준으로 도달 가능한 접근 셀을 찾으며, 탁상 스토리는 이를 받치는 작업대의 접근 셀을 사용하며, `on = floor`로 지정한 스토리는 방 바닥을 기준으로 접근 가능 여부를 판정합니다. `stair_at`을 지정한 메자닌에는 도달 가능한 계단 하단이 있어야 하며, 이용 가능한 상부 계단참이나 데크로 이어지는 다른 출입구가 필요합니다. 여유 공간 검증 영수증에는 막힌 개구부·좌석/작업대·계단의 수, 측정된 머리 공간, 도달 가능한 셀 수가 기록됩니다. 바닐라 NBT의 여유 공간은 별도의 증거로 남습니다. 최소 2블록의 머리 공간은 필수 게이트로 유지되며, 이동 품질 점수에는 머리 공간이 3블록 이상인 도달 가능한 셀의 비율(`comfortable_headroom_ratio`)이 반영됩니다.
- 실제 격자 점유: 이동 경로와 소품 배치는 `set`, `box`, `carve` 편집을 포함한 최종 평가된 방 형태, 실제 블록, 바닥 지지를 사용합니다. 명시적으로 배치한(`at`) 소품이 실제 고체 블록과 겹치거나 필요한 지지를 받지 못하면 방, 소품, 충돌 셀을 나타내는 컴파일 오류가 발생합니다. 앵커 기반 소품은 지지된 빈 셀을 탐색하며 적합한 셀이 없으면 배치 불가 진단을 보고합니다. 러그는 바닥 지지가 필요하지만 이동 셀을 막지 않고, 벽과 천장 고정 소품은 대신 고정할 표면이 필요하며 소품 본체가 있는 높이에서만 이동을 방해합니다.
- 시맨틱 방향과 실내 게이트: `facing`을 생략하거나 자동으로 결정하게 하면 배치 후 솔버가 좌석을 인접한 중심 가구(`table`, `counter`, `terminal`, `fireplace`) 쪽으로 돌리고, 벽에 붙는 수납장과 벽난로는 벽을 등지게 정렬하면서 출입구와 작업대 앞에 `>= 1b` 여유를 유지합니다. 실내 감사 하드 게이트는 `chair_facing_wall`, `backwards_wall_furniture`, `blocked_seat_entry`, `blocked_station_access`, `unpaired_seat_misaligned`를 위반하면 실패합니다. `no_floating_blocks`는 GLB로 내보내는 것과 같은 서브복셀 형상을 검사합니다. 모든 소품·잡동사니·스토리 박스는 바닥이나 벽의 실제 블록, 또는 매달리거나 벽에 고정된 설치물까지 접촉으로 이어져야 합니다. 접촉은 실제 표면과 회전된 바닥 면적(`rotation_deg`)으로 판정하므로, 아래에 받치는 것 없이 바닥보다 높게 띄우거나 `sunken` 구덩이 위에 원래 바닥 높이로 두거나 뚫린 아치에 붙인 가구는 실패합니다.
- 조명·선샤프트·스테인드글라스: Ashfox는 정점 색에 빛을 굽지 않습니다. 실내 `COLOR_0`에는 알베도 색조와 시점과 무관한 접촉 차폐(AO)만 담기며, `lighting { contact_ao_strength = 0..1; }`로 분위기 기본값을 덮어쓸 수 있습니다(`kind`, `along`, `color`도 허용). 조명 기구는 런타임 광원 정보로 내보내져 대상 엔진의 조명·그림자·전역 조명이 음영을 처리합니다. `facade`의 `window`/`bay_window`에 `stained_glass_color = "#hex"`를 주면 양면 반투명 유리가 생성됩니다. `sun_shaft`는 지정한 해 방향을 향한 개구부만 표시하며(실내 조명 감사에 사용), GLB에는 광선 쿼드나 빛 색을 굽지 않으므로 햇빛은 엔진 자체의 태양이 처리합니다. BFS 솔버는 `.nbt` (`data_version = 3955`) 머리 공간(`>= 2b`), 부유 블록 0개, 개구부 막힘 없음을 검증합니다.

## 완전한 표준 예제

{{source-code:2}}

## 검사, 미리보기 시트 및 빌드

```sh
npx --no-install ashfox check docs/showcase/.ashfoxworkspace --json
npx --no-install ashfox render --view cutaway docs/showcase/assets/structures/tidal_observatory.ashfox --output observatory_cutaway.png
npx --no-install ashfox build docs/showcase/.ashfoxworkspace --json
```

내장 `"std/structure/..."` 건축(`medieval`), 나무(`tree/palette` 수종 수피·잎 디자인, `tree/anatomy` 참나무 수피 `RootFlare`, `ButtressFlare`, `Bough`, `Twig` 프리팹) 및 모듈형 던전(`dungeon/corridor`, `dungeon/chamber`, `dungeon/trap_gate` 및 `TrapPlate` 훅) 모듈은 `ashfox library std list structure`로 조회할 수 있습니다. 단독 `ashfox build`는 선언된 `outputs = [...];`(또는 `outputs { ... }`)를 따르며 기본값으로 같은 `.ashfox` 원본에서 `.nbt`(`java_structure`)와 `1 block = 1.0m` `.glb`, 그리고 `.structure.json`(`PlayableStructureMeta` 충돌체·시맨틱 구역·조명·소켓·상호작용 요소)을 함께 생성합니다. GLB 빌드는 은면·트림 스트립 컬링, 서브복셀 아틀라스 배칭, 반복 커스텀 소품 GPU 인스턴싱(`EXT_mesh_gpu_instancing`), 3단계 시맨틱 LOD(`_LOD0`, 삼각형 `<= 25%`(`role = tree` 컷아웃 수관은 `<= 60%`) 단순 외피 `_LOD1`, 단일 드로우 정점 컬러 원거리 헐 `_LOD2` 및 `extras.ashfoxTier`/`extras.ashfoxLod`)를 적용하며 구조물은 `<= 18` 드로우 콜 / `<= 18,000` 삼각형 / `<= 350 KB`(`compound`는 `<= 28` / `<= 45,000` / `<= 1.1 MB`) 예산 내에서 출력됩니다. 나무가 아닌 모든 구조물은 6개 하드 게이트(`visible_geometry`, `ground_contact`, `structural_continuity`, `playable_circulation`, `weatherproof_enclosure`, `valid_minecraft_ids`)와 4개 축 100점 감사(`architecture`, `facade`, `interior`, `craft`, `>= 75` 통과, `>= 85` 우수)를 만족해야 합니다. `preview exterior { sheet = exterior; }`, `preview cutaway { sheet = cutaway; }`, `preview interior { sheet = interior; }`를 선언해 외관 입면·층별 수평 단면·실내 눈높이 시점을 점검할 수 있으며, 미사용 팔레트 키·import·비공개 프리팹은 컴파일 단계에서 차단됩니다.
