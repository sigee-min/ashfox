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
| `three` | `ashfox-three.ts`, `ashfox-simulation.mjs`, `ashfox-simulation.d.mts`, `examples/`, `ashfox-voxel.wasm`, `basis_transcoder.js`, `basis_transcoder.wasm`, `THIRD_PARTY_NOTICES.basis-transcoder.md`                                      | `GLTFLoader` + `MeshoptDecoder`, LOD, 훅, 큐, 풀링된 3D 오디오·VFX, GPU-BAT 군중, 스트리밍 월드, 대기·후처리 파이프라인, `getStats()` |
| `bevy`  | `bevy/` 워크스페이스(`Cargo.toml`, `Cargo.lock`, `src/lib.rs`, `src/hooks.rs`, `foundation/`, `streaming/`, `look/`, `animation/`, `examples/`) | Bevy `=0.20.1`용 `AshfoxPlugins`, 기본 헤드리스 서버 프로필, GLB 정규화와 네이티브 룩 바인딩을 포함하는 선택적 `client` 기능                 |

### Three.js

`<build.directory>/sdk/`의 `ashfox-three.ts`를 임포트하세요. 외부 런타임 의존성은 `three`뿐입니다. SDK를 포함한 자바스크립트 모듈과 같은 경로에 `ashfox-voxel.wasm`, `basis_transcoder.js`, `basis_transcoder.wasm`을 두세요.

Node나 브라우저에서 독립적으로 조회하려면 `ashfox-simulation.mjs`에서 `installSimulationModule`, `SpatialWorld`, `querySpatial`을 임포트하세요. 공간 조회나 리그 샘플링 전에 실행 환경마다 한 번씩 컴파일된 `ashfox-voxel.wasm`을 `installSimulationModule(module)`에 전달하세요. Three.js 로더는 같은 모듈을 자동으로 설치합니다. 설치 전 조회는 초기화 오류를 던집니다. 유효한 쿼리의 지형이 로드되지 않았으면 `unknown`을 반환합니다.

편집이나 타일 해제 전의 공간 리비전을 유지하려면 `world.pin()`을 사용하세요. 같은 리더로 다시 조회하기 전에 접촉 결과를 복사하고 사용 후 `release()`를 호출하세요. 병렬 작업에는 워커마다 전용 MessagePort를 하나씩 `SimulationWorkers`에 전달하고 반대쪽 포트는 워커의 `serveSimulation`에 전달하세요. 호스트가 워커 예산과 종료를 관리합니다. 워커는 컴파일된 모듈을 받고 각 리비전의 준비를 확인한 뒤 조회합니다. `reader.workers()`, `runtime.pinQueries()`, `pinRig(glb, zones)` 중 하나와 해당 입력 열을 `run`에 전달하세요. 제출 후 핸들을 해제하세요. 워커 완료 순서와 관계없이 입력 순서대로 결과가 나옵니다.

기본 풀은 지역 지오메트리 작업과 CPU 예산을 공유합니다. 더 작은 `SimulationBudget`을 전달해 풀의 한도를 낮출 수 있습니다. 여유가 없으면 작업을 보내기 전에 거부합니다. 배치 결과에는 다음 행이 순서대로 들어갑니다.

| 입력 | 요청별 출력 |
| --- | --- |
| `ray`, `sweep` | 재질 또는 상태, 타일과 XYZ 셀, 이동 비율과 XYZ 법선 |
| `route` | 경로 길이 또는 상태 다음에 출발점부터 타일과 XYZ 셀을 최대 `steps`개 기록 |
| `contacts` | 상태와 개수 다음에 거리, XYZ 지점, XYZ 법선을 최대 `limit`개 기록 |
| `pose`, `hitzones` | 관절마다 로컬 TRS 값 10개를 기록한 뒤 관절마다 모델 행렬 값 16개를 기록합니다. 히트존은 영역마다 월드 행렬 값 16개를 추가합니다 |

공간 행은 Float64, 포즈는 Float32를 사용합니다. 빗나가면 0, 데이터가 없으면 `-8`, 접촉 입력이 잘못되면 `-7`, 출력이 잘리면 `-5`를 반환합니다. 접촉 형상에는 요청마다 값 세 개를 전달하세요. 점은 모두 0, 상자는 각 변의 절반, 캡슐은 축의 절반과 양수 반지름을 사용합니다.

### Bevy 0.20.1

생성된 `bevy/` 디렉터리는 Rust `1.97.1`과 `bevy = "=0.20.1"`을 대상으로 하는 독립 Cargo 워크스페이스입니다. `AshfoxPlugins`는 `AshfoxAssetsPlugin`, `AshfoxOriginPlugin`, `AshfoxRegionalPlugin`, `AshfoxLookPlugin::new()`, `AshfoxAnimationPlugin`, `AshfoxRuntimePlugin` 여섯 개를 한 번씩 등록합니다.

| 프로필 | 기능                           | `bevy_render` / `bevy_pbr` / `bevy_gltf` / `meshopt` 포함 여부                                     |
| ------ | ------------------------------ | -------------------------------------------------------------------------------------------------- |
| 서버   | 기본값 / `--no-default-features` | 아니요                                                                                             |
| 클라이언트 | `--features client`            | 예 (`ashfox-bevy-foundation/client`, `ashfox-bevy-look/render`, `ashfox-bevy-streaming/render`)    |

