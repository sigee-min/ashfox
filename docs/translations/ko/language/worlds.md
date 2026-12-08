# 월드 문법 레퍼런스

네이티브 월드 파일은 `assets/worlds/` 아래에 `ashfox 1` 헤더와 `world <name> { ... }`를 선언하며, 결정론적 청크 기반 순수 복셀 `ℤ³` GLB 지형, 컬럼별 `.height.bin` 지면 높이, `.nav.bin` 보행 가능 마스크, `world_horizon.glb`(지형 드로우 1회 + 수면이 있을 때 수면 드로우 1회), 선택적 `world_canopy.glb`, `<name>.world.json` 매니페스트로 컴파일됩니다. 지형과 지평선 메시에는 정점 색이나 구운 조명이 없으며 알베도는 지형 아틀라스에서 오므로(바이옴 색조는 아틀라스 타일 변형에 포함), 그림자·앰비언트 오클루전·전역 조명은 렌더링 엔진이 담당합니다. 수면은 각 지형 LOD 노드 아래의 `<lod>_water` 자식 노드로(정규 `ashfoxTier` / `ashfoxLod` 단계에서 지형과 수면이 함께 전환되도록) 그리고 지평선 노드 아래에(청크 수면과 평면을 공유하지 않도록 수면 아래 0.125 낮춰) 별도 메시로 출력됩니다. 정점 색 없이 `TEXCOORD_0` 월드 공간 UV, `TANGENT`, 금속성 0·`extras.ashfoxWater` 파라미터·알파 블렌딩·잔물결 노멀 맵을 가진 `world_water` 재질을 사용하므로 엔진이 수심을 직접 셰이딩합니다. 모든 청크 GLB는 사본을 내장하는 대신 공용 2의 거듭제곱 지형 아틀라스(`chunks/textures/terrain_base.png`, `terrain_mr.png`, `terrain_normal.png`, 매니페스트 `textureFiles`에 등재)를 상대 URI로 참조하므로 청크 옆에 함께 배포하세요. 각 블록의 아틀라스 변형과 방향은 정수 월드 좌표와 월드 시드의 해시로 결정되어 청크나 인접 블록에 의존하지 않습니다. LOD0에서는 보이는 모든 블록 면이 정수 `ℤ³` 복셀 격자의 독립 쿼드로 아틀라스 타일 하나를 표시하며(상면은 블록당 하나, 측면 벽은 블록당·1 m 월드 층당 하나: 표면 캡 → 흙 → 깊이에 따른 돌), 면들은 항상 공유 모서리에서 맞닿습니다. LOD1과 LOD2는 같은 블록 격자의 2 m·4 m 슈퍼 복셀로 각 셀이 하위 최고 블록을 자체 높이 단계로 올림해 거친 LOD가 LOD0 아래로 내려가거나 없는 지형을 보이지 않습니다. 표면은 각 면에 기록된 타일 레이어를 사용해 공용 지형 텍스처 배열을 샘플링합니다. 청크 경계의 벽은 인접 청크의 LOD0 상단까지 내려가 서로 다른 LOD의 인접 청크 사이에 틈이 생기지 않으며 월드 외곽은 4블록 깊이 벽으로 닫힙니다. 지평선은 각 셀 아래 최저 블록을 취해 스트리밍 지형 위로 솟지 않습니다. 청크 LOD는 카메라에서 바운딩 스피어 최근접점까지의 거리로 전환되며, 매니페스트 `lodDistances`(1 m 블록 기준 `[0, 40, 80]`, 블록 크기에 비례)와 각 청크 루트의 정규 `extras.ashfoxLod` 메타데이터가 같은 링을 표현합니다.

텍스처가 적용된 지형을 스트리밍하려면 Ashfox SDK 월드 로더를 사용하세요. 로더는 지형 텍스처를 배열로 바인딩하고 LOD 전환 시에도 각 면의 레이어를 샘플링합니다. 일반 glTF 뷰어에서는 청크 지형이 중립적인 돌 재질로 표시됩니다. 패킹된 UV가 있는 소품, 식생, 구조물 메시는 glTF 뷰어에서도 텍스처가 표시됩니다. 잔디 지형은 윗면에 풀잎 텍스처를 사용하고 노출된 측면에는 흙 전환부를 따로 표시합니다.

