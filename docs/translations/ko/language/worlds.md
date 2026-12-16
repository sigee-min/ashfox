# 월드 문법 레퍼런스

네이티브 월드 파일은 `assets/worlds/` 아래에 `ashfox 1` 헤더와 `world <name> { ... }`를 선언하며, 결정론적 청크 기반 순수 복셀 `ℤ³` GLB 지형, 컬럼별 `.height.bin` 지면 높이, `.nav.bin` 보행 가능 마스크, `world_horizon.glb`(지형 드로우 1회 + 수면이 있을 때 수면 드로우 1회), 선택적 `world_canopy.glb`, `<name>.world.json` 매니페스트로 컴파일됩니다. 지형과 지평선 메시에는 정점 색이나 구운 조명이 없으며 알베도는 지형 아틀라스에서 오므로(바이옴 색조는 아틀라스 타일 변형에 포함), 그림자·앰비언트 오클루전·전역 조명은 렌더링 엔진이 담당합니다. 수면은 각 지형 LOD 노드 아래의 `<lod>_water` 자식 노드로(정규 `ashfoxTier` / `ashfoxLod` 단계에서 지형과 수면이 함께 전환되도록) 그리고 지평선 노드 아래에(청크 수면과 평면을 공유하지 않도록 수면 아래 0.125 낮춰) 별도 메시로 출력됩니다. 정점 색 없이 `TEXCOORD_0` 월드 공간 UV, `TANGENT`, 금속성 0·`extras.ashfoxWater` 파라미터·알파 블렌딩·잔물결 노멀 맵을 가진 `world_water` 재질을 사용하므로 엔진이 수심을 직접 셰이딩합니다. 모든 청크 GLB는 사본을 내장하는 대신 공용 2의 거듭제곱 지형 아틀라스(`chunks/textures/terrain_base.png`, `terrain_mr.png`, `terrain_normal.png`, 매니페스트 `textureFiles`에 등재)를 상대 URI로 참조하므로 청크 옆에 함께 배포하세요. 각 블록의 아틀라스 변형과 방향은 정수 월드 좌표와 월드 시드의 해시로 결정되어 청크나 인접 블록에 의존하지 않습니다. LOD0에서는 보이는 모든 블록 면이 정수 `ℤ³` 복셀 격자의 독립 쿼드로 아틀라스 타일 하나를 표시하며(상면은 블록당 하나, 측면 벽은 블록당·1 m 월드 층당 하나: 표면 캡 → 흙 → 깊이에 따른 돌), 면들은 항상 공유 모서리에서 맞닿습니다. LOD1과 LOD2는 같은 블록 격자의 2 m·4 m 슈퍼 복셀로 각 셀은 일반적으로 아래에 있는 가장 높은 블록의 높이를 자체 높이 단계로 올림합니다. 동굴 입구나 채광구를 유지할 때는 해당 개구부에 속한 LOD0 컬럼 중 가장 낮은 높이를 내림해 지형 캡의 높이를 정하고, 내림 전 높이가 같은 개구부 컬럼에서 표면 재질을 선택합니다. 캡 위에 있는 구조물도 낮은 해상도의 메시에 반영됩니다. 표면은 각 면에 기록된 타일 레이어를 사용해 공용 지형 텍스처 배열을 샘플링합니다. 청크 경계의 벽은 인접 청크의 LOD0 상단까지 내려가 서로 다른 LOD의 인접 청크 사이에 틈이 생기지 않으며 월드 외곽은 4블록 깊이 벽으로 닫힙니다. 지평선은 각 셀 아래 최저 블록을 취해 스트리밍 지형 위로 솟지 않습니다. 청크 LOD는 카메라에서 바운딩 스피어 최근접점까지의 거리로 전환되며, 매니페스트 `lodDistances`(1 m 블록 기준 `[0, 40, 80]`, 블록 크기에 비례)와 각 청크 루트의 정규 `extras.ashfoxLod` 메타데이터가 같은 링을 표현합니다.

텍스처가 적용된 지형을 스트리밍하려면 Ashfox SDK 월드 로더를 사용하세요. 로더는 지형 텍스처를 배열로 바인딩하고 LOD 전환 시에도 각 면의 레이어를 샘플링합니다. 일반 glTF 뷰어에서는 청크 지형이 중립적인 돌 재질로 표시됩니다. 패킹된 UV가 있는 소품, 식생, 구조물 메시는 glTF 뷰어에서도 텍스처가 표시됩니다. 잔디 지형은 윗면에 풀잎 텍스처를 사용하고 노출된 측면에는 흙 전환부를 따로 표시합니다.

## 루트 계약

`fog_color`를 포함한 룩 색상은 `#RRGGBB` 또는 `#RRGGBBFF` 형식으로 지정합니다. 따옴표는 생략할 수 있으며 대소문자를 구분하지 않습니다. 불투명한 색상만 사용할 수 있으며 컴파일러는 소문자 `#rrggbb`로 기록합니다.