소리를 재생하려면 `--features client,audio`처럼 `audio` 기능을 추가하세요. 리눅스에서는 ALSA에 연결하므로 개발 패키지를 먼저 설치해야 합니다. 데비안과 우분투에서는 `libasound2-dev`입니다.

네이티브 클라이언트 프로필에서는 `AssetPlugin`보다 먼저 `register_ashfox_glb_source`를 호출하세요. `ashfox-bevy-look`의 `init_asset::<Image>()`가 `TonemappingLuts` 자리표시자를 초기화하지 않도록 `AshfoxPlugins`는 `AssetPlugin` 다음, `CorePipelinePlugin` / `PbrPlugin` 전에 추가합니다.

## 첫 월드

### Three.js

페이지와 같은 경로에 배포한 월드의 `current.json`과 `generations/`를 두세요. 이 예제의 카메라는 `fantasy_harbor`의 거리를 바라봅니다. 자신의 월드에 맞게 카메라 위치와 바라볼 지점을 정하세요.

{{source-code:2}}

그림자 맵을 사용하면 렌더링 패스가 늘어나고 GPU 메모리가 더 필요합니다. 그림자를 끄려면 `renderer.shadowMap.enabled`를 false로 두세요. 그림자를 요청했지만 렌더러에서 꺼 둔 경우 Ashfox는 해당 월드마다 `onDiagnostic`이나 Three.js 경고로 한 번 알리고 호스트 설정은 그대로 둡니다. `lighting.shadowLights`는 점광원의 그림자 수만 제한합니다. 대기를 켜면 모바일 품질에서도 태양 그림자 캐스케이드 하나를 사용합니다.

페이지 옆의 `voxel_game/` 폴더에 쇼케이스의 `voxel_game.zip`을 풀고, 위 예제에서 `const runtime`부터 `const world`까지 두 줄을 아래 코드로 바꾸세요. 기존 렌더 루프는 그대로 둡니다. 왜가리는 낚시를 하다가 게임에서 `await heron.setDamageState('damaged')`를 호출하면 대기 동작으로 전환합니다.

{{source-code:3}}

