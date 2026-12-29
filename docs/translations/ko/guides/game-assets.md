# 엔진 중립적인 게임 에셋

Minecraft 팩은 여러 전달 대상 중 하나입니다. 일반 복셀·로우폴리 게임은 `packs[].format: game_assets`로 GLB 모델, PNG 스프라이트, WAV·OGG 변형, 엔진 중립적인 런타임 매니페스트 `manifest.json`을 생성합니다. 게임은 빌드 경로를 추측하지 않고 설정된 ID로 에셋을 찾습니다.

같은 `.ashfox` 원본과 이름 있는 `exports`를 한 번의 원자적 빌드에서 여러 게임 팩·Minecraft 팩에 전달할 수 있습니다. 새 소스 언어를 도입하거나 컴파일러를 특정 엔진에 결합하지 않습니다.

## 색상·재질과 호스트 기능 요구 사항

일반 게임 팩 에셋(모델, 구조물, 스프라이트, 타일, 사운드)은 `manifest.json`으로 색인되는 표준 glTF 2.0/GLB, PNG, WAV/OGG 파일입니다. 호환되는 glTF 2.0, PNG, WAV/OGG 리더는 Ashfox SDK 없이도 이를 열 수 있습니다. 스트리밍 월드(`current.json`과 그것이 가리키는 세대 파일)는 유지되는 SDK 런타임 하니스로 로드합니다.

알베도는 sRGB로 작성하며 픽셀 아트 알베도 텍스처의 nearest 필터링을 유지합니다. 입방체 형상, PBR metallic-roughness/occlusion/emissive 채널, 알파 컷아웃/블렌드 모드, 스킨, 애니메이션 클립은 표준 glTF 2.0 형식으로 보존됩니다. 톤 매핑, 단일 sRGB 디스플레이 출력, 선택적 후처리는 호스트 엔진이 담당합니다.

- **Three.js**: `NeutralToneMapping`과 `SRGBColorSpace` 출력의 포워드 WebGL2 렌더링.
- **Bevy 0.20.1**: `AssetPlugin`보다 먼저 `register_ashfox_glb_source`를 등록하는 네이티브 클라이언트(`--features client`). `AshfoxLookPlugin`이 공유 AgX 디스플레이 변환, 가산 HDR 블룸, 40m 청정 대기 원근 안개, 물리 하늘/구름, `Exposure`, 젖음/물웅덩이/물/유리 재질을 연결합니다.
- **다른 엔진**: 아래 필수 확장을 지원하는 임포터로 표준 glTF 2.0/GLB, PNG, WAV/OGG 파일을 직접 불러오세요.

두 SDK는 GLB 재질의 `extras.ashfoxPane`으로 유리창을 식별합니다. 재질 이름을 바꿔도 셰이더는 그대로 유지됩니다. 유리창은 거리에 관계없이 한 번만 블렌딩됩니다. 실내가 로드되기 전에는 `extras.ashfoxBackingRoom`이 창 뒤의 면을 해당 방과 연결하므로 창에 햇빛과 켜진 조명이 반영됩니다.

### 필수 glTF 확장과 호스트 기능 제한

모든 모델·구조물·VFX GLB는 `extensionsRequired`와 `manifest.json`의 `requiredExtensions` 배열에 필수 확장을 기록합니다.

- `KHR_mesh_quantization`: 정점 위치·법선·UV를 압축 정수형(`SHORT`/`UNSIGNED_SHORT`/`BYTE`)으로 정량화합니다. 호스트는 정량화된 접근자를 지원해야 합니다(Three.js `GLTFLoader`, Bevy 0.20.1 SDK의 `register_ashfox_glb_source`, 그 외 `KHR_mesh_quantization`을 구현한 glTF 2.0 임포터에서 지원).
- `EXT_meshopt_compression`: 지오메트리 버퍼가 Meshopt로 압축됩니다. 호스트는 Meshopt 디코더를 활성화해야 합니다(Three.js `MeshoptDecoder`, Bevy 0.20.1 SDK의 `register_ashfox_glb_source`, 또는 다른 glTF 2.0 임포터의 `meshoptimizer` 디코더).

`KHR_mesh_quantization` 또는 `EXT_meshopt_compression`을 지원하지 않는 호스트는 Ashfox GLB를 디코딩할 수 없습니다. 조명을 받는 `painterly` 표면에서는 보호되지 않은 색상 램프의 알베도에 변화를 주며, 오클루전은 ORM에 유지되고 명시한 PBR 설정이 `steel` 같은 차트 토큰보다 우선합니다.

