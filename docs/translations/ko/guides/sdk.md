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
| `three` | `ashfox-three.ts`, `session.ts`, `harbor.json`, `basis_transcoder.js`, `basis_transcoder.wasm`, `THIRD_PARTY_NOTICES.basis-transcoder.md`                                      | `GLTFLoader` + `MeshoptDecoder`, LOD, 훅, 큐, 풀링된 3D 오디오·VFX, GPU-BAT 군중, 스트리밍 월드, 대기·후처리 파이프라인, `getStats()` |
| `bevy`  | `bevy/` 워크스페이스(`Cargo.toml`, `Cargo.lock`, `src/lib.rs`, `src/hooks.rs`, `foundation/`, `streaming/`, `look/`, `animation/`, `examples/*.rs`) | Bevy `=0.20.1`용 `AshfoxPlugins`, 기본 헤드리스 서버 프로필, GLB 정규화와 네이티브 룩 바인딩을 포함하는 선택적 `client` 기능                 |

### Three.js

`<build.directory>/sdk/`의 `ashfox-three.ts`를 임포트하세요. 외부 런타임 의존성은 `three`뿐입니다. KTX2 텍스처를 쓰는 월드를 불러올 때는 `basis_transcoder.js`와 `basis_transcoder.wasm`을 앱 옆에서 함께 제공하세요.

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

{{source-code:2}}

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

{{source-code:3}}

헤드리스 프로필에서는 `build_server_app(asset_plugin)`이 `MinimalPlugins`, `AssetPlugin`, `AshfoxPlugins`를 구성합니다. 클라이언트 프로필에서는 `AssetPlugin`보다 먼저 정규화 GLB 소스를 등록하고, `AshfoxWorldPhase::Active`로 전환한 뒤 `spawn_gltf_instance`로 씬을 생성합니다.

{{source-code:4}}

- `spawn_gltf_instance`는 `GltfAssetLabel::Scene(index).from_asset(path)`를 `WorldAssetRoot`로 불러와 `AshfoxInstanceMap`에 `AssetKey -> Entity`를 기록하고 `AshfoxInstanceReady`를 발생시킵니다.
- 기존 `AssetKey`를 교체하면 단조 증가 소유자 토큰으로 이전 엔티티를 안전하게 디스폰합니다.
- `AshfoxAnimationPlugin`은 `AshfoxGraphCache`로 `AnimationGraph` 핸들을 공유하고 `SkeletonSchema::layer`, `AshfoxAnimationCue`, `AshfoxSet::SocketSync` 소켓 동기화를 지원합니다.
- `AshfoxChangeQueue`는 `(generation, key, label)` 변경을 중복 제거해 `AshfoxSet::SpawnBudget`에서 `AshfoxChangeDispatched`를 한 번씩 발행합니다.

## 항구 세션 실행하기