## 루트 계약

| 블록 / 필드 | 계약 |
| --- | --- |
| `terrain { ... }` | `size`, `chunk_size`, `streaming`, `sea_level`, `ocean_floor`, `seed`, `edge = landlocked \| ocean`(어느 `region`이든 `basin`/`alpine_valley`/`canyon`을 쓰면 기본 `landlocked`, 아니면 `ocean`), `erosion { hydraulic; thermal; }`, `hydrology { rivers; lakes; }` |
| `atmosphere { ... }` | `preset = golden_hour \| clear_day \| overcast \| twilight`, `sun_elevation`, `sun_azimuth`, `fog_color`, `fog_density`, 선택 `clouds { altitude; coverage; }`, 선택 `valley_mist { altitude; density; }` |
| `region <name> { ... }` | `landform = continent \| island \| archipelago \| basin \| alpine_valley \| canyon \| caldera \| ridged_spire`, `at = (x, z)`, `radius`, `elevation`, `climate = tundra \| temperate \| arid \| tropical \| volcanic`, `blend`, 선택 `[0, 1]` 조절값: `coastal_plain` (`0.45`), `coast_warp` (`0.30`), `ruggedness` (`0.50`) |
| `settlement <name> { ... }` | `at`, `radius`, `safe_zone`, `tier = hamlet \| village \| town \| walled_city \| metropolis`, `fortified = true \| false`, `palette = timber_stone \| masonry_slate \| stucco_tile \| concrete_glass \| modular_alloy`, `districts = [...]`, `infill = true \| false`, `vista_target`, `plan = plaza_ring \| crossroads \| main_street \| hillside \| grid \| citadel`, `center = well \| fountain \| hearth \| market_square \| none`, `dressing = low \| medium \| high`(`AshfoxSettings.world.village`로 재정의 가능), `flatten { blend; elevation?; }`, `buildings { <import> [as <alias>] [{ at \| offset; facing; }]; ... }` |
| `road <name> { ... }` | `from`, `through = [...]`, `to`, `width`, `max_slope`, `surface = cobble \| dirt \| stone \| gravel \| sand` |
| `route <name> { ... }` | `kind = trade \| patrol \| ferry \| trail \| caravan`, `from`, `through`, `to`, `width`, `max_slope`, `surface` |
| `bridge <name> { ... }` | `on = <road>`, `at = (x, z)`, `span`, `width?`, `style = arch \| timber` |
| `cave <name> { ... }` | `profile = karst_cavern \| timbered_mine \| masonry_vault \| bored_tunnel`, `entrance = (x, [y,] z)`, `exit? = (x, [y,] z)`, `path = [...]`, `radius`, `height?`, `connect_roads = true \| false`, `water_level?`, `lighting = torch \| lantern \| crystal \| strip \| none`, 중첩 `chamber <id> { at; size; skylight?; pillars = natural \| timber \| masonry \| concrete \| none; }`, 중첩 `branch <id> { from; exit?; path?; radius?; height?; }` |
| `poi <name> { ... }` | `asset`, `at = (x, [y,] z)`, `facing`, `scale` |
| `landmark <name> { ... }` | `kind = spire_ruin \| citadel \| ancient_tree \| monolith \| lighthouse`, `at`, `elevation`, `visibility_from = [...]` |
| `zone <name> { ... }` | `kind`, `bounds = ((minX, minZ), (maxX, maxZ))`, `danger`, `patrol_routes = [[(x, z), ...], ...]`, `encounter { cooldown; max_active; entry <model> { weight; count; time; crowd?; } }` |
| `scatter <name> { ... }` | `asset`, `biome = any \| [<biome id>, ...]`(기본 `any`; 정확한 ID 목록은 아래 참조), `climate?`, `density`, `min_spacing`, `avoid = [settlements, roads, routes, water, cliffs]`, `scale`, `seed`, 선택 `cluster { radius; count; spacing; }` |