## 설정

[쇼케이스 프로젝트](/downloads/showcase.zip)를 풀거나 저장소의 `docs/showcase/.ashfoxworkspace`에서 전체 다중 도메인 구성을 확인할 수 있습니다. 팩 선언은 다음과 같습니다.

{{source-code:0}}

표시한 필드는 모두 필수입니다. `source`는 export 이름, `id`는 런타임 ID, `path`는 패키지 안 상대 디렉터리입니다. 패키지 안 ID는 고유해야 합니다. 바이트가 같아도 파일·폴더 충돌과 중복 출력 경로는 실패합니다. 경로는 팩 밖으로 나가거나 예약 `manifest.json`을 차지할 수 없습니다. 연결은 `glb`, `png`, `wav` export만 받으며 Minecraft 전용 파일 트리를 일반 모델로 해석하지 않습니다.

`audio`에는 `wav` 또는 `ogg`를, `spriteFilter`에는 `nearest` 또는 `linear`를 문자열 하나로 지정하세요. 값이 하나만 들어 있는 배열도 허용하지 않습니다.

`audio: wav`에는 외부 인코더가 필요 없습니다. `audio: ogg`는 외부 도구 없이 내장 WebAssembly OGG Vorbis 인코더로 사운드를 변환합니다. 사운드가 없으면 오디오 인코딩을 실행하지 않습니다. WAV 원본 export는 별도로 유지됩니다. 항상 폴더를 출력하며 `archive: true`는 그 파일만 포함하고 루트에 `manifest.json`을 두는 안정적인 ZIP을 추가합니다.

## GLB 인코딩과 임포트 설정

모든 모델·구조물·VFX GLB는 정량화된 정점 속성과 Meshopt 압축을 사용한 단일 바이너리 압축 `.glb` 포맷으로 출력되며 텍스처·메시·재질·스킨·애니메이션 클립이 하나의 GLB에 포함됩니다. 정적 장면에는 idle이 필요 없지만 형상·텍스처 커버리지·작성한 애니메이션은 검증합니다. Minecraft 액터 대상의 idle 요건은 유지됩니다.

GLB export 선언은 진입점과 출력 디렉터리를 지정합니다.

{{source-code:1}}

런타임 매니페스트는 GLB의 `requiredExtensions`(`KHR_mesh_quantization`, `EXT_meshopt_compression`)를 기록합니다.

GLB는 기존 glTF exporter와 같이 원본 `u` 하나를 1/16미터로 인코딩합니다. `coordinateSystem: gltf2`는 인코딩된 좌표계입니다. 축·좌우손 좌표계 변환은 엔진의 GLB 임포터에 맡기세요. `unitsPerMeter`는 추가로 적용된 변환이 아닌 게임 임포트 힌트이며, 임포터가 처리하지 않으면 한 번 적용합니다. 미터당 엔진 단위 하나는 1, 센티미터 단위는 100을 사용합니다.

스프라이트 메타데이터에는 캔버스 크기와 `pixelsPerUnit`이 있습니다. 단위당 16픽셀이면 16픽셀 스프라이트의 너비가 게임 단위 하나입니다. 아틀라스에는 항상 최근접 샘플링을 사용하며 `spriteFilter`는 개별 이미지에 적용합니다.

## 런타임 매니페스트

반환된 팩 대상에는 다음이 들어갑니다.

{{source-code:2}}

`manifest.json`은 `format: ashfox-game-assets`, `version: 1`, ID순 `assets`를 가집니다. 파일 경로는 매니페스트 폴더 기준입니다. 팩에 GLB 에셋이 두 개 이상 포함되면 동일한 내장 PNG 텍스처는 SHA-256 콘텐츠 해시 기준으로 `textures/<hash12>.png`에 한 번만 저장되고(`manifest.json`의 `sharedTextures`에 기록), 각 GLB는 상대 URI로 공유 PNG를 참조하며 불필요한 이미지 바이너리를 제거합니다. 단일 GLB 팩은 단독 배포 편의를 위해 텍스처를 GLB 내부에 유지합니다. 게임 폴더에는 절대 경로·컴파일 영수증·Minecraft 등록 파일이 없습니다. 영수증은 정식 빌드 번들에 남습니다.