- `actor.anchors`와 `actor.getAnchor(id)`는 GLB의 `anchor_<id>` 노드를 반환합니다([엔진 계약](#engine-contract) 참고).
- `actor.colliders`는 [게임 매니페스트](game-assets.md)에서 모델의 충돌 부품과 선택적 `spaces`를 읽습니다.
- `actor.getHitZone(collider)`는 해당하는 `hitzone` 메타데이터(`id`, `bone`, `multiplier`, `tag`)를 반환합니다.
- `actor.setDamageState(state)`(`"intact" | "damaged" | "destroyed"`)는 손상 상태 변형을 전환하고 `"damage_state"` 이벤트 큐를 발생시킵니다.
- `actor.equip(socket, assetId)`(`null` 지정 시 해제)는 선언된 소켓 앵커에 장비를 착탈합니다.
- `actor.lod`는 표준 `ashfoxTier` 티어(`0`, `1`, `2`)가 있을 때 `THREE.LOD` 그룹을 노출합니다.
- `runtime.update(dt, cameraOrPos?)`는 거리 기반 LOD 스로틀링으로 애니메이션 믹서를 갱신하면서 큐 타이머는 항상 실제 `dt`로 진행합니다.
- `runtime.createCrowd(id, maxCount, { world })`는 베이크된 `<name>.bat.bin`과 `<name>.bat.json` 군중(`settings { crowd = true; }`)을 메시당 하나의 GPU 인스턴스 배치로 렌더링하며 `play(index, clip, ...)`와 `setInstanceColor(index, r, g, b)`를 지원합니다.
- 검을 한 번 휘두를 때 잔상을 남기려면 `spawnVfx`의 세 번째 인수에 `blade: { tip, heel, color, cut: 0 }`을 지정합니다. `tip`과 `heel`에는 검 끝과 뿌리의 움직임을 따라가는 소켓 객체를, `color`에는 선형 색 공간의 Three.js 색상을 전달합니다. 재생 위치를 옮기거나 포즈가 갑자기 바뀌거나 순간이동할 때마다 `cut`을 1씩 늘립니다. Bevy는 변환 전파가 끝나면 `AshfoxEffect.blade = Some((tip, heel))`, `blade_color`, `cut`을 읽습니다. 화면 밖에서도 최근 0.1초 동안의 검 궤적을 기록합니다.
- 충돌 자국을 남기려면 월드 공간에 효과를 고정하고 접촉점 앵커, 표면 바깥쪽을 향하는 축 방향 법선, `receiver: { object, min, max }`(Bevy에서는 `Some((entity, min, max))`)을 전달합니다. 충돌한 블록의 노출된 면을 벗어나지 않도록 경계 상자를 월드 좌표로 지정합니다. 면을 교체할 때는 기존 소유 객체를 무효화합니다. 자국은 면 안에 온전히 들어가는 1/16블록 크기의 픽셀만 표시합니다. 마지막 섬광이 끝나면 자국이 나타나며, 섬광이 없으면 즉시 나타납니다. 자국은 나타난 시점부터 효과의 재생 시간만큼 유지되고 마지막 3분의 1 동안 서서히 사라집니다. 깊이 검사를 거치며 퍼지는 파동에는 `ring` 레이어를 사용합니다.
- `runtime.spawnVfx(id, anchor)`는 `kind: "vfx"` 항목을 찾아 `stop()`이 있는 핸들을 반환합니다.

### Bevy 0.20.1

생성된 `bevy/` 워크스페이스에서 헤드리스 서버 프로필이나 네이티브 클라이언트 예제를 실행할 수 있습니다.

{{source-code:4}}

헤드리스 프로필에서는 `build_server_app(asset_plugin)`이 `MinimalPlugins`, `AssetPlugin`, `AshfoxPlugins`를 구성합니다. 클라이언트 프로필에서는 `AssetPlugin`보다 먼저 정규화 GLB 소스를 등록하고, `AshfoxWorldPhase::Active`로 전환한 뒤 `spawn_gltf_instance`로 씬을 생성합니다.

{{source-code:5}}

- `spawn_gltf_instance`는 `GltfAssetLabel::Scene(index).from_asset(path)`를 `WorldAssetRoot`로 불러와 `AshfoxInstanceMap`에 `AssetKey -> Entity`를 기록하고 `AshfoxInstanceReady`를 발생시킵니다.
- 기존 `AssetKey`를 교체하면 단조 증가 소유자 토큰으로 이전 엔티티를 안전하게 디스폰합니다.
- `AshfoxAnimationPlugin`은 `AshfoxGraphCache`로 `AnimationGraph` 핸들을 공유하고 `SkeletonSchema::layer`, `AshfoxAnimationCue`, `AshfoxSet::SocketSync` 소켓 동기화를 지원합니다.
- `AshfoxChangeQueue`는 `(generation, key, label)` 변경을 중복 제거해 `AshfoxSet::SpawnBudget`에서 `AshfoxChangeDispatched`를 한 번씩 발행합니다.

## 항구 세션 실행하기

게임에서 스프라이트, 나인슬라이스, 스킨, 토큰과 애니메이션을 직접 사용하세요. 입력, HUD, 이동, 전투와 저장 규칙은 선택 사항인 `examples/`에 있습니다. Three.js 앱은 `ashfox-three.ts`만 가져오고, Bevy 앱은 `bevy/`에 의존합니다. 창과 게임패드 설정은 `bevy/examples/Cargo.toml`에 있습니다.

`fantasy_harbor`를 내보내세요. `current.json`, `generations/`와 같은 위치에 [부두 화면 빌드](sprites.md#play-the-quay-screen)의 `dist/game` 디렉터리를 `ux`라는 이름으로 복사하세요. 두 앱 모두 부두 팩의 간격 토큰과 한글 대체 글꼴이 있는 본문 비트맵 글꼴을 사용합니다. 상자와 충돌 형태, 소리는 월드가 제공합니다.

- **Three.js** — 설치된 `examples/session.ts`에서 `playHarbor`를 가져오세요. 480 × 300픽셀 이상의 빈 요소에 `const stop = await playHarbor(element, new URL('/harbor/', location.href), new URL('./examples/harbor.json', import.meta.url))`를 호출하세요. 다시 마운트하기 전에 `stop()`을 호출하세요.
- **Bevy** — 설치된 `bevy/` 디렉터리에서 `ASHFOX_REAL_EXPORT_DIR=/absolute/harbor cargo run --locked --manifest-path examples/Cargo.toml --features audio`를 실행하세요. 다른 시나리오는 `ASHFOX_SCENARIO`로 선택합니다. 밤 장면을 보려면 `ASHFOX_STAGE=night`를 설정하거나 브라우저에서 네 번째 인수로 `'night'`를 전달하세요.

1. **1**로 빈 자리를 선택하고 **P**로 상자를 놓으세요. **E**로 열고 **D**로 아이템 한 개를 넣은 뒤 **E**로 닫으세요. **S**로 저장하고 **X**로 제거한 뒤 **L**로 불러오세요. 다시 열고 **F**로 꺼내세요.
2. 열린 상태로 저장하고 제거한 뒤 불러오세요. 소리가 반복되지 않고 뚜껑은 열린 채로 유지됩니다. **P**로 교체하거나 **X**로 공기를 쓰면 성공한 뒤에만 내용물이 가방으로 돌아갑니다. **2**로 다락에 미리 놓인 상자를 선택해 같은 과정을 반복하세요.
3. **O**로 문 위아래의 셀 두 개를 한 번에 변경합니다. 각 셀에는 독립된 주소가 있으며 앱이 두 셀을 모두 직접 지정합니다.

`harbor.json`의 `chest`에 `spruce_chest` 같은 월드의 블록 이름을 넣으세요. `(x, y, z)`에 설치하려면 바로 아래 받침 셀을 찾습니다. 한 칸이 1미터인 이 월드에서 그리드 좌표를 사용하세요. Rust에서 광선 좌표는 부동 소수점 값입니다.

```ts
const hit = world.pickBlock([x + 0.5, y + 0.95, z + 0.5], [0, -1.95, 0]);
const blockId = world.blockId(name);
if (hit && blockId && hit.cell[1] === y - 1) {
  const result = world.applyEdits(world.revision, [
    { cell: [hit.cell[0], y, hit.cell[2]], blockId, facing: 2, state: 0 },
  ]);
  if ('failure' in result) throw new Error(result.failure);
}
```

```rust
use ashfox_bevy::{AshfoxRegionalState, RegionalVoxels};

let state = world.resource::<AshfoxRegionalState>();
let base = state.revision().unwrap().clone();
let id = state.voxels(|w| w.block_id(name)).flatten().unwrap();
if let Some(mut hit) = state.pick_block([x + 0.5, y + 0.95, z + 0.5], [0., -1.95, 0.]).unwrap()
    && hit.cell[1] == y as i32 - 1
{
    hit.cell[1] += 1;
    hit.value.block_id = id;
    hit.value.facing = 2;
    hit.value.state = 0;
    world.apply_edits(&base, &[hit], &[]).unwrap();
}
```

선택한 상자를 여닫으려면 Three.js에서 상태만 `hit.state ^ 1`로 바꾸거나 Bevy에서 `hit.value.state ^= 1`을 실행한 뒤 현재 리비전으로 쓰세요. 앱은 가방과 월드 내 좌표별 내용물을 관리합니다. 편집이 거절되면 둘 다 유지하세요. 셀 값이 같아도 교체 전 물건이 그대로인지 알 수 없습니다. 자유롭게 움직이는 드롭 아이템은 액터로 유지하세요.

각 세션은 인벤토리 사본과 `world.save()` 바이트를 메모리 슬롯 하나에 함께 보관합니다. 불러올 때는 `world.restore`가 성공한 뒤에만 사본을 적용하세요. 영구 저장할 때도 두 데이터를 함께 기록하고 인벤토리는 AFXD 밖에 두세요.

더 큰 게임에서는 선택 사항인 `examples/session.ts`에서 `PlayerInput`, `InputFocus`, `TextEntry`, `Feedback`, `HoldSelector`, `ContainerPair`, `CraftQueue`를 가져와 사용하세요. Bevy 예제에서는 `view`와 `ux` 모듈에 있습니다.

## 플레이 세션 저장과 복원

`ashfox-voxel.wasm`을 `ashfox-three.ts` 옆에 둡니다. 불러온 월드에서 `world.blockId(name)`으로 블록 ID를 찾고 부호 있는 블록 좌표에 ID, 방향(0~3), 선언된 상태 코드를 함께 쓰세요. 세 값을 모두 0으로 쓰면 제거합니다. 한 묶음은 브릭과 타일 경계를 넘을 수 있으며 각 셀은 한 번만 지정합니다. 문의 위아래는 별도 셀이므로 둘 다 바꾸려면 두 셀을 명시하세요. 점유 영역을 월드 좌표계의 미터 단위로 전달하면 그 안에 고체를 놓을 수 없습니다. 요청을 거절하면 리비전은 그대로이고 이벤트도 발생하지 않습니다.

`index.jsonl`의 첫 줄은 지역 인덱스 헤더입니다. 선택 필드 `authoredLayers`는 모든 `spatial.json`의 상자에 작성자가 지정한 레이어 이름을 중복 없이 ASCII 순서로 나열한 배열입니다. 이름이 하나도 없으면 컴파일러가 필드를 생략합니다. 이름은 `[A-Za-z_][A-Za-z0-9_]*` 형식을 따르며 `terrain`, `bridge`, `structure`, `door`, `model`, `water`, `trigger`는 사용할 수 없습니다. 두 SDK 모두 타일의 로드 여부를 확인하기 전에 선언되지 않은 이름을 사용한 쿼리에 `invalid`를 반환합니다. 다른 타일에서만 쓰는 이름도 유효하며, 로드된 영역에 일치하는 접촉이 없으면 `miss`를 반환합니다.

두 엔진에서 검증된 동일한 지역 인덱스를 사용합니다. 전체 AFXD v2 저장본을 읽을 때는 월드 ID, 인덱스 다이제스트, 저장한 리비전, 초기 액터와 셀, 에셋, 액션 큐, 소켓, 상호작용 검사 함수를 `DeltaBase`에 지정합니다. 저장소는 애플리케이션이 관리합니다.

```ts
import { serializeDelta, validateDelta, voxelProjection, withVoxelCut } from './ashfox-three';

const stop = world.onRevision((revision) => console.log(revision.revision));
const result = world.applyEdits(world.revision, [
  { cell: [-1, 1, 0], blockId: 0, facing: 0, state: 0 },
], occupants);
if ('failure' in result) console.warn(result.failure);
stop();

const full = validateDelta(bytes, base);
const restored = world.restore(world.revision, voxelProjection(full), occupants);
if ('failure' in restored) throw new Error(restored.failure);
await storage.put(slot, serializeDelta(withVoxelCut(full, world.save())));
```

월드는 복셀 데이터만 담은 문서를 받습니다. 빈 애플리케이션 목록과 틱 0, 주기 1은 게임 상태를 나타내지 않습니다. 별도 인스턴스에 복셀을 먼저 복원한 뒤 액터와 장비를 연결하세요. 모든 연결이 성공할 때까지 기존 인스턴스를 유지합니다. `examples/gameplay/delta.ts`를 참고하세요.

Bevy에서는 `RegionalVoxels`를 가져와 월드에서 `apply_edits`, `save`, `restore`를 호출합니다. 성공한 변경은 `VoxelRevision` 이벤트로 확인합니다. `examples/delta.rs`와 같이 `DeltaDocument::voxel_projection`과 `with_voxel_cut`을 사용합니다.

## 이동 중 활쏘기와 주문 시전

[게임 팩](game-assets.md)에 `std/asset/folk/arcana/`의 모델을 선택하고
확장자를 뺀 파일 이름을 에셋 ID로 쓰세요. 궁수는 `pathfinder`와
`field_bow`가 모두 필요하며 오른손은 비워 둡니다. `magus`는 지팡이를
들고 있고 `invoker`는 맨손입니다. 각 모델의 `motions` 목록에는 필요한
바인딩만 남기세요. 참조하는 소리와 효과도 큐 이름으로 팩에 포함하세요.

아래 Three.js 예제는 `THREE` 네임스페이스, 런타임과 월드가 준비된 상태에서 시간을 직접
진행합니다. 매 틱에 각 액터를 한 번만 갱신하세요. 장비는 자동으로 따라갑니다.

```js
const archer = await runtime.spawn('pathfinder', { world });
const bow = await archer.equip('off_hand', 'field_bow');
const mage = await runtime.spawn('magus', { world });
const caster = await runtime.spawn('invoker', { world });
const play = (actor, id, layer = 'upper') =>
  actor.play(id, { layer, transitionDuration: 0 });
function frames(actor, count) {
  for (let i = 0; i < count; i++) actor.update(1 / 30);
}
function shoot(id, count) {
  play(bow, id, 'full');
  play(archer, id);
  frames(archer, count);
}
const shots = [];
const axis = new THREE.Vector3();
archer.onCue('arrow', ({ worldPosition, data }) => {
  const direction = bow.anchors[data.direction_socket].getWorldDirection(axis).negate();
  shots.push({ origin: worldPosition, direction: direction.toArray() });
});
play(archer, 'walk', 'base');
shoot('nock', 27);
shoot('draw', 20);
shoot('aim_hold', 42);
shoot('release', 17);

const edges = [];
mage.onCue('arcane_pulse', e => edges.push([e.cue.edge, e.reason]));
play(mage, 'idle', 'base');
play(mage, 'staff_windup');
frames(mage, 15);
play(mage, 'channel_loop');
frames(mage, 120);
play(mage, 'staff_exit');
frames(mage, 22);
play(mage, 'hammer_plant', 'base');
play(mage, 'area_burst');
frames(mage, 41);

play(caster, 'idle', 'base');
play(caster, 'heal');
frames(caster, 34);
play(caster, 'buff');
frames(caster, 105);
caster.stopLayer('upper');
play(caster, 'summon');
frames(caster, 40);
```

`take_arrow`와 `nocked` 다음에 현재 시위의 화살 홈 위치에서 `arrow`
발사 이벤트가 한 번 발생합니다. 팔 길이에 따라 손목이 돌아가도 활의 로컬 −Z가 화살촉 방향입니다. 상체 동작
순서는 그대로 두고 `walk`를 `idle`, `crouch` 또는 `crouch_walk`로
바꿀 수 있습니다. 이동할 때는 호스트에서 충돌을 처리하며
[기본 레이어에서 추출한 변위](animation.md)를 적용하세요. 발사할 때는
고정 시간 간격을 1/30초 이하로 유지하세요. 회복 후 `bow_idle`로 돌아가거나
`nock` 구간에 다음 화살을 꺼내세요. 끝까지 당긴 상태에서 취소하려면
발사 대신 `shoot('cancel_draw', 24)`를 호출하세요. 화살은 시위에 걸린
채로 남고 발사 이벤트는 없습니다. 당기는 도중이라면 두 취소 클립을
시작하고 두 레이어 모두 0.65초에서 당긴 시간을 뺀 지점으로 이동하세요.
시위를 늦춘 뒤 바로 다시 당길 수 있습니다. 화살을 꺼내기 전 `cancel`
구간에서는 `bow_idle`로 돌아갈 수 있습니다.

지팡이 집중 동작은 `arcane_pulse`를 세 번 엽니다. 두 번의 반복 경계에서
각각 닫히고 종료 동작으로 바뀔 때 `interrupt`로 한 번 더 닫힙니다.
`buff_aura`와 맨손 동작 `windup` → `channel` → `exit_channel`에도
같은 규칙을 적용하세요. 이벤트가 열리면 지속 효과를 시작하고 중단을
포함해 닫힐 때마다 해당 인스턴스를 끄세요. 액터, 세대, 이벤트 ID로
핸들을 구분합니다. 지팡이는 `weapon_tip`, 손바닥은 `cast_point`를 따라갑니다.

기운을 모아 `bolt`를 발사하려면 `staff_cast`나 `cast`를 바로 재생하세요.
지면 강타는 평지에서 짝이 맞는 하체 동작과 함께 재생합니다. 22프레임에
`ground` 충격이 한 번 발생합니다. 25프레임까지 `area` 구간에서 각 대상을
한 번씩만 타격하세요. 맨손 예제에서는 `heal_target`, `buff_aura` 열기와
닫기 세 쌍, `summon_target` 순으로 이벤트가 발생합니다. 자발적으로
중단할 때는 `cancel` 구간을 활용하세요. 주문 선택, 대상 검증, 비용 지불,
투사체와 소환수 생성은 호스트가 담당합니다.

## 조명과 날씨

### Three.js

- `loadWorld(idOrUrl, { lighting: { maxLights, shadowLights }, quality })`로 카메라 주변 조명 풀과 품질 단계(`ultra`, `high`, `balanced`, `mobile`)를 설정합니다.
- `world.setWorldTime(seconds, origin)`으로 지정한 키부터 지난 시간을 설정합니다. 기준 키를 생략하면 장면의 시작 키를 사용합니다. `world.setTimeStage(id, fraction)`으로 키 안의 위치를 지정합니다. `world.setWeather(preset)`은 날씨를 바꾸고 `world.getActiveNightLights()`는 활성 조명을 돌려줍니다.
- `world.setWetness(partial)`, `world.getWetness()`, `world.queryWetExposureAt(wx, wy, wz)`로 강우 젖음을 관리합니다. 정적 산포는 내보낸 원점에서 월드 로컬 Y로 0.5 m 위의 노출을 샘플링합니다.
- `createAshfoxWorldAtmosphere`가 하늘 돔, 구름, Rayleigh/Mie 산란, CSM을 구동하고 `createPostGraph`가 후처리 파이프라인을 실행합니다.
- 점광원 그림자는 품질 단계별로 프레임당 갱신할 큐브 면 수를 제한합니다(`mobile` 0, `balanced` 2, `high` 3, `ultra` 6). 캐스터가 이동하거나 스트리밍 또는 LOD가 바뀌기 전까지는 정적인 면을 재사용합니다. 렌더링 전에 프레임마다 `world.update(dt, camera)`를 한 번 호출하세요.

### Bevy 0.20.1

- `plan_world_look_from_json`으로 리전 장면의 시간 키 ID에 해당하는 `AshfoxLookPlan`을 만들어 `AshfoxLookRegistry`에 저장합니다. `AshfoxRegionalLook.stage`를 생략하면 기본 키를 사용하며 `seconds`는 선택한 키부터 지난 시간입니다. `audio`를 사용하면 `AshfoxSounds`와 `SpatialListener`를 통해 시간과 위치에 맞는 환경음이 재생됩니다.
- 관리할 엔티티에는 `AshfoxLookCamera`, `AshfoxLookSun`, `AshfoxLookSceneRoot`, 그리고 선택적으로 `AshfoxLookEnvironmentMaps`를 붙입니다.
- `render` 기능(`client`에 포함)을 켜면 `AshfoxLookPlugin`이 `DirectionalLight`, 물리 하늘/구름 및 지정한 거리(기본 40m)부터 적용되는 높이 안개, 공유 AgX 디스플레이 변환, 가산 HDR 블룸, `Exposure`, Ashfox가 소유한 재질의 발광 배율, 젖음/물웅덩이/물/유리 확장, 전용 카메라 IBL(`AtmosphereIbl` 또는 호출자 제공 큐브맵)을 바인딩합니다.
- 물은 Bevy의 화면 공간 투과로 뒤쪽 장면을 읽으므로 카메라에 `DepthPrepass`와 `ScreenSpaceTransmission`이 필요합니다. 플러그인은 모든 `AshfoxLookCamera`에 둘 다 추가하며, 직접 설정한 `ScreenSpaceTransmission`은 유지합니다. 둘 중 하나라도 없는 카메라는 물을 그리지 않습니다. 태그가 붙은 카메라는 `AshfoxLookDiagnostics`에 `MissingWaterInput`으로 보고됩니다. 물의 광학값은 각 물 메시가 `bodyIndex`로 가리키는 월드의 `water[]` 레코드에서 옵니다. 레코드가 없는 메시는 그리지 않으며 같은 방식으로 보고됩니다.

### 복셀 표면의 요철과 빗물

지형과 구조물의 기본색은 sRGB입니다. 선형 ORMH는 차폐, 지각 거칠기, 금속 비율, 높이를 0~1로 저장합니다. 흰색은 면의 높이이고 검은색은 그보다 `relief_depth`만큼 낮습니다. 접선 공간 법선의 +Y는 이미지 위쪽입니다. 알파는 타일 평균 아래 깊이를 가장 깊은 곳에 대해 정규화하며 평면에서는 0입니다. 밉은 레이어 안에서 선형 값을 평균하고 법선을 정규화하며 사라진 법선 분산을 Toksvig 방식으로 GGX 거칠기에 반영합니다.

- `relief_depth`(0~0.05 m)가 텍스처 깊이보다 우선합니다. 0이면 변위와 고임을 끕니다. `relief_steps`는 정수 0~32(기본 32)이며 Three.js는 품질에 따라 0, 12, 20, 32로 제한합니다.
- `relief_fade_start`와 `relief_fade_end`는 0~1024 m(기본 16, 32)입니다. 종료 거리 이후에는 추적하지 않습니다.
- `patch_scale`은 0~1024 m(기본 4.5)이며 0이면 균일하게 덮습니다. `fill_threshold`는 0~1(기본 0.36)이며 클수록 고이는 범위가 작아집니다.
- `porosity`는 재질 분류보다 우선합니다. `wet_darkening`, `wet_roughness_floor`, `wall_coating`의 기본값은 각각 1, 0.04, 0.48입니다. 모두 0~1입니다.
- `flags.wet`을 켜고 날씨의 `wetness`와 `puddle_level`을 0~1로 설정합니다. 수위 0은 물막만 남기고 프리셋에서 생략하면 젖음 곡선을 따릅니다. 지붕은 빗물을 차단하고 벽에는 물이 고이지 않습니다.

## 스트리밍

### Three.js

- `runtime.loadWorld(idOrUrl)`는 게시된 월드를 매니페스트 id나 `current.json` URL로 불러오고, 시작 지점의 화면이 갖춰지면 완료됩니다.
- 월드는 `loadWorld`에 전달하거나 런타임에서 상속받은 렌더러에 연결됩니다. `world.attachAtmosphere()`는 이 렌더러를 사용합니다. 같은 렌더러에서 카메라를 바꾸려면 `world.attachAtmosphere(renderer, camera)`를 호출하세요. 다른 렌더러를 전달하면 즉시 오류가 발생하며 기존 월드는 그대로 유지됩니다. 다른 렌더러를 사용하려면 그 렌더러에서 새 월드를 여세요.
- 타일은 `world.update(dt, camera)`에 넘긴 카메라를 따라 로드되고 해제됩니다. `world.streamAround(cameraOrPos)`는 그 위치의 화면이 갖춰지면 완료되며, `world.shownTiles()`, `world.onTile(listener)`, `world.stats()`로 그려지는 상태를 확인합니다.
- `world.findPath`, `world.isWalkableAt`, `world.heightAt`, `world.sampleVerticalSpanAt`은 로드된 가장 세밀한 지형을 대상으로 조회합니다.
- `world.dispose()`는 모든 타일을 해제하고 GPU 리소스를 반환합니다.

### Bevy 0.20.1

- `AshfoxAssetsPlugin`은 `manifest.json`과 `current.json`용 비동기 `AssetLoader`를 등록하고 `AshfoxAssetTracker`로 상태(`Pending`, `Ready`, `Failed`, `Cancelled`)를 추적합니다.
- `AshfoxOriginPlugin`은 `GridCell`과 `f64` `CellLocalOffset`으로 부동 원점을 보정합니다.
- `AshfoxRegionalPlugin`은 관찰자 주변의 타일을 스트리밍합니다. 가장 세밀한 타일이 표시되면 `AshfoxRegionalGround`로 높이, 보행 가능 여부, 지하 구간을 조회할 수 있습니다.
- `AshfoxWorldPhase::Active`를 벗어나면 `DespawnOnExit(AshfoxWorldPhase::Active)` 엔티티를 디스폰하고, `AshfoxInstanceMap`을 비우며, `AshfoxChangeQueue` 세대를 올려 대기 중인 스트리밍 작업을 정리합니다.

## 제한

### Three.js

### 렌더링 프로필

팩에서 이름 있는 렌더링 프로필을 내보낼 수 있습니다. 팩을 `kit`으로 가져온 월드에서 `quality = kit.dusk;`로 선택합니다.

```ashfox
ashfox 1
module profiles {
  export design dusk : quality_profile {
    base = high; gi = balanced; sampling = ultra;
    clear_air = 2m; bloom_energy = 0.6; art_policy = warning;
  }
}
```

생략한 `look`, `post`, `gi`, `sampling`은 기본 단계에서 가져옵니다. 블룸은 선형 값 `bloom_onset`, `bloom_knee`, `bloom_energy`로 조절합니다. `art_policy`를 생략하면 비금속, 시야 거리, 휘도 목표를 검사하지 않습니다. `warning`은 `world.quality.warnings`와 `AshfoxLookPlan.quality.warnings`에 결과를 기록하고 `error`는 배포를 중단합니다. 물리적 범위는 항상 검사합니다.

호스트가 품질 단계를 지정하면 네 그룹이 함께 바뀝니다. 장면의 `quality`와 핸들의 `effectiveQuality`를 비교하세요. GI의 `getRayDiagnostics()`에서 요청한 `requestedTier`, 적용한 `tier`, 기기 제한 사유 `capReason`을 확인할 수 있습니다.

품질 단계별 예산은 `STOCK_QUALITY` 한 곳에서 정의합니다.

| 단계       | CSM 캐스케이드 | 최대 점광원 | 그림자 점광원 | 프레임당 점광원 그림자 면 | 주변 파티클 | 날씨 파티클 |
| ---------- | -------------- | ----------- | ------------- | ------------------------- | ----------- | ----------- |
| `ultra`    | 4              | 32          | 2             | 6                         | 65,536      | 16,384      |
| `high`     | 3              | 24          | 2             | 3                         | 32,768      | 8,192       |
| `balanced` | 2              | 16          | 1             | 2                         | 16,384      | 4,096       |
| `mobile`   | 1              | 8           | 0             | 0                         | 4,096       | 1,024       |

- 군중 에셋과 SDK를 함께 빌드하세요. BAT는 관절 변환을 저장합니다. 패치는 GLB의 STEP 트랙으로 인스턴스마다 아틀라스 좌표를 선택합니다.
- 해석할 수 없는 `spawnVfx(id, anchor)` ID는 `onDiagnostic`으로 보고하며(핸들러가 없으면 예외 발생) 아무것도 그리지 않습니다.
- 월드 지형의 모서리 하이라이트, 연결된 테두리, 접촉면 풍화는 `balanced`, `high`, `ultra`에서 동작하며 `mobile`에서는 생략합니다.

### Bevy 0.20.1

`AshfoxRegionalConfig`의 기본 예산은 동시 읽기 6개(8 MiB), 단계별 업로드 2개(2 MiB), 상주 타일과 실내 데이터 128 MiB입니다.

`GlbDecodeLimits` 기본 한도는 원본 GLB 입력 `64 MiB`, JSON 청크 `32 MiB`, 단일 버퍼 뷰 `64 MiB`, 전체 디코딩 `256 MiB`, bufferView `65,536`개, accessor `65,536`개입니다.

`AshfoxLookPlan::diagnostics`와 `AshfoxLookDiagnostics`는 대기 누락, 시간대 폴백, 환경 맵 누락, 미지원 필드를 보고합니다. `render` 기능이 꺼져 있을 때는 `clouds`, `valleyMist`, `alpenglow`, `mieHalo`를 보고합니다(`render` 활성 시 `aerial_agx.wgsl`이 네 필드를 모두 그리며 `mieHalo`는 낮은 태양의 플랜 적색화에도 적용됩니다). 초기 날씨는 플랜에 저장합니다. 명시한 `AshfoxWetnessState` 리소스의 값은 0을 포함해 초기값보다 우선합니다. 두 SDK 모두 공유 `filmGrade.core.glsl` 커널로 AgX 직후에 `grade`(`saturation`, `shadowFade`, `highlightFade`, `contrast`, 중립 기본값 `1`, `0`, `0`, `1`)를 적용하며 기존 `grade_warm`/`grade_cool` 분할 톤은 제거되었습니다. Bevy SDK에는 내장 `spawnVfx`, `createCrowd`, 점광원 큐브 그림자 예산 관리가 포함되어 있지 않습니다.

## 엔진 계약

두 SDK는 같은 에셋 규칙을 따르므로 하나의 내보내기 결과가 런타임마다 일관되게 동작합니다.

- **앵커와 히트존**: 배치의 유일한 기준은 내보낸 GLB 노드입니다. 익스포터는 `anchor_<id>`와 `hitzone_<id>`를 본 아래에 본 로컬 포즈 `inverse(boneWorld) * 모델공간포즈`로 기록합니다. 히트존 노드는 기본 자세에서 모델 축을 유지하므로 `size`는 모델 축 기준입니다. `.hooks.json` 위치는 모델 공간 메타데이터일 뿐 배치 대체값으로 쓰지 않습니다. `.hooks.json`에 선언됐지만 GLB 노드가 없는 앵커나 히트존은 오류(`has no GLB node`)로 보고하고 임의로 만들지 않습니다.
- **애니메이션 큐와 루프 모드**: 각 클립의 glTF `extras`(`ashfoxLoop`, `ashfoxDurationSeconds`, `ashfoxCues`)가 유일한 기준입니다. Three.js는 `GLTFLoader`로 읽고, Bevy 0.20.1은 `register_ashfox_glb_source` / `normalize_glb`로 `extras`를 보존합니다.
- **VFX 수명**: Three.js에서 `once` 효과는 `durationSeconds`에 끝나고, `loop` 효과는 `stop()`을 호출하거나 소유 액터가 해제될 때까지 유지됩니다.

### 나무와 풀꽃

v1의 `limb`에 `mid`와 `end_radius`를 지정하면 휘면서 가늘어지는 줄기를 만들 수 있습니다. 가지는 부모 가지 위에서 시작합니다. 축을 직접 지정하지 않으면 나뭇결은 각 구간이 자라는 방향을 따릅니다. `std/structure/tree/anatomy` 모듈에는 뿌리와 갈라진 가지 프리팹이 있습니다. 다른 팔레트도 나무껍질과 잎 블록을 선택해 같은 연산으로 구성합니다. 중심이 서로 다른 `canopy`를 겹치고 `density`와 `hollow`를 조절해 빛이 통할 틈을 냅니다. `bark` 텍스처 레이어는 시드에 따라 나무껍질의 홈과 옹이를 만듭니다. 길가에 심을 때는 지면과 첫 가지 사이에 보행 공간을 확보합니다.