`fantasy_harbor`를 내보내세요. `current.json`, `generations/`와 같은 위치에 [부두 화면 빌드](sprites.md#play-the-quay-screen)의 `dist/game` 디렉터리를 `ux`라는 이름으로 복사하세요. `ux/manifest.json`, `ux/sprites/`, `ux/models/spruce_chest/`를 함께 두세요. 두 예제는 같은 `harbor.json` 시나리오를 읽습니다.

- **Three.js** — 생성된 `session.ts`에서 `playHarbor`를 가져오세요. 비어 있는 요소에 `position: relative`를 지정하고 CSS 픽셀 기준으로 320 × 180 이상 확보하세요. 디렉터리 URL 끝에 슬래시를 붙여 `const stop = await playHarbor(element, new URL('/harbor/', location.href), new URL('./harbor.json', import.meta.url))`를 호출하세요. 클릭하면 포인터가 잠깁니다. 메뉴를 닫거나 창으로 돌아왔을 때 잠금이 풀려 있으면 다시 클릭하세요.
- **Bevy** — 생성된 `bevy/` 디렉터리에서 `ASHFOX_REAL_EXPORT_DIR=/absolute/harbor cargo run --locked --features session --example session`을 실행하세요. 다른 시나리오 파일은 `ASHFOX_SCENARIO`로 지정합니다. 밤 장면을 보려면 `ASHFOX_STAGE=night`를 설정하거나 브라우저에서 네 번째 인수로 `'night'`를 전달하세요. Linux에서는 게임에서 Bevy의 `bevy_gilrs` 기능을 켜고 libudev 개발 패키지를 설치하거나 다른 백엔드로 Bevy 게임패드 이벤트를 보내세요. 화면에 쓸 언어를 지원하는 시스템 글꼴이 필요합니다.

1. 마우스나 오른쪽 스틱으로 문을 조준하고 E나 게임패드의 아래쪽 버튼으로 창고를 여세요. 재료를 모으기 전에 C를 눌러 제작 거절을 확인하세요.
2. 동전 위에서 F나 게임패드의 위쪽 버튼을 눌러 절반을 집으세요. 오른쪽으로 이동해 스페이스바나 게임패드의 왼쪽 버튼으로 내려놓으세요. 왼쪽으로 돌아가 Q나 오른쪽 범퍼로 나머지를 옮기세요. 열쇠와 손 칸을 차례로 클릭해 장착하세요. C나 왼쪽 범퍼를 누르면 동전 여섯 개로 제작합니다.
3. 인벤토리를 연 채 P나 Start를 누르고 다른 창으로 전환했다가 돌아오세요. Esc나 게임패드의 오른쪽 버튼으로 한 층씩 닫으세요. R이나 왼쪽 트리거를 누른 채 위를 가리키고 놓으면 배치 미리보기가 나타납니다. E를 두 번 눌러 배치하고 채집하세요. Enter로 채팅을 열고 메시지를 입력한 뒤 Enter로 보내세요. Z나 오른쪽 트리거를 길게 눌러 다시 조준하세요.

고정 스텝마다 플레이어 입력을 한 번씩 읽고 포커스가 있는 레이어만 각 이벤트를 처리합니다. 호스트는 주문 처리에 `delay`틱을 기다린 뒤 명령 ID와 다음 슬롯 스냅샷을 대조합니다. 배치를 영구 저장하려면 두 예제의 배치 승인 분기에서 `host.placed = true`에 저장 처리를 연결하세요. 예제의 블록은 세션 동안만 유지됩니다. 다시 마운트하기 전에 `stop()`으로 루프, 입력, 아틀라스와 월드를 정리하세요. 네이티브 앱은 창을 닫고 다시 실행하면 초기 상태로 시작합니다.

두 번째 스킨을 만들려면 `art`가 참조하는 스프라이트 소스를 같은 가문비나무 상자 모델이 있는 사용자 팩에 복사하세요. 모든 스프라이트 ID 앞에 `tide_`를 붙이고 재질의 색상 단계를 바꾼 뒤 최근접 필터로 팩을 다시 빌드해 `ux`에 두세요. 시나리오의 `art` 값을 바꾸되 `tide_slot#focused`처럼 상태 접미사는 유지하세요. `title`에 긴 번역문을 넣어 확인하세요. 입력 바인딩과 세션 코드는 그대로 사용합니다.

## 항구에서 걷고 활을 쏘고 수레 타기

위에서 내보낸 항구 월드를 그대로 씁니다. `std/asset/folk/arcana/pathfinder`, `std/asset/prop/shortbow`, `std/asset/prop/freight_cart` 모델을 넣고 최근접 필터링으로 [게임 팩](game-assets.md)을 빌드합니다. 각 경로의 마지막 이름을 에셋 ID로 씁니다. 내보낼 Pathfinder 사본에서 `"std/model/motion/humanoid/tasks"`를 `tasks`로 가져오고 모션 목록에 `sit = tasks.straight_sit`을 추가합니다. 팩의 `game-assets` 디렉터리 전체를 `current.json` 옆에 `crossing`이라는 이름으로 놓습니다. 이 예제는 모델 매니페스트를 직접 읽으므로 상점 아틀라스가 필요 없습니다.

- Three.js에서는 내보낸 `session.ts`의 `playCrossing(parent, root, scenario, host)`를 호출합니다. 앞의 세 인자와 종료 함수는 `playHarbor`와 같습니다. 네 번째 인자는 플레이어별 [블록 호스트](cli.md#local-block-edits) 연결입니다. Node에서 원본 월드로 `openBlockHost`를 열고 `prepare(command)`, `confirm(receipt)`, `discard(command, reason)`, `close()`를 연결합니다. 바이너리 범위를 `Uint8Array`로 전달하고 종료할 때 호스트를 닫습니다.
- Bevy에서는 설치한 `ashfox`를 PATH에 추가하고 `ASHFOX_WORLD_SOURCE=assets/worlds/fantasy_harbor.ashfox ASHFOX_CROSSING=1 ASHFOX_REAL_EXPORT_DIR=/absolute/harbor cargo run --locked --features session --example session`을 실행합니다. 원본 경로는 실행 디렉터리 기준입니다. 다시 실행해도 저장을 유지하려면 `ASHFOX_CHECKPOINT`에 전용 저장 파일 경로를 지정합니다.

WASD로 걷습니다. 문을 향해 E를 눌러 문짝을 움직입니다. 활에 다가가 F로 장착합니다. 표적을 향해 Z를 누른 채 스페이스바로 발사합니다. 명중하면 표적이 0.4초 동안 팔을 들고 그동안 접촉 법선이 표시됩니다. G로 현재 판정 모양을 확인합니다. 수레 승차 지점에서 B로 타고 W 또는 S로 운전한 뒤 다시 B로 내립니다. 하차 후 K로 저장하고 다른 곳으로 걸어갔다가 L로 복원한 뒤 계속 걷습니다. 무기를 장착한 채 지상에서 문이 멈춘 뒤 저장합니다.

월드 셀을 아직 읽지 못하면 경로가 비었다고 판단할 수 없습니다. 로드를 기다린 뒤 다시 시도합니다. 쿼리가 잘리면 범위를 좁히거나 공간 쿼리 예산을 늘립니다. 승차가 거부되면 계속 걸을 수 있습니다. 좌석 크기와 접근 공간, 소켓 아래 지지면을 확인합니다. 내릴 곳이 막히면 탑승 상태가 유지됩니다. 수레를 빈 곳으로 옮겨 다시 시도합니다.

다른 팩을 쓰려면 `harbor.json`의 `crossing`에서 모델 ID, 손 소켓, 발사 기준점, 클립 이름과 시작 위치를 바꿉니다. 차량에는 포즈에 맞춘 충돌 형상과 좌석이 있어야 합니다. 보행 캡슐과 착석 검사 형상을 탑승자에 맞춥니다. 배치와 문짝 ID는 실제 내보낸 월드와 일치해야 합니다.

**벽 편집** — 문 왼쪽 벽을 향해 걸어 막히는지 확인합니다. G로 표시를 켜고 X로 `crossing.wall`의 세 블록을 제거합니다. 반영이 끝나면 주황색으로 표시한 변경 영역을 파란 경로가 통과합니다. W로 집 안에 들어간 뒤 S로 밖으로 나옵니다. K로 저장한 뒤 다른 곳으로 걸어가서 L로 복원합니다. 보행 위치, 문, 열린 벽과 변경 리비전이 저장 시점과 같아야 합니다. 같은 브라우저 프로필로 같은 출처를 다시 열거나 저장 파일로 Bevy를 다시 실행한 경우에는 무기를 다시 장착한 뒤 L을 누릅니다. 원본 월드에 저장된 첫 편집을 다시 반영합니다. 통로를 비운 뒤 X로 벽을 복구하면 보행과 경로가 다시 막힙니다.

월드 이름, 인덱스 해시와 세션 세대가 호스트와 일치해야 합니다. 점유 중이면 비켜서 다시 시도합니다. 로딩이나 용량 문제라면 타일 로드와 호스트 바이트 한도를 확인합니다. 승인 여부가 불명확할 때는 재시도 전에 호스트 상태와 반영 결과를 확인합니다.

### 고정 스텝 하나 살펴보기

Three.js에서는 `new GameplayDebug(scene)`을 만들고 Bevy 클라이언트에서는 `gameplay::debug::GameplayDebug::default()`를 보관합니다. 포즈를 반영한 뒤 Three.js에서 `debug.update(view, read)`를, Bevy 단독 시스템에서 `debug.update(world, Some(&view), read)`를 호출합니다. `read`는 현재 스텝의 `GameplaySample`을 지연 순회하도록 반환합니다. Rust에서는 각 항목에 ID를 짝지어 줍니다. 쿼리 임시 공간을 다시 쓰기 전에 접촉 결과를 읽습니다.

레이어는 독립적으로 선택합니다. `solids`는 포즈를 적용한 상자나 볼록체 모서리, `contacts`는 접촉 법선, `sweeps`는 이동 쿼리, `sockets`는 본 축입니다. `seats`와 `entries`에는 바닥 중심 기준의 여유 공간 프레임을, `attacks`와 `hurt`에는 연속된 전투 포즈를 줍니다. `links`는 경로의 이웃 점, `steering`은 속도로 1초간 이동할 거리입니다. `dirty`에는 성공한 편집 결과와 변경 인덱스, 블록 크기를 줍니다. 변경 셀은 반영된 리비전에서만 표시됩니다. Rust에서는 대응하는 `DebugLayer` 열거형 값을 씁니다.

`revision`, 절대 좌표의 관찰점 `observer`, 렌더 원점 `origin`, 미터 단위 표시 거리 `distance`, 양수인 `visits`와 `segments` 한도를 설정합니다. 모든 항목을 보려면 `selection`을 생략합니다. 선택할 때는 충돌 형상, 소켓, 피격 부위 또는 명령의 정확한 ID를 줍니다. 한도에 이르면 `truncated`가 설정됩니다. 레이어를 비우거나 `undefined` 또는 `None`을 넘기면 읽기를 건너뛰고 그리기 자원을 해제합니다. 종료할 때 `dispose()` 또는 `dispose(world)`를 호출합니다. 카운터는 방문한 항목 수와 표시 선분 수, 제출 배치 수, 정점 데이터 바이트를 나타냅니다.

## 플레이 세션 저장과 복원

두 엔진에서 같은 검증된 지역 인덱스를 사용합니다. 호스트가 확인한 월드 ID, 인덱스 다이제스트와 예상 편집 리비전을 `base`에 지정합니다. 초기 액터 맵과 셀, 에셋, 액션 큐, 소켓 용량, 상호작용 대상을 부작용 없이 검사하는 함수를 제공합니다. 저장소는 게임에서 관리합니다.

편집을 준비하기 전에 `blocks.begin()`을 호출합니다. 성공한 결과만 `blocks.committed`에 넘기고 거절된 요청은 `blocks.cancelled()`로 마칩니다. 고정 스텝의 이벤트 전달이 끝난 뒤 저장합니다. 처리 중이면 명령과 예약, 문짝 이동이 끝난 뒤 다시 시도합니다.

```ts
const session = new DeltaSession(game, (g) =>
  captureDelta(base, g.blocks, {
    ...g,
    tick: g.sim.tick,
    period: g.sim.period,
    entities: g.sim.settled(g.assetFor, g.motors),
  }),
);
const bytes = DeltaSession.serialize(session.snapshot(base));
await storage.put(slot, bytes);
const saved = await storage.get(slot);
DeltaSession.validate(saved, base);
const previous = await session.restore(saved, base, openIsolatedGame);
previous.dispose();
```

`openIsolatedGame`은 같은 원본에서 별도 인스턴스를 엽니다. 지역 편집 API로 각 변경 묶음을 반영하고 액터를 불러온 다음 장비, 좌석, 화물 연결을 복원합니다. 새 핸들로 상호작용과 전투 상태를 복원하고 `new DeltaBlocks(world.revision, document)`로 편집 상태를 초기화합니다. 실패한 인스턴스는 `discard`에서 정리합니다. 교체 후에는 `session.current`를 사용합니다.

Bevy에서는 세션 소유자에 `DeltaCandidate`를 구현합니다. `read`에서 `DeltaDocument::capture`를 호출하고 새 루트와 소켓에는 `DeltaBindings`를, 별도 월드의 편집에는 `BlockTransaction::stage`를 사용합니다. 이벤트 전달 후 `snapshot(&base)?.serialize()?`를 호출하고 세션을 단독으로 제어할 때 `restore(&bytes, &base, open_isolated_game)?`를 호출합니다. 성공하면 이전 세션이 반환됩니다.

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
- `world.setTimeStage(stage)`와 `world.setWeather(preset)`으로 시간대(`dawn`, `noon`, `golden_hour`, `night`)와 날씨 프리셋을 바꾸고, `world.getActiveNightLights()`로 활성 야간 조명을 가져옵니다.
- `world.setWetness(partial)`, `world.getWetness()`, `world.queryWetExposureAt(wx, wy, wz)`로 강우 젖음을 관리합니다. 정적 산포는 내보낸 원점에서 월드 로컬 Y로 0.5 m 위의 노출을 샘플링합니다.
- `createAshfoxWorldAtmosphere`가 하늘 돔, 구름, Rayleigh/Mie 산란, CSM을 구동하고 `createPostGraph`가 후처리 파이프라인을 실행합니다.
- 점광원 그림자는 품질 단계별로 프레임당 갱신할 큐브 면 수를 제한합니다(`mobile` 0, `balanced` 2, `high` 3, `ultra` 6). 캐스터가 이동하거나 스트리밍 또는 LOD가 바뀌기 전까지는 정적인 면을 재사용합니다. 렌더링 전에 프레임마다 `world.update(dt, camera)`를 한 번 호출하세요.

### Bevy 0.20.1

- `plan_world_look_from_json`은 리전 장면 파일의 바이트에서 지정한 `LookStage`(`Dawn`, `Noon`, `GoldenHour`, `Night`)의 검증된 `AshfoxLookPlan`을 만듭니다. 활성 플랜은 `AshfoxLookRegistry`에 저장합니다.
- 관리할 엔티티에는 `AshfoxLookCamera`, `AshfoxLookSun`, `AshfoxLookSceneRoot`, 그리고 선택적으로 `AshfoxLookEnvironmentMaps`를 붙입니다.
- `render` 기능(`client`에 포함)을 켜면 `AshfoxLookPlugin`이 `DirectionalLight`, 물리 하늘/구름 및 40m 청정 대기 고도 안개, 공유 AgX 디스플레이 변환, 가산 HDR 블룸, `Exposure`, Ashfox가 소유한 재질의 발광 배율, 젖음/물웅덩이/물/유리 확장, 전용 카메라 IBL(`AtmosphereIbl` 또는 호출자 제공 큐브맵)을 바인딩합니다.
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