| 종류        | 런타임 필드                                                                                                                                                                                                                                                                                                                                    |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`     | `model` 경로, glTF 좌표 규칙, `unitsPerMeter`, 필수 확장, 동작 이름·GLB `clipId`·길이, 모델 `colliders`(충돌 부품, 기본 자세 경계, 사용 공간), 선택적 `crowd` (`settings { crowd = true; }` 시 `.bat.bin`·`.bat.json` 경로 및 클립 행 메타데이터)                                                                                                       |
| `structure` | `model` 경로, `meta` (`.structure.json`), `colliders`, `unitsPerBlock`, 필수 확장, `size`, 구역·조명·상호작용 수                                                                                                                                                                                                                               |
| `sprite` | 캔버스의 `width`, `height`, `pixelsPerUnit`. 프레임의 공간 정보는 아틀라스에 저장합니다. 개별 이미지에는 `image`, `filter`와 선택 사항인 `nineSlice` 여백이 있습니다. |
| `sound`     | 코덱, 파일 경로·`frames`·`durationSeconds`·`sampleRate`·채널 수·`playback` 및 갭리스 OGG 루프 구간(`loopStartSample`, `loopEndSample`), `stream`(루프와 6초 이상 변형은 스트리밍, 짧은 원샷은 메모리에 미리 로드)을 가진 변형. Vorbis 인코더를 사용할 수 있는 `wav` 팩에서는 스트리밍 변형을 `.ogg`로 변환하고 변형 단위 `codec: "ogg"`를 표기 |

좌석이나 적재함은 바닥을 지탱하는 컴포넌트 본 안에 로케이터를 둡니다.
예를 들어 바퀴 달린 차량의 `body` 본에는
`locator bay { role = "cargo"; frame = "cargo"; capacity = (10u, 8u, 12u); load = (8u, 6u, 8u); entry = (0u, 12u, 0u); exit = (0u, 12u, 0u); }`를 씁니다.
같은 관절의 리그 소켓이나 앵커 하나를 지정하거나 본 기준 `at`과 선택적 `rotate`로 바닥 중심을 지정합니다. 컴파일러는 빈 공간과 하중 밑면 전체의 지지를 확인합니다. 빈 공간을 향하는 충돌 부품의 면이 내벽이며 공간 자체에는 물질이 없습니다.

`role = "seat"`에서는 진입점과 이탈점이 승하차 후보입니다. 두 역할 모두 소켓 한 축을 따라 바깥쪽으로 향하는 오프셋을 씁니다. 선택적 `lift`만큼 올린 뒤 오프셋 방향으로 개구부를 통과하며 진입은 역순입니다. 각 방향에서 하중 전체가 모델을 통과할 수 있어야 합니다. 뚜껑이나 문은 `clip = "slide_open"; time = 1s;`처럼 확인할 자세를 지정합니다. 클립을 생략하면 기본 자세로 검사합니다. 탑승하거나 짐을 내리기 전 현재 자세와 주변 환경에서 다시 확인하세요.

Three.js에서는 `actor.colliders?.spaces`, Bevy에서는 `GameAssetEntry::Model`의 `colliders`를 읽습니다. 로컬 `box`(최솟값과 최댓값)나 `convex`(꼭짓점의 볼록 껍질)에 현재 `bone` 변환을 적용합니다. `aabb`는 기본 자세의 광역 제외 검사에만 씁니다. 소켓 좌표는 미터 단위입니다. `mirror`가 설정되면 X축을 반전한 뒤 XYZ 각도(도)로 회전하고 `origin`만큼 이동한 다음 본 변환을 적용합니다.

### Bevy 공간 쿼리 병렬 실행

`SpatialWorld::new`는 월드와 초기 `SpatialAllowance`를 반환합니다. 클라이언트나 헤드리스 서버에 월드를 리소스로 등록합니다. SDK의 `SpatialPlugin`이 `First`에서 작업 예산 리소스를 교체하며, 한 프레임의 모든 고정 스텝이 이 예산을 공유합니다. 순차 실행 시스템은 `Res<SpatialWorld>`, `Local<SpatialScratch>`, `ResMut<SpatialAllowance>`를 받습니다. 이동, 탑승, 전투, 카메라 예제에는 이 참조들을 `gameplay::SpatialReader`로 묶어 전달합니다.

병렬로 읽을 때는 고정된 게임 ID 순으로 배치를 정렬하고 각 배치의 쿼리를 시뮬레이션 순서대로 처리합니다. 동시에 읽는 작업마다 `world.scratch()`를 미리 할당합니다. 풀 크기와 관계없이 실행 전에 예산을 나눕니다. 가중치가 같은 두 배치라면 다음과 같이 남은 예산을 나눌 수 있습니다.

```rust
let revision = world.pin()?;
let world = &*revision;
let total = frame.remaining();
let first = frame.split(total.div_ceil(2));
let second = frame.split(total / 2);
let unused = AsyncComputeTaskPool::get().scope(|scope| {
    for ((queries, scratch), mut share) in batches.into_iter().zip([first, second]) {
        scope.spawn(async move {
            for q in queries {
                let answer = world.query(q, scratch, &mut share);
                consume(answer);
            }
            share
        });
    }
});
for share in unused {
    assert!(frame.join(share));
}
```

작업을 합칠 때까지 리비전 가드를 유지하세요. 작업이 고정된 상태를 읽는 동안에도 편집 반영, 포즈 갱신, 원점 이동, 리프 해제를 진행할 수 있습니다. 가드를 해제하면 예약한 공간이 반환됩니다. 복셀 충돌 및 경로 조회에는 `AshfoxRegionalState::pin_voxels()`로 상주 테이블과 해당 셀 리비전을 함께 유지하세요. 스크래치를 재사용하기 전에 충돌 결과를 처리합니다. `miss`만 빈 공간을 보장합니다. 다른 월드나 이전 프레임의 예산을 쓰면 `invalid`, 작업 예산이나 스크래치가 부족하면 `truncated`가 반환됩니다.

### 속이 빈 모델 만들기와 적재

바닥 가장자리에 판재를 세우고 테두리에도 두께를 줍니다. 각 상자의 안쪽 면에도 텍스처가 입혀집니다. 바닥부터 입구까지 가운데를 비워 두세요. 뚜껑이 있으면 짐을 들어 올릴 수 있는 자세를 지정합니다. 표준 `spruce_chest`는 `open` 상태에서 짐을 꺼낼 수 있습니다. 걸쇠가 경첩 쪽 통로를 가로막아 적재점을 앞쪽에 두었습니다.

아래 코드를 `travel_flask.ashfox`로 저장하세요. 표준 용기의 받침, 바닥, 벽, 목과 적재 프레임을 재사용합니다. 몸통 내부는 2u × 2u지만 목을 통과할 수 있는 짐의 단면은 1u × 1u입니다.

```ashfox
ashfox 1
model travel_flask {
  import "std/model/rig/rigid" as rigid;
  import "std/model/prop/vessel" as vessel;
  import "std/asset/furniture/decor_finishes" as finishes;
  settings { density = 16; forward = north; profile = prop; }
  skeleton = rigid.RigidRoot;
  use flask : vessel.HandledJugBase {
    frame = rigid.RigidRig;
    skin = finishes.HandledJugFinish;
  }
  use shell : vessel.HandledVessel {
    height = 5u; depth = 3u; shoulder = 3u;
    hardware = vessel.GripFinish;
    frame = rigid.RigidRig;
    skin = finishes.HandledJugFinish;
  }
}
```

표준 탈것과 함께 `std/asset/folk/villager`, `std/asset/furniture/linen_stack`을 내보내세요. 매니페스트의 전체 공간 ID로 프레임을 찾고 지정된 본에 모델을 붙입니다. 자세가 바뀔 때마다 로컬 프레임을 적용합니다. 작성 단위 1u는 1/16 m입니다.

| 모델 | 공간 | 배치 |
| --- | --- | --- |
| `freight_cart` | `body/body/tailgate` | 후방 입구를 쓰기 전에 `std/asset/prop/cart_tailgate`를 12u 들어 올려 분리합니다. |
| `freight_cart` | `body/body/bed` | 4u × 3u × 4u 크기의 천 더미를 로컬 Z축 +20u 지점에서 바닥 중앙으로 밀고 뒷문을 다시 끼웁니다. |
| `sailing_boat` | `body/root/well` | 바닥보다 8.5u 높은 위치에서 로컬 Z축 +14u 지점부터 접근해 늑재 사이로 짐을 내립니다. |
| `freight_cart`와 `sailing_boat` | `body/body/driver`와 `body/root/bow_seat` | 주민의 `sit` 클립을 재생합니다. 좌석 프레임에서 모델 루트를 8.6165u 내리고 로컬 X축 +18u 지점에서 접근합니다. 배의 프레임은 이미 뱃머리를 향합니다. |

좌석의 하중은 탑승자가 지지되는 부분을 나타냅니다. 주민의 엉덩이는 루트보다 11u 높습니다. 다리를 80° 굽힌 상태에서 엉덩이를 좌석 위 2.3835u에 두면 허벅지가 깊이 4u인 좌판의 앞쪽 모서리에 닿습니다. 바깥으로 뻗은 발과 머리, 팔도 움직이는 물체와 충돌하는지 확인하세요.

고정된 용기도 바닥 중심에 맞춰 배치합니다. 내용물을 꺼내려면 진입 경로를 거꾸로 따라갑니다. 설치한 블록은 Three.js에서 `applyEdits`, Bevy에서 `apply_edits`로 조작합니다. 같은 좌표에 블록 ID와 방향을 유지하고 새 상태 코드를 쓰세요. 변경이 성공하면 해당 전이에 선언된 소리와 시각 효과 큐를 선언 순서대로 한 번씩 받습니다. 불러오기와 복원은 큐를 발생시키지 않습니다.

장면에 맞는 에셋을 고르세요.

| 내용물이나 뚜껑이 있는 에셋 | 적재 가능한 빈 용기 | 따로 넣을 물건 |
| --- | --- | --- |
| `linen_basket` | `empty_basket` | `linen_stack` |
| `fruit_bowl` | `empty_bowl` | `fruit` |
| `hammer_tray` | `empty_tray` | `smiths_hammer` |
| `barrel` | `open_barrel` | `linen_stack` |
| `spruce_crate` | `open_crate` | `linen_stack` |

표에서 적재 프레임을 제공하는 에셋은 빈 용기뿐입니다. `quench_trough`, `washstand`, `yard_farm.Trough`의 수면은 충돌 부피가 없는 평면이므로 물속에서도 적재 프레임을 사용할 수 있습니다.

### 스프라이트 아틀라스

스프라이트가 있는 게임 팩은 `sprites/`에 PNG 하나와 JSON 하나를 씁니다. 경로와 해시는 `manifest.json`의 `spriteAtlas.image`와 `spriteAtlas.manifest`에서 확인하세요. 파일은 아틀라스가 소유하므로 개별 에셋의 `files`는 비어 있습니다. 정지 이미지를 따로 내보내려면 `compileGamePack`에 `packAtlases: false`를 전달하세요. 클립에는 아틀라스가 필요합니다. 디코딩한 캔버스 합계가 2048×2048픽셀을 넘거나 여백을 포함한 프레임이 한 장에 들어가지 않으면 빌드가 실패합니다.

`ashfox-sprite-atlas` 문서에는 두 표가 있습니다.

- `sprites`는 프레임 ID별 공간 정보를 담습니다. 정지 이미지는 게임 에셋 ID를 그대로 쓰며 클립이 없습니다. 그 외 로컬 이름은 `actor#hold`처럼 에셋 ID와 `#` 뒤에 붙입니다. 각 프레임은 소유자 `sprite`, 원래 `width`와 `height`, 기준점 `pivot`, 이름이 있는 `sockets`, `hit`, `hurt`, `solid` 종류의 `hitboxes`를 가집니다.
- `clips`에는 클립 ID별로 소유자 `sprite`, 양의 정수 `ticksPerSecond`, `loop` 방식(`once` 또는 `loop`), 순서가 있는 `frames`와 `events`가 있습니다. 각 단계에는 `frame`과 양의 정수 `duration`이 있습니다. 이벤트는 `name`과 0 이상 전체 길이 미만의 정수 틱 `offset`을 가집니다. 같은 틱에서는 선언 순서를 유지합니다.

