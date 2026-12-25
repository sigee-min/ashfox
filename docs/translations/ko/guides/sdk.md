# 런타임 SDK (`--sdk three|bevy`)

Ashfox는 컴파일된 빌드 산출물과 함께 Three.js와 Bevy 0.20.1 런타임 래퍼를 생성합니다. 다른 엔진은 표준 glTF 2.0/GLB, PNG, WAV/OGG 파일을 직접 불러옵니다.

## 설치

`ashfox build`에 `--sdk` 옵션을 전달하세요(쉼표 구분 또는 반복 지정 가능):

{{source-code:0}}

또는 `.ashfoxworkspace`에 `sdk` 배열을 선언할 수 있습니다(기본값 `[]`):

{{source-code:1}}

생성된 파일은 `<build.directory>/sdk/` 아래에 결정론적으로 저장됩니다.

| 타겟    | 생성 파일                                                                                                                                         | 런타임 역할                                                                                                                                  |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `three` | `ashfox-three.ts`, `basis_transcoder.js`, `basis_transcoder.wasm`, `THIRD_PARTY_NOTICES.basis-transcoder.md`                                      | `GLTFLoader` + `MeshoptDecoder`, LOD, 훅, 큐, 풀링된 3D 오디오·VFX, GPU-BAT 군중, 스트리밍 월드, 대기·후처리 파이프라인, `getStats()` |
| `bevy`  | `bevy/` 워크스페이스(`Cargo.toml`, `Cargo.lock`, `src/lib.rs`, `src/hooks.rs`, `foundation/`, `streaming/`, `look/`, `animation/`, `examples/*.rs`) | Bevy `=0.20.1`용 `AshfoxPlugins`, 기본 헤드리스 서버 프로필, GLB 정규화와 네이티브 룩 바인딩을 포함하는 선택적 `client` 기능                 |

### Three.js

`<build.directory>/sdk/`의 `ashfox-three.ts`를 임포트하세요. 외부 런타임 의존성은 `three`뿐입니다. KTX2 텍스처를 쓰는 월드를 불러올 때는 `basis_transcoder.js`와 `basis_transcoder.wasm`을 앱 옆에서 함께 제공하세요.

### Bevy 0.20.1

생성된 `bevy/` 디렉터리는 Rust `1.97.1`과 `bevy = "=0.20.1"`을 대상으로 하는 독립 Cargo 워크스페이스입니다. `AshfoxPlugins`는 `AshfoxAssetsPlugin`, `AshfoxOriginPlugin`, `AshfoxStreamingPlugin`, `AshfoxCollisionPlugin`, `AshfoxLookPlugin::new()`, `AshfoxAnimationPlugin`, `AshfoxRuntimePlugin` 일곱 개를 한 번씩 등록합니다.

| 프로필 | 기능                           | `bevy_render` / `bevy_pbr` / `bevy_gltf` / `meshopt` 포함 여부                                     |
| ------ | ------------------------------ | -------------------------------------------------------------------------------------------------- |
| 서버   | 기본값 / `--no-default-features` | 아니요                                                                                             |
| 클라이언트 | `--features client`            | 예 (`ashfox-bevy-foundation/client`, `ashfox-bevy-look/render`, `ashfox-bevy-streaming/render`)    |

네이티브 클라이언트 프로필에서는 `AssetPlugin`보다 먼저 `register_ashfox_glb_source`를 호출하세요. `ashfox-bevy-look`의 `init_asset::<Image>()`가 `TonemappingLuts` 자리표시자를 초기화하지 않도록 `AshfoxPlugins`는 `AssetPlugin` 다음, `CorePipelinePlugin` / `PbrPlugin` 전에 추가합니다.

## 첫 월드

### Three.js

{{source-code:2}}