`scatter`의 `biome` ID는 닫혀 있으며 정확히 일치해야 합니다: `ocean_floor`, `beach_sand`, `temperate_grass`, `temperate_forest`, `alpine_rock`, `snow_peak`, `tundra`, `desert_sand`, `savanna`, `tropical_rainforest`, `volcanic_basalt`, `riverbed`, 또는 `any`. 그 외의 이름(예: `forest`나 `grassland`)은 `world.syntax` 오류로 실패하며 유효한 ID 목록을 안내합니다.

빌드 예산은 파싱 시점에 `world.syntax`로 검증되는 닫힌 범위입니다: `terrain size`는 `64u`..`2048u`(지평선은 축당 최대 128컬럼 유지), 하이트필드는 축당 최대 1025샘플(`size / chunk_size * chunk_quads + 1`), LOD0 지형은 축당 최대 1024컬럼(`chunk_size`가 64 이하이면 1 m 컬럼 메시 생성), 모든 작성 고도(`sea_level`, `ocean_floor`, region·world·settlement·landmark `elevation`)는 `[-512, 512]` 범위 안이어야 합니다.

월드의 `import` 문은 상대 구조물 원본(`import "../structures/tavern.ashfox" as tavern;`)을 지정하고 정착지 `buildings { ... }`가 소비합니다. 비-상대 경로, 해석 불가, 크기 없는 구조물, 미사용 import, 또는 import를 가리키지 않는 건물 항목은 `world.import`로 실패합니다. 배치 풋프린트는 가져온 구조물이 선언한 `size`(`facing`으로 회전한 가로×깊이)이며 별도로 작성하지 않습니다. 겹치는 배치는 `world.layout`으로 실패합니다. 선언적 정착지는 장르 중립적인 `Street Graph -> Blocks -> Parcels` 도시·농촌 솔버로 컴파일되어 티어(`hamlet`..`metropolis`), 다중 구역(`citadel_acropolis`, `civic_plaza`, `market_ward`, `artisan_residential`, `harbor_quay`, `rural_homestead`, `outskirts_farmland`), 계단식 석조 옹벽과 보행 가능한 `stepped_alley` 돌계단, 망루와 도로 관통 성문이 있는 연속 성벽, 항구 부두·선착장, 석조 기단과 그리디 `Box` 콜라이더를 갖춘 복셀 베이크 구조물 대지, 스카이라인 피라미드 매싱, 출입구-도로 내비게이션 연결을 지원합니다. 모든 작성 좌표는 지형 정사각형 `[-size/2, size/2)` 안에 있어야 하며 벗어나면 `world.bounds`로 실패합니다. 모든 런타임 SDK의 존 `rollEncounter` 헬퍼는 동일한 xorshift32 난수 롤을 공유합니다.

정착지 배치는 회전한 풋프린트를 월드 복셀 격자에 맞추므로, 홀수와 짝수 크기 모두 외벽과 장착된 실내가 같은 위치를 공유합니다. 청크 메타데이터는 배치된 건축물의 정확한 그리디 병합 콜라이더 박스를 모두 담습니다. 장착된 구조물의 플레이 메타데이터는 실내 소품 충돌을 유지합니다. 마을 건물에는 작성된 출입구로 걸어 들어갑니다. 포털은 던전과 그 밖의 분리된 공간을 연결할 때 씁니다. 청크 성능 감사는 GLB 바이트 예산을 강제하고, 청크 메타데이터는 전체 박스 배열과 개수를 보고합니다.

### 정착지 배치

`plan`은 길의 형태를, `tier`는 규모와 밀도만 정하므로 모든 plan을 모든 tier에서 쓸 수 있습니다. 길은 지형을 따라 휘고 광장에서 만납니다.