좌표는 왼쪽 위 픽셀 경계를 원점으로 오른쪽과 아래로 증가합니다. 사각형 `{x,y,w,h}`는 오른쪽과 아래 경계를 제외합니다. 아틀라스의 `packed`를 원본 캔버스의 `trim` 위치에 복사하세요. 같은 조각은 저장 공간을 공유합니다. 빈 프레임은 두 사각형 없이 시간만 차지합니다. `nineSlice` 프레임은 캔버스 전체와 네 방향의 고정 여백을 유지합니다.

엔티티 원점에 기준점을 놓습니다. 기준점이 (8,12)이고 단위당 16픽셀이면 (8,1)의 소켓은 원점보다 0.6875단위 위에 있습니다. 잘라내도 소켓은 움직이지 않습니다. 캔버스 경계를 화면 픽셀에 맞추고 정수 배율을 사용하세요. SDK는 패킹한 경계에서 UV를 구하고 각 칸 바깥으로 복제한 두 텍셀을 제외하며 밉맵 없이 최근접 샘플링을 사용합니다.

Three.js에서는 `await runtime.loadSpriteAtlas(signal)`을 한 번 호출하세요. `map: atlas.texture`와 `transparent: true`를 설정한 재질을 공유하고 `atlas.frame(id)`를 기준점에 놓는 메시의 지오메트리로 사용합니다. 빈 프레임은 `undefined`를 반환합니다. 사용 후 지오메트리, 재질, 공유 텍스처를 해제하세요.