- `actor.anchors`와 `actor.getAnchor(id)`는 GLB의 `anchor_<id>` 노드를 반환합니다([엔진 계약](#engine-contract) 참고).
- `actor.colliders`는 `.hooks.json` 또는 `manifest.json`의 `capsule` / `box` 콜라이더 세트를 노출합니다.
- `actor.getHitZone(collider)`는 해당하는 `hitzone` 메타데이터(`id`, `bone`, `multiplier`, `tag`)를 반환합니다.
- `actor.setDamageState(state)`(`"intact" | "damaged" | "destroyed"`)는 손상 상태 변형을 전환하고 `"damage_state"` 이벤트 큐를 발생시킵니다.
- `actor.equip(socket, assetId)`(`null` 지정 시 해제)는 선언된 소켓 앵커에 장비를 착탈합니다.
- `actor.lod`는 표준 `ashfoxTier` 티어(`0`, `1`, `2`)가 있을 때 `THREE.LOD` 그룹을 노출합니다.
- `runtime.update(dt, cameraOrPos?)`는 거리 기반 LOD 스로틀링으로 애니메이션 믹서를 갱신하면서 큐 타이머는 항상 실제 `dt`로 진행합니다.
- `runtime.createCrowd(id, maxCount, { world })`는 베이크된 `<name>.bat.bin`과 `<name>.bat.json` 군중(`settings { crowd = true; }`)을 메시당 하나의 GPU 인스턴스 배치로 렌더링하며 `play(index, clip, ...)`와 `setInstanceColor(index, r, g, b)`를 지원합니다.
- `runtime.spawnVfx(id, anchor)`는 `kind: "vfx"` 항목을 찾아 `stop()`이 있는 핸들을 반환합니다.

### Bevy 0.20.1

생성된 `bevy/` 워크스페이스에서 헤드리스 서버 프로필이나 네이티브 클라이언트 예제를 실행할 수 있습니다.

{{source-code:3}}

헤드리스 프로필에서는 `build_server_app(asset_plugin)`이 `MinimalPlugins`, `AssetPlugin`, `AshfoxPlugins`를 구성합니다. 클라이언트 프로필에서는 `AssetPlugin`보다 먼저 정규화 GLB 소스를 등록하고, `AshfoxWorldPhase::Active`로 전환한 뒤 `spawn_gltf_instance`로 씬을 생성합니다.

{{source-code:4}}

- `spawn_gltf_instance`는 `GltfAssetLabel::Scene(index).from_asset(path)`를 `WorldAssetRoot`로 불러와 `AshfoxInstanceMap`에 `AssetKey -> Entity`를 기록하고 `AshfoxInstanceReady`를 발생시킵니다.
- 기존 `AssetKey`를 교체하면 단조 증가 소유자 토큰으로 이전 엔티티를 안전하게 디스폰합니다.
- `AshfoxAnimationPlugin`은 `AshfoxGraphCache`로 `AnimationGraph` 핸들을 공유하고 `ActorLayer::{Base, Upper, Full}`, `AshfoxAnimationCue`, `AshfoxSet::SocketSync` 소켓 동기화를 지원합니다.
- `AshfoxChangeQueue`는 `(generation, key, label)` 변경을 중복 제거해 `AshfoxSet::SpawnBudget`에서 `AshfoxChangeDispatched`를 한 번씩 발행합니다.

## 조명과 날씨

### Three.js

- `loadWorld(idOrUrl, { lighting: { maxLights, shadowLights }, quality })`로 카메라 주변 조명 풀과 품질 단계(`ultra`, `high`, `balanced`, `mobile`)를 설정합니다.
- `world.setTimeStage(stage)`와 `world.setWeather(preset)`으로 시간대(`dawn`, `noon`, `golden_hour`, `night`)와 날씨 프리셋을 바꾸고, `world.getActiveNightLights()`로 활성 야간 조명을 가져옵니다.
- `world.setWetness(partial)`, `world.getWetness()`, `world.queryWetExposureAt(wx, wy, wz)`로 강우 젖음을 관리합니다. 정적 산포는 내보낸 원점에서 월드 로컬 Y로 0.5 m 위의 노출을 샘플링합니다.
- `createAshfoxWorldAtmosphere`가 하늘 돔, 구름, Rayleigh/Mie 산란, CSM을 구동하고 `createPostGraph`가 후처리 파이프라인을 실행합니다.
- 점광원 그림자는 품질 단계별로 프레임당 갱신할 큐브 면 수를 제한합니다(`mobile` 0, `balanced` 2, `high` 3, `ultra` 6). 캐스터가 이동하거나 스트리밍 또는 LOD가 바뀌기 전까지는 정적인 면을 재사용합니다. 렌더링 전에 프레임마다 `world.update(dt, camera)`를 한 번 호출하세요.

### Bevy 0.20.1

- `plan_world_look_from_json`은 `.world.json` 바이트에서 지정한 `LookStage`(`Dawn`, `Noon`, `GoldenHour`, `Night`)의 검증된 `AshfoxLookPlan`을 만듭니다. 활성 플랜은 `AshfoxLookRegistry`에 저장합니다.
- 관리할 엔티티에는 `AshfoxLookCamera`, `AshfoxLookSun`, `AshfoxLookSceneRoot`, 그리고 선택적으로 `AshfoxLookEnvironmentMaps`를 붙입니다.
- `render` 기능(`client`에 포함)을 켜면 `AshfoxLookPlugin`이 `DirectionalLight`, 물리 하늘/구름 및 40m 청정 대기 고도 안개, 공유 AgX 디스플레이 변환, 가산 HDR 블룸, `Exposure`, Ashfox가 소유한 재질의 발광 배율, 젖음/물웅덩이/물/유리 확장, 전용 카메라 IBL(`AtmosphereIbl` 또는 호출자 제공 큐브맵)을 바인딩합니다.
- 물은 Bevy의 화면 공간 투과로 뒤쪽 장면을 읽으므로 카메라에 `DepthPrepass`와 `ScreenSpaceTransmission`이 필요합니다. 플러그인은 모든 `AshfoxLookCamera`에 둘 다 추가하며, 직접 설정한 `ScreenSpaceTransmission`은 유지합니다. 둘 중 하나라도 없는 카메라는 물을 그리지 않습니다. 태그가 붙은 카메라는 `AshfoxLookDiagnostics`에 `MissingWaterInput`으로 보고됩니다. 물의 광학값은 각 물 메시가 `bodyIndex`로 가리키는 월드의 `water[]` 레코드에서 옵니다. 레코드가 없는 메시는 그리지 않으며 같은 방식으로 보고됩니다.

## 스트리밍

### Three.js

- `runtime.loadWorld(idOrUrl)`는 게시된 월드를 매니페스트 id나 `current.json` URL로 불러오고, 시작 지점의 화면이 갖춰지면 완료됩니다.
- 타일은 `world.update(dt, camera)`에 넘긴 카메라를 따라 로드되고 해제됩니다. `world.streamAround(cameraOrPos)`는 그 위치의 화면이 갖춰지면 완료되며, `world.shownTiles()`, `world.onTile(listener)`, `world.stats()`로 그려지는 상태를 확인합니다.
- `world.findPath`, `world.isWalkableAt`, `world.heightAt`, `world.sampleVerticalSpanAt`은 로드된 가장 세밀한 지형을 대상으로 조회합니다.
- `world.dispose()`는 모든 타일을 해제하고 GPU 리소스를 반환합니다.

### Bevy 0.20.1

- `AshfoxAssetsPlugin`은 `manifest.json`, `.world.json`, `.meta.json`용 비동기 `AssetLoader`를 등록하고 `AshfoxAssetTracker`로 상태(`Pending`, `Ready`, `Failed`, `Cancelled`)를 추적합니다.
- `AshfoxOriginPlugin`은 `GridCell`과 `f64` `CellLocalOffset`으로 부동 원점을 보정합니다.
- `AshfoxStreamingPlugin`은 `WorldGrid::from_world_manifest`로 `WorldGrid`를 만들고 `AshfoxStreamingAnchor` 주변에서 `TierRadii` 히스테리시스를 사용해 `Horizon -> Coarse -> Full` 단계를 스트리밍합니다.
- `AshfoxCollisionPlugin`은 엔진 중립적인 셀 로컬 조회(`query_height_at`, `query_walkable_at`, `query_box_colliders_at`, `query_subterranean_factor`)를 제공합니다.
- `AshfoxWorldPhase::Active`를 벗어나면 `DespawnOnExit(AshfoxWorldPhase::Active)` 엔티티를 디스폰하고, `AshfoxInstanceMap`을 비우며, `AshfoxChangeQueue` 세대를 올려 대기 중인 스트리밍 작업을 정리합니다.

## 제한

### Three.js

품질 단계별 예산은 `LOOK_QUALITY_TIERS` 한 곳에서 정의합니다.

| 단계       | CSM 캐스케이드 | 최대 점광원 | 그림자 점광원 | 프레임당 점광원 그림자 면 | 주변 파티클 | 날씨 파티클 |
| ---------- | -------------- | ----------- | ------------- | ------------------------- | ----------- | ----------- |
| `ultra`    | 4              | 32          | 2             | 6                         | 65,536      | 16,384      |
| `high`     | 3              | 24          | 2             | 3                         | 32,768      | 8,192       |
| `balanced` | 2              | 16          | 1             | 2                         | 16,384      | 4,096       |
| `mobile`   | 1              | 8           | 0             | 0                         | 4,096       | 1,024       |

- 군중 에셋과 SDK는 함께 다시 빌드하세요. BAT 스키마 버전 2는 패널 전환 정보를 256진법 디렉터리에 저장하므로 버전 1 에셋은 다시 내보내야 합니다.
- 해석할 수 없는 `spawnVfx(id, anchor)` ID는 `onDiagnostic`으로 보고하며(핸들러가 없으면 예외 발생) 아무것도 그리지 않습니다.
- 월드 지형의 모서리 하이라이트, 연결된 테두리, 접촉면 풍화는 `balanced`, `high`, `ultra`에서 동작하며 `mobile`에서는 생략합니다.

### Bevy 0.20.1

`AshfoxStreamingConfig` 기본 제한은 다음과 같습니다.

| 필드                    | 기본값                                               |
| ----------------------- | ---------------------------------------------------- |
| `tier_radii`            | `[512/640 m, 256/320 m, 128/160 m]` (진입/이탈)      |
| `max_in_flight_jobs`    | `4`                                                  |
| `max_in_flight_bytes`   | `32 MiB`                                             |
| `max_cached_handles`    | `64`                                                 |
| `max_spawns_per_frame`  | `2`                                                  |
| `max_despawns_per_frame`| `4`                                                  |
| `max_child_ops_per_frame`| `8`                                                 |
| `frame_cpu_budget_us`   | `2,500 us`                                           |
| `max_starvation_frames` | `16`                                                 |

`GlbDecodeLimits` 기본 한도는 원본 GLB 입력 `64 MiB`, JSON 청크 `32 MiB`, 단일 버퍼 뷰 `64 MiB`, 전체 디코딩 `256 MiB`, bufferView `65,536`개, accessor `65,536`개입니다.

`AshfoxLookPlan::diagnostics`와 `AshfoxLookDiagnostics`는 대기 누락, 시간대 폴백, 환경 맵 누락, 미지원 필드를 보고합니다. `render` 기능이 꺼져 있을 때는 `clouds`, `valleyMist`, `alpenglow`, `mieHalo`를 보고합니다(`render` 활성 시 `aerial_agx.wgsl`이 네 필드를 모두 그리며 `mieHalo`는 낮은 태양의 플랜 적색화에도 적용됩니다). 모든 프로필에서 `weather`(매니페스트의 `wetness`/`puddleLevel`/`rippleRate`는 `AshfoxLookPlan`으로 복사되지 않으며 `render` 활성 시 `AshfoxWetnessState`를 직접 설정하세요)를 보고합니다. 두 SDK 모두 공유 `filmGrade.core.glsl` 커널로 AgX 직후에 `grade`(`saturation`, `shadowFade`, `highlightFade`, `contrast`, 중립 기본값 `1`, `0`, `0`, `1`)를 적용하며 기존 `grade_warm`/`grade_cool` 분할 톤은 제거되었습니다. Bevy SDK에는 내장 `spawnVfx`, `createCrowd`, 점광원 큐브 그림자 예산 관리가 포함되어 있지 않습니다.

## 엔진 계약

두 SDK는 같은 에셋 규칙을 따르므로 하나의 내보내기 결과가 런타임마다 일관되게 동작합니다.

- **앵커와 히트존**: 배치의 유일한 기준은 내보낸 GLB 노드입니다. 익스포터는 `anchor_<id>`와 `hitzone_<id>`를 본 아래에 본 로컬 포즈 `inverse(boneWorld) * 모델공간포즈`로 기록합니다. 히트존 노드는 기본 자세에서 모델 축을 유지하므로 `size`는 모델 축 기준입니다. `.hooks.json` 위치는 모델 공간 메타데이터일 뿐 배치 대체값으로 쓰지 않습니다. `.hooks.json`에 선언됐지만 GLB 노드가 없는 앵커나 히트존은 오류(`has no GLB node`)로 보고하고 임의로 만들지 않습니다.
- **애니메이션 큐와 루프 모드**: 각 클립의 glTF `extras`(`ashfoxLoop`, `ashfoxDurationSeconds`, `ashfoxCues`)가 유일한 기준입니다. Three.js는 `GLTFLoader`로 읽고, Bevy 0.20.1은 `register_ashfox_glb_source` / `normalize_glb`로 `extras`를 보존합니다.
- **VFX 수명**: Three.js에서 `once` 효과는 `durationSeconds`에 끝나고, `loop` 효과는 `stop()`을 호출하거나 소유 액터가 해제될 때까지 유지됩니다.

### 나무와 풀꽃

v1의 `limb`에 `mid`와 `end_radius`를 지정하면 휘면서 가늘어지는 줄기를 만들 수 있습니다. 가지는 부모 가지 위에서 시작합니다. 축을 직접 지정하지 않으면 나뭇결은 각 구간이 자라는 방향을 따릅니다. `std/structure/tree/anatomy` 모듈에는 뿌리와 갈라진 가지 프리팹이 있습니다. 다른 팔레트도 나무껍질과 잎 블록을 선택해 같은 연산으로 구성합니다. 중심이 서로 다른 `canopy`를 겹치고 `density`와 `hollow`를 조절해 빛이 통할 틈을 냅니다. `bark` 텍스처 레이어는 시드에 따라 나무껍질의 홈과 옹이를 만듭니다. 길가에 심을 때는 지면과 첫 가지 사이에 보행 공간을 확보합니다.

월드 식생 PNG는 압축하지 않은 sRGB로 가져옵니다. 직선 알파(straight alpha)와 선형 알파 커버리지, 박스 필터 밉맵을 사용하고 알파가 0인 픽셀의 RGB도 보존합니다. 임포터의 가장자리 확장, 알파 사전 곱셈, 아틀라스 자동 재배치는 끕니다. 컴파일러는 각 슬롯 안에서 가장 가까운 불투명 또는 반투명 픽셀의 색으로 투명 영역을 채웁니다. SDK는 인접 슬롯의 색이 섞이지 않도록 0~4단계 밉의 텍셀 중심에서 커버리지를 보간합니다. 지면 식생 카드는 95~130m 구간에서 점차 축소됩니다. 카드와 잎 외피 모두 알파 기준값은 0.5이며 그림자를 받기만 합니다. 풀잎과 꽃잎의 가장자리는 외곽선을 추가하지 않고 원래의 음영을 사용합니다.