| 블록 / 필드                 | 계약                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `terrain { ... }`           | `size`, `chunk_size`, `streaming`, `sea_level`, `ocean_floor`, `seed`, `edge = landlocked \| ocean`(어느 `region`이든 `basin`/`alpine_valley`/`canyon`을 쓰면 기본 `landlocked`, 아니면 `ocean`), `erosion { hydraulic; thermal; }`, `hydrology { rivers; lakes; }`                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `look { ... }`              | `preset = sunlit_voxel \| golden_hour \| modern_daylight \| moonlit_lantern \| overcast_moody` (std `std/core/look/presets`) 또는 가져온 look 디자인 `alias.Design`; 재정의 `sun_elevation`, `sun_azimuth`, `fog_color`, `fog_density`, 선택 `clouds { altitude; coverage; }`, 선택 `valley_mist { altitude; density; }`. `look` 블록이 없으면 `sunlit_voxel`을 사용합니다                                                                                                                                                                                                                                                                                                                            |
| `region <name> { ... }`     | `landform = continent \| island \| archipelago \| basin \| alpine_valley \| canyon \| caldera \| ridged_spire`, `at = (x, z)`, `radius`, `elevation`, `climate = tundra \| temperate \| arid \| tropical \| volcanic`, `blend`, 선택 `[0, 1]` 조절값: `coastal_plain` (`0.45`), `coast_warp` (`0.30`), `ruggedness` (`0.50`)                                                                                                                                                                                                                                                                                                                                                                          |
| `settlement <name> { ... }` | `at`, `radius`, `safe_zone`, `tier = hamlet \| village \| town \| walled_city \| metropolis`, `fortified = true \| false`, `palette = timber_stone \| masonry_slate \| stucco_tile \| concrete_glass \| modular_alloy`, `districts = [...]`, `infill = true \| false`, `vista_target`, `plan = plaza_ring \| crossroads \| main_street \| hillside \| grid \| citadel`, `center = well \| fountain \| hearth \| market_square \| none`, `dressing = low \| medium \| high`(`AshfoxSettings.world.village`로 재정의 가능), `flatten { blend; elevation?; }`, `buildings { <import> [as <alias>] [{ at \| offset; facing; }]; tower <id> { podium; shaft; floors; crown; at \| offset; facing; } ... }` |
| `road <name> { ... }`       | `from`, `through = [...]`, `to`, `width`, `max_slope`, `surface = cobble \| dirt \| stone \| gravel \| sand \| asphalt \| concrete \| clay`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `route <name> { ... }`      | `kind = trade \| patrol \| ferry \| trail \| caravan`, `from`, `through`, `to`, `width`, `max_slope`, `surface`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `boulevard <name> { ... }`  | `from = (x, z)`, `to = (x, z)` (직선 축, 길이 0 불가), `lanes = 6 \| 8`, `lane_width` (2.5-4.5, 기본 3.25), `median = planted \| guardrail` (기본 `planted`), `median_width` (2-4, 기본 3), `sidewalk_width` (5-6, 기본 5.5), `tree_pitch` (8-10, 기본 9), `crossings = [<축 방향 거리>, ...]` (중복 불가, 축 내부, 최대 64개), `frontage_setback` (0-3, 기본 0), `streetwall { podiums; variants; crown; floors; gap; }`; 공용 도로 아틀라스 위에 차로, 중앙분리대, 연석, 보도, 가로수 구덩이, 차선, 횡단보도, 정지선을 갖춘 `modern_urban` 경사 단면으로 컴파일됩니다                                                                                                                               |
| `bridge <name> { ... }`     | `on = <road>`, `at = (x, z)`, `span`, `width?`, `style = arch \| timber \| girder \| ford`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `cave <name> { ... }`       | `profile = karst_cavern \| timbered_mine \| masonry_vault \| bored_tunnel`, `entrance = (x, [y,] z)`, `exit? = (x, [y,] z)`, `path = [...]`, `radius`, `height?`, `connect_roads = true \| false`, `water_level?`, `lighting = torch \| lantern \| crystal \| strip \| none`, 중첩 `chamber <id> { at; size; skylight?; pillars = natural \| timber \| masonry \| concrete \| none; }`, 중첩 `branch <id> { from; exit?; path?; radius?; height?; }`                                                                                                                                                                                                                                                  |
| `poi <name> { ... }`        | `asset`, `at = (x, [y,] z)`, `facing`, `scale`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `landmark <name> { ... }`   | `kind = spire_ruin \| citadel \| ancient_tree \| monolith \| lighthouse`, `at`, `elevation`, `visibility_from = [...]`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `zone <name> { ... }`       | `kind`, `bounds = ((minX, minZ), (maxX, maxZ))`, `danger`, `patrol_routes = [[(x, z), ...], ...]`, `encounter { cooldown; max_active; entry <model> { weight; count; time; crowd?; } }`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `scatter <name> { ... }`    | `asset`, `biome = any \| [<biome id>, ...]`(기본 `any`; 정확한 ID 목록은 아래 참조), `climate?`, `density`, `min_spacing`, `avoid = [settlements, roads, routes, water, cliffs]`, `scale`, `seed`, 선택 `cluster { radius; count; spacing; }`                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

동굴의 주 통로와 분기 통로를 샘플링하기 전에 모든 분기 출구를 반영해 바닥과 천장 사이의 간격을 계산합니다. 분기 선언 순서를 바꿔도 같은 위치에서 이 간격은 유지됩니다.

`scatter`의 `biome` ID는 닫혀 있으며 정확히 일치해야 합니다: `ocean_floor`, `beach_sand`, `temperate_grass`, `temperate_forest`, `alpine_rock`, `snow_peak`, `tundra`, `desert_sand`, `savanna`, `tropical_rainforest`, `volcanic_basalt`, `riverbed`, 또는 `any`. 그 외의 이름(예: `forest`나 `grassland`)은 `world.syntax` 오류로 실패하며 유효한 ID 목록을 안내합니다.

Scatter 규칙에서 `scale = <value>`는 고정 배율을, `scale = (<min>, <max>)`는 배율 범위를 지정합니다. 모든 배율은 유한하고 0보다 커야 합니다. 최솟값과 최댓값은 같아도 됩니다. 유효하지 않은 값이나 최솟값이 최댓값보다 큰 범위는 `world.syntax`로 실패합니다.