Bevy에서는 client 기능과 `AshfoxAssetsPlugin`을 켜고 `asset_server.load::<SpriteAtlas>("game-assets/manifest.json")`으로 읽습니다. 사용하는 동안 핸들을 유지하고 `atlas.frame(id)`가 반환한 `(Sprite, Anchor)`가 있으면 기준점에 배치하세요. 모든 스프라이트가 이미지 핸들 하나를 공유합니다. 소켓과 상자의 모서리는 `sourceToWorld` 또는 `source_to_world`로 변환합니다.

모델과 구조물은 모두 `asset.colliders`를 제공합니다. 내부 `colliders` 목록에는 GLB와 같은 오른손 좌표계에서 +Y를 위로 삼은 로컬 미터 단위의 상자나 볼록 껍질이 들어갑니다. 시각적 경계 `aabb`가 커도 목록이 비어 있으면 물리 충돌체가 없습니다. 모델은 지정된 본 변환을, 구조물은 `root`의 항등 변환을 적용한 뒤 배치 회전과 이동을 한 번만 적용합니다. 구조물은 한 블록이 1미터이며 X와 Z의 원점은 바닥 면적의 중심이고 Y는 기단에서 잽니다. 진입 칸과 층 높이는 `meta.navigation`에서 읽습니다.