- **반경.** `radius`는 컴파일러가 배치하는 모든 건물이 모서리까지 지켜야 하는 한계입니다. 빈 자리가 없는 요청 건물은 건물 이름과 막힌 이유를 담은 `world.layout` 오류로 실패합니다. `radius`를 키우거나, 건물을 줄이거나, `at`/`offset`을 직접 지정하세요. 직접 지정한 위치는 그대로 유지됩니다.
- **요청 건물.** 여관, 예배당, 회관 같은 랜드마크는 광장을 바라보는 자리에, 주택은 길을 따라 놓입니다. 대지는 건물과 마당 크기에 맞춰 나뉩니다.
- **채움 건물.** 남은 길가는 월드가 가져온 구조물로 채웁니다. `dwelling`, `row_house`, `farmhouse`, `shop` [역할](structures.md#structure-role)만 반복되며, 랜드마크는 `buildings`에 적은 만큼만 세워집니다. 다양한 마을을 원하면 주택을 여러 종류 가져오세요. `infill = false`는 적은 건물만 남깁니다.
- **소품.** 역할마다 마당이 다릅니다. 대장간에는 석탄과 모루, 여관에는 통과 수레, 오두막에는 텃밭과 허브 화분, 빨랫줄이 놓입니다. 여관, 대장간, 상점은 앞벽에 간판을 걸고, 길보다 높은 문에는 돌계단이 생깁니다. 광장에는 서로 다른 노점과 게시판, 오래된 나무가 들어섭니다. 농지에는 작물, 과수, 목초지가 실제로 그려집니다. `palette = timber_stone`은 마당에 울타리를, 나머지 팔레트는 담장을 두릅니다.

`poi`와 `scatter`의 `asset`은 컴파일러가 그릴 수 있어야 합니다. 나무·바위 등 산포 에셋, `village_*` 소품, 그리고 `stall_cloth`, `stall_bakery`, `notice_board`, `sign_tavern`, `sign_forge`, `sign_shop`, `herb_pots`, `laundry_line`, `wheelbarrow`, `hitching_rail`, `wall_lantern`, `town_signpost`, `war_banner`, `alarm_bell`, `goblin_war_totem`, `market_stall`을 쓸 수 있습니다. 이들은 같은 이름의 쇼케이스 모델이 아니라 청크에 구워지는 복셀 버전입니다. 알 수 없는 에셋은 그려지지 않으며 감사에 실패합니다.

`ashfox check`는 지형·보행 게이트와 함께 다음 정착지 게이트를 검사합니다.

| 게이트 | 통과 조건 |
| --- | --- |
| `lot_occupancy` | 건축 가능한 대지의 70% 이상에 건물이 있음 |
| `unique_landmarks` | 랜드마크가 채움 건물로 반복되지 않음 |
| `authored_radius` | 컴파일러가 배치한 모든 건물이 `radius` 안에 있음 |
| `settlement_dressing` | 광장 중심물이 하나이고, 빈 농지가 없으며, 여섯 번 이상 요청된 소품 종류가 하나도 놓이지 않는 일이 없음 |
| `drawn_prop_assets` | 모든 소품과 POI 에셋에 그려지는 형상이 있음 |

Three.js 월드 런타임은 컴파일된 건물 조명과 마을 랜턴의 위치를 사용합니다. 난롯불, 펜던트 조명, 양초는 밝기와 도달 범위가 서로 다릅니다. 실내 조명은 낮에도 켜져 있으며, 실외 랜턴은 해 질 무렵과 밤에 밝아집니다. 랜턴, 화로, 횃불, 벽난로, 감시 봉화처럼 실제 조명에 해당하는 POI 에셋은 야간에 빛을 냅니다. `loadWorld(idOrUrl, { lighting: { maxLights: 8, shadowLights: 2 } })`로 카메라 주변 조명 풀을 설정할 수 있습니다. 시간대가 바뀌면 창문 발광과 환경 반사가 갱신됩니다. 햇살은 컴파일된 방의 개구부를 통과하며 태양 방향을 따르고, 흐린 날에는 약해집니다.

## 스트리밍 출력

`<name>.world.json` 매니페스트는 런타임이 스트리밍할 때 따르는 계약입니다:

| 필드 | 계약 |
| --- | --- |
| `heightBin` | 모든 `chunks/c_<cx>_<cz>.height.bin`의 디코드 계약: `layout = "column_top_u16"`, `samplesPerAxis`, `spacing`, `decodeMin`, `decodeMax`. 각 파일은 `z`가 바깥쪽인 행 우선 순서로 `samplesPerAxis^2`개의 리틀엔디언 u16 값을 담으며 `chunkOrigin + (i + 0.5) * spacing`의 LOD0 복셀 컬럼 하나에 대응합니다. 값 `v`는 강 침식을 포함한 렌더 컬럼 상단 `decodeMin + v / 65535 * (decodeMax - decodeMin)`으로 디코드되므로 지면 스냅과 물리가 보이는 복셀 계단 위에 정확히 서게 됩니다. 디코드에는 반드시 `heightBin.decodeMin`/`decodeMax`만 사용하세요. 월드·청크의 `heightMin`/`heightMax`는 디코드 범위가 아니라 고도 범위입니다. |
| `horizonFile` | `world_horizon.glb`는 단일 드로우 콜이며 어떤 지평선 삼각형도 청크 경계를 넘지 않도록 청크 풋프린트 단위로 메시를 생성합니다. 런타임은 스트리밍된 각 청크 풋프린트 안의 지평선 삼각형을 제외하므로 거친 지평선이 로드된 청크 지형 아래에서 그려지지 않습니다. |
| `worldState.life.smoke` | 불이 타는 굴뚝이나 야외 모닥불마다 하나씩 있는 연기 위치입니다. 연기가 나오는 `position`과 `radius`, `kind = forge \| hearth`, 시간대별 0~1 세기 `levels`를 담습니다. 컴파일된 불이 없는 건물에는 없습니다. |
| `worldState.life.soundZones` | 대장간, 선술집, 예배당, 광장, 농장 마당, 정착지 전체에서 들리는 소리입니다. `position`, 최대 음량 범위 `innerRadius`, 소리가 사라지는 `radius`, 음향 공간 `space`, 그리고 `cue`·`gain`·시간대별 `levels`로 된 `layers`를 담습니다. `everyS`가 있는 레이어는 가끔 재생되고 나머지는 반복됩니다. 월드는 소리 이름만 정하며 실제 소리는 게임이 제공합니다. |
| `worldState.life.residents`, `animals` | 시간대별로 출발점에 돌아오는 보행 경로 `loops`입니다. 주민은 자기 집 문 앞에서, 동물은 자기 마당 안에서 출발합니다. 모든 걸음은 벽, 울타리, 소품을 피합니다. `stops[].at`은 `points`의 인덱스이며 `activity`, `facingDeg`, `dwellS`를 더합니다. 해당 시간대 경로가 없는 주민은 실내에 있습니다. |
| `worldState.life.flocks` | 가장 높은 지붕 위를 도는 새 떼의 `center`, `radius`, `count`, `stages`입니다. |

월드에 생활 메타데이터가 있으면 Three.js SDK가 연기, 새, 주민과 동물의 대체 모델을 애니메이션합니다. 매 프레임 월드 핸들의 `update(dt, camera)`를 호출하고 월드를 내릴 때 `dispose()`를 호출하세요. 날씨의 바람은 월드 X축의 양의 방향으로 붑니다. 웹 미리보기는 월드의 기본 시간대에서 생활 애니메이션을 재생합니다.
| `chunks[].lodDistances` | 청크 GLB의 LOD 메타데이터와 동일한 미터 단위 `[LOD0, LOD1, LOD2]` 전환 거리입니다. 어떤 `chunk_size`에서도 카메라 아래 청크가 LOD0을 유지하도록 청크 중심이 아니라 카메라에서 청크 바운드(`boundsMin`/`boundsMax`)까지 거리로 측정합니다. |

{{source-code:0}}