빌드 예산은 파싱 시점에 `world.syntax`로 검증되는 닫힌 범위입니다: `terrain size`는 `64u`..`2048u`(지평선은 축당 최대 128컬럼 유지), 하이트필드는 축당 최대 1025샘플(`size / chunk_size * chunk_quads + 1`), LOD0 지형은 축당 최대 1024컬럼(`chunk_size`가 64 이하이면 1 m 컬럼 메시 생성), `region` 블록은 월드당 최대 16개(모든 하이트필드 샘플에서 모든 region을 평가), 모든 작성 고도(`sea_level`, `ocean_floor`, region·world·settlement·landmark `elevation`, 모든 cave·branch 좌표와 chamber `at`의 명시적 `y`)는 `[-512, 512]` 범위 안이어야 합니다. 한 월드의 cave 본류와 branch는 합쳐서 최대 16,384개의 스플라인 샘플(제어점 구간 1 m당 하나, 끝점 포함)만 평가하며, 남은 예산을 넘는 cave나 branch는 `world.bounds`로 실패합니다.

컴파일러는 동굴 입구와 출구 주변 및 천창의 지형 셀 방문 횟수를 월드당 2,101,250회로 제한합니다. 지형 경계에 맞춰 자른 각 사각형의 셀 수를 합산하며, 겹치는 셀은 사각형마다 한 번씩 셉니다. 합계가 한도를 넘으면 지형을 깎기 전에 `world.bounds`를 보고합니다. 동굴 수면은 각 지점의 천장보다 최소 1.5 m 낮게 유지합니다. 각 분기에는 조명을 독립적으로 배치합니다.

월드의 `import` 문은 상대 구조물 원본(`import "../structures/tidal_observatory.ashfox" as observatory;`)을 지정하고 정착지 `buildings { ... }`가 소비합니다. 비-상대 경로, 해석 불가, 크기 없는 구조물, 미사용 import, 또는 import를 가리키지 않는 건물 항목은 `world.import`로 실패합니다. 배치 풋프린트는 가져온 구조물이 선언한 `size`(`facing`으로 회전한 가로×깊이)이며 별도로 작성하지 않습니다. 겹치는 배치는 `world.layout`으로 실패합니다. 선언적 정착지는 장르 중립적인 `Street Graph -> Blocks -> Parcels` 도시·농촌 솔버로 컴파일되어 티어(`hamlet`..`metropolis`), 다중 구역(`citadel_acropolis`, `civic_plaza`, `market_ward`, `artisan_residential`, `harbor_quay`, `rural_homestead`, `outskirts_farmland`), 계단식 석조 옹벽과 보행 가능한 `stepped_alley` 돌계단, 망루와 도로 관통 성문이 있는 연속 성벽, 항구 부두·선착장, 석조 기단과 그리디 `Box` 콜라이더를 갖춘 복셀 베이크 구조물 대지, 스카이라인 피라미드 매싱, 출입구-도로 내비게이션 연결을 지원합니다. 모든 작성 좌표는 지형 정사각형 `[-size/2, size/2)` 안에 있어야 하며 벗어나면 `world.bounds`로 실패합니다. 모든 런타임 SDK의 존 `rollEncounter` 헬퍼는 동일한 xorshift32 난수 롤을 공유합니다.

기본 구역 이름은 해당 구역의 동작을 선택합니다. `districts = [(fishers, shoreline), civic_plaza]`처럼 새 이름과 동작을 함께 지정할 수도 있습니다. 정착지마다 각 이름과 동작은 한 번씩만 사용할 수 있습니다. `shoreline`은 `harbor_quay`와 동일하게 해안 지형을 보호하고 부두 필지를 배치합니다. 다른 동작은 기본 구역 이름으로 지정합니다. 구역 목록을 생략하면 현대식이 아닌 정착지에서 건물 자동 배치를 사용할 때 컴파일러가 수문 계산 전에 바다와의 경계를 기준으로 해안 보호 여부를 결정합니다.

정착지에서 사용하는 모델은 `assets/models/`에서 가져옵니다. 예를 들어 선회하는 새는 `import "../models/livestock/flock_bird.ashfox" as flock_bird;`로 가져옵니다. 용도는 모델 ID로 결정되므로 별칭은 자유롭게 지정하세요.

- 주민은 `npc_villager`, `npc_guard`, `npc_merchant`, `npc_smith`, `npc_farmer`, `npc_commuter_casual`, `npc_commuter_coat`, `npc_commuter_suit`를 사용합니다.
- 가축은 `chicken`(걷기와 쪼기), `cow`와 `sheep`(걷기와 풀 뜯기)을 사용합니다. 새는 `flock_bird`(활공과 날갯짓)를 사용합니다. 이 모델들과 주민 모델에는 베이크한 군중 애니메이션이 필요합니다.
- 세단, 택시, 승합차 노선에는 각각 `parked_sedan`, `urban_taxi`, `parked_van`을 사용합니다.

대로는 `settlement_defaults.boulevard`에서 지정한 테마를 사용합니다. 테마의 주민 목록에 포함된 `resident` 레코드에 `corridor = [dawn, noon, golden_hour, night];`를 추가하면 주민이 지하철 출구, 버스 정류장, 가로변 건물 출입구 사이를 오갑니다. 주민은 보도를 따라 걷고 횡단보도에서만 길을 건넙니다. 보도 길이 20m당 한 명을 배치합니다. 월드 전체에서 같은 테마를 쓰는 정착지와 대로는 계획 순서대로 해당 테마의 `resident_budget`을 나눠 씁니다. 기본값은 24명이고 표준 도시 테마는 64명입니다. 0으로 설정하면 주민을 배치하지 않습니다.

가로변 건물이 없는 대로에도 테마의 통근자 모델과 차량 모델을 가져오세요. 각 차로에는 `lane = drive`인 차량 레코드를 사용합니다. 차량은 차로의 진행 방향을 따르고 정지선마다 2초간 멈추며 차로 끝을 벗어나면 출발점에서 다시 나타납니다. 같은 차로를 달리는 차량은 중심 간 거리를 6m 이상 유지합니다.