이동하는 인스턴스에는 `SpatialBody`를 사용합니다. 격자 칸이 확정된 상태의 충돌과 선택을 처리하므로 같은 물체를 다시 등록하면 접촉이 중복됩니다. 리그의 피격 부위는 물리 충돌체와 별개입니다.

## 다양한 감염체로 게임 팩 구성하기

`ashfox library std eject asset/folk/infected/drifter`를 실행합니다. `clutcher`, `breacher`, `lurker`도 같은 방식으로 꺼냅니다. 꺼낸 모델을 위에서 설정한 게임 팩의 항목으로 등록하고 확장자를 뺀 파일 이름을 에셋 ID로 씁니다. 팩을 줄이려면 모델의 `motions` 목록에 필요한 바인딩만 남깁니다. 네 모델 모두 BipedRig를 쓰며 양손이 비어 있어야 합니다.

다음 예제는 Three.js 런타임과 월드에서 시간을 직접 진행합니다. 호스트는 개체마다 고정된 32비트 시드를 제공합니다. 곱셈 결과의 상위 세 비트로 비틀걷기, 몸을 낮춘 걸음, 전력 질주, 기어가기의 가중치를 각각 3, 2, 2, 1로 정합니다. 시드 2, 4, 3, 8은 이 순서대로 네 걸음을 선택합니다. 같은 걸음을 쓰는 개체는 등장 시점을 엇갈리게 합니다. 실제 게임에서는 런타임이 시간을 진행하게 하고 `consume` 안에서 충돌을 처리합니다. 변위를 적용할 때까지 이전 방향을 유지합니다.