필수 모델을 빠뜨리거나 중복 또는 지원하지 않는 모델을 가져오면 `world.import` 오류가 발생합니다. 빌드는 필요한 모델마다 매니페스트 옆에 `npcs/<id>.glb`를 한 번씩 생성합니다. 애니메이션 모델에는 `.bat.bin`과 `.bat.json`도 포함됩니다. 가져온 모델을 수정하면 월드를 다시 빌드하세요. Three.js는 동물 종과 차량 종류별로 한 번의 드로 호출로 렌더링합니다. Godot과 Unity는 같은 파일을 각각 월드 핸들의 `life_models`와 `LifeModels` 컬렉션에 불러옵니다.

월드는 `import "../models/props/village_bench.ashfox" as bench;` 같은 상대 import로 카탈로그 소품 모델을 고를 수 있습니다. 가져온 모델의 컴파일된 id가 어떤 소품을 제공하는지 정하므로 별칭은 자유롭게 쓸 수 있고 배치에서는 그대로 `asset = village_bench`를 씁니다. 명시적 import가 없으면 빌드와 프리뷰는 배치된 각 카탈로그 소품에 대해 워크스페이스의 유일한 제공 소스를 씁니다. 여러 소스가 같은 소품을 제공하면 둘 다 `world.import`를 보고하고 경합하는 경로를 나열합니다.

`tower <id> { podium = <import>; shaft = <import>; floors = <int>; crown = <import>; [at | offset;] [facing;] }` 건물은 구조물별 크기 상한을 올리지 않고 작성된 모듈을 쌓습니다. 포디움이 배치되는 건물이며(필지, 기단, 출입문, 내비게이션은 포디움 기준), 그 위로 샤프트가 자기 높이만큼 `floors`(1 이상)번 반복되고 크라운이 맨 위를 마감합니다. 모듈은 `<alias>.<design>` 형식으로 import의 `export design` 변형을 지정할 수 있어 이웃한 타워가 서로 다른 샤프트 변형을 쓸 수 있습니다. 샤프트와 크라운은 하나의 풋프린트를 공유하며, 포디움은 같은 깊이에 더 넓을 수 있고 이때 스택 앵커가 샤프트를 포디움 안에 배치합니다. 샤프트를 포함하지 않는 포디움이나 깊이 불일치는 `world.layout`으로 실패하고, 전체 높이는 월드 높이 한계 512블록 안에 들어야 하며, 그렇지 않으면 `world.layout`으로 실패합니다. 알 수 없는 모듈이나 디자인은 `world.import`로 실패합니다. 각 모듈은 기존 청크 재질로 일반 구조물 경로를 통해 스탬핑되므로 타워 자체로 드로우 콜이 늘지 않습니다.

대로의 `streetwall { podiums = [<import>, ...]; variants = [<import>, ...]; crown = <import>; floors = (min, max); gap = (min, max); }`(닫힌 키 집합, `floors` 기본 `(20, 40)`, `gap` 기본 `(4, 8)`)는 같은 적층 타워로 양쪽 접도면에 연속된 오피스 스트리트월을 세웁니다. 대로의 접도선과 횡단보도만 읽습니다. 필지는 한두 가지 포디움 폭(예: 32x16 블록 기단과 16x16 블록 로비)을 섞고, 포디움 사이 간격은 `gap` 범위 안에 둡니다. 광장형 끊김은 횡단보도에서만 생깁니다. 플래너는 포디움 연속성을 최대화하고, 샤프트 `variants`를 순환하며, 이웃한 두 타워의 높이가 같지 않도록 `floors`에 리듬을 주고, 모든 포디움이 대로 축을 향하게 합니다. 배치는 월드 시드에 대해 결정적입니다. 스트리트월에는 축 정렬된 대로가 필요하고 타워는 높이 한계 안에 있어야 하며, 그렇지 않으면 `world.layout`으로 실패합니다. 지평선 출력(`world_horizon.glb`)은 모든 적층 타워를 창 띠 발광 색조를 가진 20삼각형 셋백 실루엣 프록시로 담고, 이를 메시 하나, 재질 하나, 드로우 콜 하나로 병합합니다. 각 프록시는 타워의 청크 범위 안에 머물러 그 청크가 스트리밍되는 즉시 런타임이 숨기므로 청크 LOD 링 너머에서만 보입니다.

나무는 `std/asset/tree/<species>` 및 `std/asset/street/urban_street_tree`에 정의된 표준 카탈로그 구조물입니다. `traits { tags = [tree]; }` 수종은 자기 수종 id를 별칭으로 가져옵니다(`import "std/asset/tree/english_oak" as english_oak;`). 이런 import는 정착지 대신 월드 나무 컴파일이 소비하며, 구조물 id와 자체 `design` 이름이 `TreeSpeciesMeta`의 해당 수종 행과 일치하지 않으면 `world.import`로 실패합니다. 이후 `poi`나 `scatter`의 `asset`에는 수종 id를 쓰며, scatter에는 `wild_tree`도 쓸 수 있습니다. `wild_tree`는 가져온 수종 중 하나를 바이옴 가중치에 따라 배치마다 고르는 바이옴 팔레트이며, 가져온 수종이 자라지 않는 바이옴에는 아무것도 배치하지 않습니다. 각 배치는 월드 시드·배치 좌표·수종의 해시로 design, 연속 요(yaw) 회전, 등급 범위 내 연속 스케일, X 미러, 숲 등급 수종에 한해 가능한 뿌리 매립을 결정적으로 정하므로 청크·LOD0/1/2 테이퍼 목재 및 부착 수관 클러스터·충돌체·지평선이 모두 하나의 `TreeHierarchy`를 공유합니다. 가로수 외 수종의 버팀뿌리는 경사면 지형에 연속적으로 밀착하고, 살아 있는 나무는 지형 복셀에 단단한 수피 블록을 찍지 않으며, 수관 로브는 아래 지형에 부드러운 천공광 그늘을 투영합니다. 월드가 가져오지 않은 수종의 `poi`·`scatter` 나무 에셋, 그 밖의 `*_tree` id, `wild_tree` POI, 그리고 나열한 바이옴 어디에도 가져온 수종이 자라지 않는 `wild_tree` scatter는 누락된 import를 알려 주며 `world.import`로 실패하므로, 나무 규칙이 아무것도 배치하지 않은 채 조용히 넘어가는 일은 없습니다. `TREE_SCALE_TIERS` 레지스트리는 정착지에 작은 나무만 허용합니다. 현대 광장·골목·보도 그레이트 구덩이에는 가로수 등급인 `urban_street_tree`를, 다른 광장·골목·마당에는 마당 등급인 `orchard_tree`와 `blossom_maple`를 심습니다. 숲 등급 수종으로 해석될 수 있는 모든 scatter는 `avoid` 목록에 `settlements`를 선언해야 하며, 없으면 `world.import`로 실패합니다. 숲 나무의 수관은 정착지 영역·도로·광장을 침범할 수 없습니다. scatter 후보는 제외되고, 정착지와 겹치는 고정 숲 나무 POI는 `world.layout`로 실패합니다. 월드가 가져오지 않은 수종을 장식이 심으려는 정착지는 그 정착지 위치에서 `world.import`로 실패합니다.

정착지 배치는 회전한 풋프린트를 월드 복셀 격자에 맞추므로, 홀수와 짝수 크기 모두 외벽과 장착된 실내가 같은 위치를 공유합니다. 청크 메타데이터는 배치된 건축물의 정확한 그리디 병합 콜라이더 박스를 모두 담습니다. 장착된 구조물의 플레이 메타데이터는 실내 소품 충돌을 유지합니다. 마을 건물에는 작성된 출입구로 걸어 들어갑니다. 포털은 던전과 그 밖의 분리된 공간을 연결할 때 씁니다. 청크 성능 감사는 GLB 바이트 예산을 강제하고, 청크 메타데이터는 전체 박스 배열과 개수를 보고합니다.

농지와 자동 배치 건물은 이웃 정착지의 반경 밖에 있어야 합니다. 회전한 부지의 변이 경계에 닿을 수는 있지만 경계를 넘어갈 수는 없습니다.

도로와 경로의 폭은 0보다 크고 32m 이하여야 합니다. 컴파일러는 경로 탐색 전과 탐색 후, 교량 정렬 후에 도로망을 검사합니다. 지형을 고르고 반 블록을 배치할 때 셀 방문 횟수는 두 작업을 합쳐 월드당 최대 16,810,000회입니다. 같은 셀을 여러 번 방문하면 매번 집계합니다. 한도를 초과하면 도로망의 길이나 폭을 줄이세요.

각 도로와 경로의 경유지 주변 통행 허용 범위는 해당 도로나 경로에만 적용됩니다. 장애물로 인해 경유지 사이에 통행 가능한 길이 없으면 컴파일러가 해당 선언에 `world.layout` 오류를 표시합니다. 경유지를 옮기거나 장애물 사이에 통로를 확보하세요.

### Look

월드의 look은 표준 라이브러리 모듈 `std/core/look/presets`의 프리셋 디자인 하나에서 나옵니다. 하늘, 태양, 하늘과 지면 반사광, 안개, 구름, 노출, 그레이드, 블룸, 블록 조명, 기준 시간대가 여기에 담깁니다. `look { preset = golden_hour; }`는 `GoldenHour` 디자인을 고릅니다. 블록의 다른 필드는 그 프리셋의 태양과 안개를 재정의하고, `clouds` / `valley_mist`는 구름층을 바꾸거나 골짜기 안개를 더합니다. 자체 look 모듈을 가져온 월드는 `preset = mylook.Dusk;`처럼 쓸 수 있으며, 이때 `Dusk`는 std 프리셋의 모든 필드를 선언한 내보낸 디자인이어야 합니다. 알 수 없는 프리셋이나 필드는 해당 줄에서 `world.syntax` 진단으로 실패합니다. 해석된 look은 `.world.json`의 `atmosphere` 레코드에 기록되고 런타임 시간대를 결정합니다.

프리셋과 재정의 필드에는 단위 없는 숫자를 쓸 수 있습니다. 각도에만 `deg`를, 고도에만 `b` 또는 `u`를 쓸 수 있으며 비율은 백분율로도 표현할 수 있습니다. 예를 들어 `coverage = 50%;`는 `coverage = 0.5;`와 같습니다. 안개 밀도는 0 이상이어야 하고 구름 범위와 골짜기 안개 밀도는 0 이상 1 이하여야 합니다.

```text
look {
  preset = golden_hour;
  sun_elevation = 16deg;
  sun_azimuth = 235deg;
  clouds { altitude = 240; coverage = 0.42; }
  valley_mist { altitude = 18; density = 0.28; }
}
```

### 정착지 배치

`plan`은 길의 형태를, `tier`는 규모와 밀도만 정하므로 모든 plan을 모든 tier에서 쓸 수 있습니다. 길은 지형을 따라 휘고 광장에서 만납니다.