```js
function gait(seed) {
  const slot = Math.imul(seed, 0x9e3779b1) >>> 29;
  return slot < 3 ? 'shamble' : slot < 5 ? 'skulk' : slot < 7 ? 'sprint_frenzy' : 'crawl';
}

async function spawnInfected(id, seed, x) {
  const actor = await runtime.spawn(id, { world });
  actor.root.position.x = x;
  const active = new Set();
  actor.onCue('*', ({ name, cue }) => {
    if (cue.edge === 'open') active.add(name);
    if (cue.edge === 'close') active.delete(name);
    console.log(seed, name, cue.edge);
  });
  function start(action, base) {
    actor.stop();
    active.clear();
    const opts = { transitionDuration: 0 };
    if (base) actor.play(base, { ...opts, layer: 'base' });
    const moves = ['shamble', 'skulk', 'sprint_frenzy', 'crawl', 'charge', 'pounce', 'knockback'];
    const travel = moves.includes(action)
      ? { mode: 'extract', consume: ({ translation }) => {
          actor.root.position.add(new THREE.Vector3(...translation).applyQuaternion(actor.root.quaternion));
        } }
      : undefined;
    actor.play(action, { ...opts, layer: base ? 'upper' : 'full', travel });
  }
  if (id === 'drifter') start(gait(seed));
  return { actor, start, active };
}

const crowd = await Promise.all([2, 4, 3, 8].map((seed, i) => spawnInfected('drifter', seed, 2 * i)));
const claw = await spawnInfected('clutcher', 11, -2);
claw.start('swipe_right', 'cut_pivot');
const caller = await spawnInfected('breacher', 12, -4);
caller.start('expel');
for (let i = 0; i < 36; i++) {
  for (const { actor } of [...crowd, claw, caller]) actor.update(1 / 30);
}
```

초당 30프레임 기준으로 9프레임에 `rake`가 한 번 열리고 11프레임에 닫힙니다. 15프레임에 `spit`이 한 번 발생합니다. 호스트는 구간이 열린 동안 대상마다 한 번씩 접촉을 판정하고 `spit`에서만 투사체를 생성합니다. 표의 프레임은 각 클립의 시작을 기준으로 하며 끝 프레임은 제외합니다. 전신 클립은 단독으로 시작합니다. 큐 전달이 끝난 뒤에 전환을 처리합니다. 클립이 끝나거나 `recover`가 열리면 이동으로 돌아갑니다. 기절이나 충돌로 강제 중단하면 남은 이동과 이후 큐를 버리고 진행 중인 접촉을 지웁니다. 실제로 바리케이드를 친 경우에만 `barricade_hit`을 재생합니다. 발소리, 휘두르는 소리, 울음소리를 들으려면 워크스페이스에 `std/sound`의 동작 소리를 포함합니다.

| 모델과 호스트 입력 | 예상 반응 | 군중 재생 |
| --- | --- | --- |
| 평지를 따라 접근하는 drifter | `shamble`, `skulk`, `sprint_frenzy`를 각각 45, 32, 17프레임 주기로 반복합니다. 주기마다 두 번 발을 딛습니다. 발이 닿을 때 전환합니다. | BAT |
| 낮은 통로에 진입하는 drifter | `crawl`은 36프레임 동안 0.5m 이동합니다. 전반에는 `left_support`에서 왼손과 오른발로, 후반에는 `right_support`에서 반대쪽 손발로 지탱합니다. | 평지에서 BAT |
| 대상이 사정거리에 들어온 clutcher | 예제처럼 `swipe_right`와 `cut_pivot`, `swipe_left`와 `return_pivot`, `bite`와 `lunge`를 짝지어 재생합니다. `rake` 9–11, `hook` 8–10, `snap` 10–14에서 판정합니다. | 개별 조합 |
| 장애물 앞의 clutcher | `cleave_plant` 위에 `barricade_bash`를 재생합니다. `bash`가 15에 열리고 17에 닫힙니다. 다시 치려면 재생을 반복합니다. | 개별 |
| 피격된 clutcher | 기본 레이어의 `walk` 위에 상체 레이어로 `hit_head`, `hit_arm`, `hit_torso` 중 하나를 재생하면 `flinch`가 발생합니다. 강한 타격에는 `stagger`를 씁니다. `knockdown` 후 `ground`가 발생하면 허용 구간에 `getup`을 시작하고 `plant` 뒤에 이동을 재개합니다. | 피격은 개별. 걷기, 비틀거림, 넘어짐, 일어나기는 각각 BAT |
| 도약을 준비하는 breacher | `pounce_ready`를 13프레임에서 유지하거나 `abort` 중에 취소합니다. 유지 자세에서 `pounce`를 시작합니다. 2m를 추출하고 15–19에 `pounce_hit`을 판정하며 18에 `ground`로 착지합니다. 12에서 중단하면 1.2m 이동하고 타격은 없습니다. | 준비는 BAT, 도약은 개별 |
| 돌진하거나 밀려나는 breacher | `charge`는 1.5m를 요청하며 11–18에 `ram`이 열립니다. 벽에 막히면 이동을 거부하고 중단한 뒤 `stagger`를 시작합니다. 밀리면 `knockback`으로 0.75m 후퇴하며 9에 `ground`가 발생합니다. | 개별 |
| 멀리 있는 breacher | `expel`은 한 번 발사합니다. `scream`은 16–26에 `alarm`을 열어 한 번 범위를 판정합니다. | 개별 |
| 치명타 | clutcher에는 `death_front`나 `death_back`을 씁니다. breacher에는 16에 `ground`가 발생하는 `death_side`를 씁니다. 제거할 때까지 마지막 자세를 유지합니다. | BAT |
| 작은 체형의 lurker | `walk`, `skulk`, `sprint_frenzy`, `hit_head`, `death_back`에 같은 규칙을 적용합니다. | 레이어 피격 외에는 BAT |

BAT는 본 애니메이션 텍스처만으로 자세를 재생할 수 있다는 뜻입니다. 위상, 이동, 이벤트는 여전히 호스트가 추적합니다. 지면이 고르지 않거나 조준이나 장비 처리가 필요할 때는 개별 개체로 전환합니다. 기어가기는 제공된 신체 비율을 유지합니다. Bevy에서 고정 스텝으로 재생할 때는 `spawn_gltf_instance`를 사용합니다. `hold_on_last_frame`으로 지정한 전신 동작은 다른 동작으로 교체하거나 취소하거나 개체를 제거할 때까지 마지막 자세를 유지합니다. 이동 동작에는 `extract_travel`을 켜고 고정 스텝마다 `EntityPose.travel`을 한 번 사용합니다.

## 런타임 예산과 LOD 계층

내보낸 GLB 에셋은 드로우 콜, 삼각형 수, 파일 크기, 3단계 LOD(`*_LOD0`, `*_LOD1`, `*_LOD2` 및 `ashfoxTier`/`ashfoxLod`)에 대한 엄격한 런타임 예산을 목표로 합니다.

모든 모델·구조물 GLB는 런타임 성능 예산(드로우 콜, 삼각형 수, 바이트, LOD 비율)으로 측정되며, 예산을 초과하는 모든 GLB는 초과한 지표와 권장 수정 방법을 알려 주는 `quality.gate` 오류로 빌드에 실패합니다.

| 에셋 등급   | 드로우 콜              | 삼각형 수 (LOD0) | GLB 크기    | LOD1 삼각형 비율 | LOD2 드로우 콜 |
| ----------- | ---------------------- | ---------------- | ----------- | ---------------- | -------------- |
| `creature`  | `<= 4` (스키닝 `<= 3`) | `<= 1,500`       | `<= 320 KB` | `<= 55%`         | `1`            |
| `prop`      | `<= 4` (스키닝 `<= 2`) | `<= 2,000`       | `<= 192 KB` | `<= 65%`         | `1`            |
| `structure` | `<= 18`                | `<= 55,000`      | `<= 6 MB`   | `<= 25%`         | `1`            |

모든 항목에는 `id`와 정확한 바이트 길이·SHA-256을 기록한 `files`도 있습니다. 사운드 길이는 48,000Hz에서 전달된 `frames` 수를 기준으로 계산합니다. 리더는 `round(durationSeconds * sampleRate) == frames`(양수의 반 프레임 경계는 올림)를 요구하며, 파싱한 소수 값 대신 `frames / sampleRate`를 노출합니다. OGG는 디코딩 중 작은 인코더 패딩이 더해지거나 빠질 수 있으며 인코딩 어댑터가 이를 검사합니다.

웹 게임은 자체 GLB 로더에 전달할 파일을 다음처럼 찾습니다.

{{source-code:3}}

모델·애니메이션·아이템·사운드를 보여주는 완전한 로더는 [웹 게임 예제](web-game.md)를 따라가세요.

## 검증과 경계

{{source-code:4}}

반환된 팩 폴더를 사용하거나 ZIP을 게임 에셋 폴더에 풉니다. `manifest.json`을 읽고 ID를 찾으며 위 메타데이터로 임포터를 설정하세요. 복사 전에 정식 빌드를 검증하고 게임 빌드 전체에서 선택 번들을 고정합니다. [자동화](automation.md)를 참고하세요.

팩은 렌더·오디오 에셋과 임포트 메타데이터를 담습니다. 복셀 청크 저장, 지형 메시, 충돌체, 게임 동작 정의, 엔진 프리팹·장면, 엔진별 런타임 로더는 생성하지 않습니다. 대상 엔진은 GLB·PNG·오디오 임포트를 지원해야 합니다. 포맷 테스트가 특정 엔진의 렌더링을 인증하지는 않습니다.