- **반경.** `radius`는 0보다 크고 2048 m 이하여야 합니다. 컴파일러가 배치하는 모든 건물은 모서리까지 이 한계를 지켜야 합니다. 빈터 탐색은 지형 안에서만 진행됩니다. 빈 자리가 없는 요청 건물은 건물 이름과 막힌 이유를 담은 `world.layout` 오류로 실패합니다. 허용 범위 안에서 `radius`를 키우거나, 건물을 줄이거나, `at`/`offset`을 직접 지정하세요. 직접 지정한 위치는 그대로 유지됩니다.
- **요청 건물.** 여관, 예배당, 회관 같은 랜드마크는 광장을 바라보는 자리에, 주택은 길을 따라 놓입니다. 자동 배치는 지형 샘플 사이의 구간까지 포함해 길 전체에서 필요한 이격 거리를 확인합니다. 대지는 건물과 마당 크기에 맞춰 나뉩니다.
- **태그 선택.** `buildings { use home : house { alternatives = [lab]; query = { all = [cryo_bay]; }; } }`는 house와 lab 중 조건에 맞는 첫 건물을 선택합니다. 일치하는 건물이 없으면 컴파일이 실패합니다.
- **채움 건물.** 남은 길가는 월드가 가져온 구조물로 채웁니다. `dwelling`, `row_house`, `farmhouse`, `shop` [태그](structures.md#structure-tags)만 반복되며, 랜드마크는 `buildings`에 적은 만큼만 세워집니다. 다양한 마을을 원하면 주택을 여러 종류 가져오세요. `infill = false`는 적은 건물만 남깁니다.
- **소품.** 대지마다 마당이 다릅니다. 대장간에는 석탄과 모루, 여관에는 통과 수레, 오두막에는 텃밭과 허브 화분, 빨랫줄이 놓입니다. 여관, 대장간, 상점은 앞벽에 간판을 걸고, 길보다 높은 문에는 돌계단이 생깁니다. 광장에는 서로 다른 노점과 게시판, 오래된 나무가 들어섭니다. 농지에는 작물, 과수, 목초지가 실제로 그려집니다. `palette = timber_stone`은 마당에 울타리를, 나머지 팔레트는 담장을 두릅니다.
- **거리.** 현대 정착지를 제외하면 큰길의 폭은 4.5~5.5 m, 골목은 3~4 m입니다. 큰길에는 자갈돌 중앙부, 판석 바퀴 자국, 자갈돌 배수로와 솟은 연석이 깔립니다. 골목은 가장자리가 흙으로 닳고, 길섶에서 풀과 잡초, 들꽃이 자라 들어옵니다. 모든 길의 가운데는 포장된 채로 남습니다. `dressing = high`에서는 통, 자루, 장작, 화단, 벤치, 담쟁이가 문을 막지 않고 벽에 붙어 놓입니다. `medium`과 `high`에서는 처마 밑에 등불이 걸리고, 두 벽이 마주 보는 곳에는 3.6 m 이상 높이로 깃발 줄이나 빨랫줄이 길을 가로지릅니다.

`poi`와 `scatter`의 `asset`은 컴파일러가 그릴 수 있어야 합니다. 나무·바위 등 산포 에셋, `village_*` 소품, 그리고 `stall_cloth`, `stall_bakery`, `notice_board`, `sign_tavern`, `sign_forge`, `sign_shop`, `herb_pots`, `laundry_line`, `wheelbarrow`, `hitching_rail`, `wall_lantern`, `barrel_stack`, `grain_sacks`, `split_firewood`, `stone_planter`, `flower_trough`, `wall_ivy`, `wall_moss`, `wall_weeds`, `kerb_stone`, `eave_lantern`, `bunting_short`, `bunting_long`, `laundry_span`, `town_signpost`, `war_banner`, `alarm_bell`, `goblin_war_totem`, `market_stall`을 쓸 수 있습니다. 컴파일러가 이 복셀 소품을 청크에 굽습니다. 알 수 없는 에셋은 그려지지 않으며 감사에 실패합니다.

`ashfox check`는 지형·보행 게이트와 함께 다음 정착지 게이트를 검사합니다.

| 게이트                | 통과 조건                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------------ |
| `lot_occupancy`       | 건축 가능한 대지의 70% 이상에 건물이 있음                                                              |
| `unique_landmarks`    | 랜드마크가 채움 건물로 반복되지 않음                                                                   |
| `authored_radius`     | 컴파일러가 배치한 모든 건물이 `radius` 안에 있음                                                       |
| `settlement_dressing` | 광장 중심물이 하나이고, 빈 농지가 없으며, 여섯 번 이상 요청된 소품 종류가 하나도 놓이지 않는 일이 없음 |
| `drawn_prop_assets`   | 모든 소품과 POI 에셋에 그려지는 형상이 있음                                                            |

## 월드 소품과 키트

자연 소품은 `../structures/nature/`에서 구조물 ID와 같은 별칭으로 가져옵니다. `poi` 또는 `scatter`의 `asset`에는 임포트 별칭 대신 아래 디자인 이름을 지정합니다. 해당 구조물을 가져오지 않으면 `world.import` 오류가 발생합니다.

| 임포트 별칭       | 에셋 디자인                                                             |
| ----------------- | ----------------------------------------------------------------------- |
| `natural_boulder` | `sandstone_rock`, `glacial_boulder`, `granite_boulder`, `mossy_outcrop` |
| `deadfall`        | `oak_log`, `spruce_log`, `mossy_stump`                                  |
| `shrub_hedge`     | `berry_bush`, `boxwood_bush`, `lilac_bush`, `field_hedge`               |

기존 쓰러진 나무 구조물 임포트는 `import "../structures/nature/deadfall.ashfox" as deadfall;`로 바꾸세요. 기존 에셋 디자인은 계속 쓸 수 있습니다. 자연 소품은 컴파일된 구조물의 블록 격자를 지형에 배치합니다.

요새화된 정착지에는 `../structures/civil/`에서 `fort_bastion_tower.ashfox`와 `fort_gatehouse.ashfox`를 각각 같은 이름의 별칭으로 가져옵니다. 월드가 성벽과 도로를 따라 탑과 성문의 위치를 정하고, 컴파일된 키트가 그 위치의 블록을 제공합니다.

교량에는 사용하는 스타일의 키트를 같은 디렉터리에서 가져옵니다. 예를 들어 `style = arch`에는 `import "../structures/civil/bridge_arch.ashfox" as bridge_arch;`를 사용합니다. `timber`, `girder`, `ford`에는 각각 `bridge_timber`, `bridge_girder`, `bridge_ford`가 필요합니다. 컴파일러는 경간과 너비에 맞게 교량 조각을 반복 배치하고, 교각을 최종 지형까지 내립니다.

확장된 교량 경간과 직접 지정한 교량 너비는 각각 최대 2,048블록입니다. 너비를 생략하면 도로 폭을 가장 가까운 정수로 반올림한 값이 적용되며 최소 너비는 1블록입니다. 월드 전체에서 교각과 난간을 포함해 교량 키트 조각을 최대 65,536개까지 배치할 수 있습니다.

## 표면 레코드와 텍스처 레이어

컴파일러는 `std/core/index`에서 기본 레코드를 불러옵니다. 월드에 레코드를 추가하려면 모듈을 가져오세요.
가져온 모듈을 포함해 같은 스키마 안에서는 각 디자인의 이름이 고유해야 합니다.
두 모듈에 같은 이름이 있으면 진단 메시지에 두 파일이 모두 표시됩니다.
`std/asset/`의 표준 에셋은 가져오기나 레코드 해석에 필요할 때 빌드됩니다.

`surface` 디자인은 타일 이름을 텍스처 디자인에 연결합니다. 예를 들어
`std/world/surface/terrain`의 `AlpineCliffSurface`는 `alpine_cliff`를
`textures.alpine_cliff_texture`에 연결합니다. 여기서 `textures`는
`std/world/surface/textures`를 가져올 때 지정한 별칭입니다.
젖음이나 눈에 대한 반응은 표면 플래그로 조절합니다. 타일 연결이 누락되면 컴파일에 실패합니다.

- `surface_texture`는 주기적으로 반복되는 높이 레이어에 색상 램프와 거칠기를 결합합니다.
  같은 표면에는 구조물 메시와 월드 청크가 동일한 텍스처 디자인을 사용합니다.
- `leaf_cluster`는 식물학적 `shape`, 색상 `ramp`, `twig_color`, `density`, `leaf_scale`,
  `seed`, 선택적 `accent`(`berry` 또는 `snow`)와 `translucency`로 알베도, 컷아웃 알파,
  탄젠트 공간 노멀, 캐비티 AO, 거칠기를 갖춘 결정론적 128×128 수종별 잎 클러스터를
  생성합니다. 전체 예시는 `std/world/leaf/canopy`에서 확인하세요.

각 월드는 사용하는 표면과 필요한 경계 표면을 디자인 ID 순으로 정렬해 최대 255개 레이어로 묶습니다.
레이어 번호는 월드나 빌드에 따라 달라질 수 있습니다. 같은 빌드에서 나온 청크 GLB, 텍스처 파일과 매니페스트를 함께 보관하세요.

## 스트리밍 출력

마을 건물 안으로 걸어 들어갈 수 있으며, 실내는 도로 및 지형과 같은 월드 공간에 있습니다. 가장 정밀한 청크 LOD에서는 배치된 건물의 외벽 장식과 창틀, 반투명 유리까지 표현합니다. 더 낮은 청크 LOD에서는 창문을 단순한 면으로 표현합니다. 이 면은 낮에는 햇빛을 반사하고 해가 지면 호박색으로 빛납니다.

Three.js 월드 런타임은 컴파일된 건물 조명과 마을 랜턴의 위치를 사용합니다. 난롯불, 펜던트 조명, 양초는 밝기와 도달 범위가 서로 다릅니다. 실내 조명은 낮에도 켜져 있으며, 실외 랜턴은 해 질 무렵과 밤에 밝아집니다. 랜턴, 화로, 횃불, 벽난로, 감시 봉화처럼 실제 조명에 해당하는 POI 에셋은 야간에 빛을 냅니다. `loadWorld(idOrUrl, { lighting: { maxLights: 8, shadowLights: 2 } })`로 카메라 주변 조명 풀을 설정할 수 있습니다. 시간대가 바뀌면 창문 발광과 환경 반사가 갱신됩니다. Three.js 월드의 후처리에서는 잎과 개구부를 통과하는 햇살과 랜턴 및 난롯불 주변의 부드러운 빛 번짐을 렌더링합니다. 이 효과는 `ultra`와 `high`에서 절반 해상도, `balanced`에서 4분의 1 해상도로 실행되며 `mobile`에서는 꺼집니다.

`<name>.world.json` 매니페스트는 런타임이 스트리밍할 때 따르는 계약입니다. Three.js·Unity·Godot SDK, 렌더 코어, 사이트 빌드는 모두 하나의 fail-closed 와이어 스키마(`schemaVersion: 1`)로 이 매니페스트를 읽습니다. 필수 필드가 없거나 형식이 잘못된 경우, 알 수 없는 최상위 또는 `heightBin` 필드가 있는 경우, `chunkSize * chunksPerAxis`가 `size`와 다른 경우, 청크가 중복되거나 격자를 벗어난 경우에는 어떤 파일도 로드하기 전에 매니페스트를 거부합니다. 바이트 길이가 `samplesPerAxis^2 * 2`가 아닌 `.height.bin`도 거부합니다:

| 필드                                   | 계약                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `heightBin`                            | 모든 `chunks/c_<cx>_<cz>.height.bin`의 디코드 계약: `layout = "column_top_u16"`, `samplesPerAxis`, `spacing`, `decodeMin`, `decodeMax`. 각 파일은 `z`가 바깥쪽인 행 우선 순서로 `samplesPerAxis^2`개의 리틀엔디언 u16 값을 담으며 `chunkOrigin + (i + 0.5) * spacing`의 LOD0 복셀 컬럼 하나에 대응합니다. 값 `v`는 강 침식을 포함한 렌더 컬럼 상단 `decodeMin + v / 65535 * (decodeMax - decodeMin)`으로 디코드되므로 지면 스냅과 물리가 보이는 복셀 계단 위에 정확히 서게 됩니다. 디코드에는 반드시 `heightBin.decodeMin`/`decodeMax`만 사용하세요. 월드·청크의 `heightMin`/`heightMax`는 디코드 범위가 아니라 고도 범위입니다. |
| `horizonFile`                          | `world_horizon.glb`는 단일 드로우 콜이며 어떤 지평선 삼각형도 청크 경계를 넘지 않도록 청크 풋프린트 단위로 메시를 생성합니다. 런타임은 스트리밍된 각 청크 풋프린트 안의 지평선 삼각형을 제외하므로 거친 지평선이 로드된 청크 지형 아래에서 그려지지 않습니다.                                                                                                                                                                                                                                                                                                                                                                    |
| `worldState.life.smoke`                | 불이 타는 굴뚝이나 야외 모닥불마다 하나씩 있는 연기 위치입니다. 연기가 나오는 `position`과 `radius`, `kind = forge \| hearth`, 시간대별 0~1 세기 `levels`를 담습니다. 컴파일된 불이 없는 건물에는 없습니다.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `ambience`                             | `std/core/ambience/presets`에서 해석된 선언적 월드 오디오입니다. `emitters`(`preset`·`stageMask`·`gainScale`·실내 `enclosure` 인덱스 또는 `-1`을 가진 `point`/`box`/`polyline` 볼륨), `enclosures`(`space`·`openness`·대칭 인접 방 인덱스 `adjacent`를 가진 실내 공간 박스), 실내 공간과 겹치지 않도록 잘린 야외 `beds`, 참조된 `presets` 레이어 정의, 선택적 실내 잔향 임펄스 응답 자산 ID `reverb`를 담습니다. 게임 팩은 참조된 모든 프리셋 레이어와 잔향 IR을 `kind: "sound"` 항목으로 내보냅니다.                                                                                                                            |
| `worldState.life.residents`, `animals` | 시간대별로 출발점에 돌아오는 보행 경로 `loops`입니다. 주민은 자기 집 문 앞에서, 동물은 자기 마당 안에서 출발합니다. 모든 걸음은 벽, 울타리, 소품을 피합니다. `stops[].at`은 `points`의 인덱스이며 `activity`, `facingDeg`, `dwellS`를 더합니다. 해당 시간대 경로가 없는 주민은 실내에 있습니다.                                                                                                                                                                                                                                                                                                                                  |
| `worldState.life.flocks`               | 가장 높은 지붕 위를 도는 새 떼의 `center`, `radius`, `count`, `stages`입니다.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `chunks[].lodDistances`                | 청크 GLB의 LOD 메타데이터와 동일한 미터 단위 `[LOD0, LOD1, LOD2]` 전환 거리입니다. 어떤 `chunk_size`에서도 카메라 아래 청크가 LOD0을 유지하도록 청크 중심이 아니라 카메라에서 청크 바운드(`boundsMin`/`boundsMax`)까지 거리로 측정합니다.                                                                                                                                                                                                                                                                                                                                                                                        |

야외 앰비언스 베드는 `min`과 `max` 범위 안에서 모든 `clipPlanes` 항목을 만족하는 지점을 포괄합니다. 각 항목은 `[nx, ny, nz, offset]` 형태이며 `nx*x + ny*y + nz*z <= offset`을 요구합니다. 대로의 베드는 대각선 도로를 포함해 컴파일된 전면선과 경사를 따릅니다.

광장과 정착지의 오디오 베드는 같은 프리셋을 사용해도 범위와 재생 시간대를 따로 유지합니다. 한 구역 규칙에서 같은 프리셋을 여러 번 지정하면 해당 프리셋의 재생 시간대를 합칩니다.

월드에 생활 메타데이터가 있으면 Three.js SDK가 연기, 새, 주민과 동물을 움직입니다. 주민은 월드의 `npcs/` 사이드카에서 원형마다 하나의 베이크 애니메이션 군중으로 그려지고, 정차점에 따라 `idle`, `walk`, `sit`, `work` 클립을 재생하며, 해가 진 뒤에는 등불을 들기도 합니다. 월드 로더가 매니페스트 옆의 사이드카를 함께 가져오며, 사이드카가 빠진 주민 월드는 불러오기에 실패합니다. 앉는 정차점에는 월드 좌표의 벤치 접촉점 `seat`가 있으며, `at` 인덱스는 걸어서 도달하는 지점을 가리킵니다. 매 프레임 월드 핸들의 `update(dt, camera)`를 호출하고 월드를 내릴 때 `dispose()`를 호출하세요. 날씨의 바람은 월드 X축의 양의 방향으로 붑니다. 웹 미리보기는 월드의 기본 시간대에서 생활 애니메이션을 재생합니다.

멀리 보이는 고산 절벽은 암석 지층마다 색조가 다르며, Three.js의 대기 효과가 먼 능선을 하늘과 자연스럽게 이어 줍니다. 밤에는 하늘이 남색을 띠고 마을 등불이 더 넓은 지면과 주변 벽을 밝힙니다.

{{source-code:0}}
