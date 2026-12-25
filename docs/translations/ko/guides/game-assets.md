# 엔진 중립적인 게임 에셋

Minecraft 팩은 여러 전달 대상 중 하나입니다. 일반 복셀·로우폴리 게임은 `packs[].format: game_assets`로 GLB 모델, PNG 스프라이트, WAV·OGG 변형, 엔진 중립적인 런타임 매니페스트 `manifest.json`을 생성합니다. 게임은 빌드 경로를 추측하지 않고 설정된 ID로 에셋을 찾습니다.

같은 `.ashfox` 원본과 이름 있는 `exports`를 한 번의 원자적 빌드에서 여러 게임 팩·Minecraft 팩에 전달할 수 있습니다. 새 소스 언어를 도입하거나 컴파일러를 특정 엔진에 결합하지 않습니다.

## 색상·재질과 호스트 기능 요구 사항

일반 게임 팩 에셋(모델, 구조물, 스프라이트, 타일, 사운드)은 `manifest.json`으로 색인되는 표준 glTF 2.0/GLB, PNG, WAV/OGG 파일입니다. 호환되는 glTF 2.0, PNG, WAV/OGG 리더는 Ashfox SDK 없이도 이를 열 수 있습니다. 스트리밍 월드(`current.json`과 그것이 가리키는 세대 파일)는 유지되는 SDK 런타임 하니스로 로드합니다.

알베도는 sRGB로 작성하며 픽셀 아트 알베도 텍스처의 nearest 필터링을 유지합니다. 입방체 형상, PBR metallic-roughness/occlusion/emissive 채널, 알파 컷아웃/블렌드 모드, 스킨, 애니메이션 클립은 표준 glTF 2.0 형식으로 보존됩니다. 톤 매핑, 단일 sRGB 디스플레이 출력, 선택적 후처리는 호스트 엔진이 담당합니다.

- **Three.js**: `NeutralToneMapping`과 `SRGBColorSpace` 출력의 포워드 WebGL2 렌더링.
- **Bevy 0.20.1**: `AssetPlugin`보다 먼저 `register_ashfox_glb_source`를 등록하는 네이티브 클라이언트(`--features client`). `AshfoxLookPlugin`이 공유 AgX 디스플레이 변환, 가산 HDR 블룸, 40m 청정 대기 원근 안개, 물리 하늘/구름, `Exposure`, 젖음/물웅덩이/물/유리 재질을 연결합니다.
- **다른 엔진**: 아래 필수 확장을 지원하는 임포터로 표준 glTF 2.0/GLB, PNG, WAV/OGG 파일을 직접 불러오세요.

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

스프라이트 메타데이터는 픽셀 크기, `pixelsPerUnit`, `filter`를 가집니다. 단위당 16픽셀이면 16픽셀 스프라이트의 너비는 게임 단위 하나입니다. `nearest`는 선명한 픽셀 가장자리, `linear`는 보간을 요청합니다. 임포터 힌트이며 GLB 샘플러를 수정하거나 엔진 프로젝트를 암묵적으로 설정하지 않습니다.

## 런타임 매니페스트

반환된 팩 대상에는 다음이 들어갑니다.

{{source-code:2}}

`manifest.json`은 `format: ashfox-game-assets`, `version: 1`, ID순 `assets`를 가집니다. 파일 경로는 매니페스트 폴더 기준입니다. 팩에 GLB 에셋이 두 개 이상 포함되면 동일한 내장 PNG 텍스처는 SHA-256 콘텐츠 해시 기준으로 `textures/<hash12>.png`에 한 번만 저장되고(`manifest.json`의 `sharedTextures`에 기록), 각 GLB는 상대 URI로 공유 PNG를 참조하며 불필요한 이미지 바이너리를 제거합니다. 단일 GLB 팩은 단독 배포 편의를 위해 텍스처를 GLB 내부에 유지합니다. 게임 폴더에는 절대 경로·컴파일 영수증·Minecraft 등록 파일이 없습니다. 영수증은 정식 빌드 번들에 남습니다.

| 종류        | 런타임 필드                                                                                                                                                                                                                                                                                                                                    |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`     | `model` 경로, glTF 좌표 규칙, `unitsPerMeter`, 필수 확장, 클립 이름·길이, 모델 `colliders`(충돌 부품, 기본 자세 경계, 사용 공간), 선택적 `crowd` (`settings { crowd = true; }` 시 `.bat.bin`·`.bat.json` 경로 및 클립 행 메타데이터)                                                                                                       |
| `structure` | `model` 경로, `meta` (`.structure.json`), `unitsPerBlock`, 필수 확장, `size`, 구역·조명·상호작용 수                                                                                                                                                                                                                                            |
| `sprite`    | `image` 경로, 너비·높이, 단위당 픽셀, 필터, `ui_9slice` 스프라이트의 `nineSlice` 여백(`left`, `right`, `top`, `bottom`, 텍셀 단위)                                                                                                                                                                                                             |
| `sound`     | 코덱, 파일 경로·`frames`·`durationSeconds`·`sampleRate`·채널 수·`playback` 및 갭리스 OGG 루프 구간(`loopStartSample`, `loopEndSample`), `stream`(루프와 6초 이상 변형은 스트리밍, 짧은 원샷은 메모리에 미리 로드)을 가진 변형. Vorbis 인코더를 사용할 수 있는 `wav` 팩에서는 스트리밍 변형을 `.ogg`로 변환하고 변형 단위 `codec: "ogg"`를 표기 |

좌석이나 적재함은 바닥을 지탱하는 컴포넌트 본 안에 로케이터를 둡니다.
예를 들어 바퀴 달린 차량의 `body` 본에는
`locator bay { role = "cargo"; frame = "cargo"; capacity = (10u, 8u, 12u); load = (8u, 6u, 8u); entry = (0u, 12u, 0u); exit = (0u, 12u, 0u); }`를 씁니다.
같은 관절의 리그 소켓이나 앵커 하나를 지정하거나 본 기준 `at`과 선택적 `rotate`로 바닥 중심을 지정합니다. 컴파일러는 빈 공간과 하중 밑면 전체의 지지를 확인합니다. 빈 공간을 향하는 충돌 부품의 면이 내벽이며 공간 자체에는 물질이 없습니다.

`role = "seat"`에서는 진입점과 이탈점이 승하차 후보입니다. 두 역할 모두 소켓 한 축을 따라 바깥쪽으로 향하는 오프셋을 씁니다. 선택적 `lift`만큼 올린 뒤 오프셋 방향으로 개구부를 통과하며 진입은 역순입니다. 각 방향에서 하중 전체가 모델을 통과할 수 있어야 합니다. 뚜껑이나 문은 `clip = "slide_open"; time = 1s;`처럼 확인할 자세를 지정합니다. 클립을 생략하면 기본 자세로 검사합니다. 탑승하거나 짐을 내리기 전 현재 자세와 주변 환경에서 다시 확인하세요.

Three.js에서는 `actor.colliders?.spaces`, Bevy에서는 `GameAssetEntry::Model`의 `colliders`를 읽습니다. 로컬 `box`(최솟값과 최댓값)나 `convex`(꼭짓점의 볼록 껍질)에 현재 `bone` 변환을 적용합니다. `aabb`는 기본 자세의 광역 제외 검사에만 씁니다. 소켓 좌표는 미터 단위입니다. `mirror`가 설정되면 X축을 반전한 뒤 XYZ 각도(도)로 회전하고 `origin`만큼 이동한 다음 본 변환을 적용합니다.

### 속이 빈 모델 만들기와 적재

바닥 가장자리에 판재를 세우고 테두리에도 두께를 줍니다. 각 상자의 안쪽 면에도 텍스처가 입혀집니다. 바닥부터 입구까지 가운데를 비워 두세요. 뚜껑이 있으면 짐을 들어 올릴 수 있는 자세를 지정합니다. 표준 `spruce_chest`는 `lid_open`의 0.5초 지점에서 짐을 꺼낼 수 있습니다. 걸쇠가 경첩 쪽 통로를 가로막아 적재점을 앞쪽에 두었습니다.

아래 코드를 `travel_flask.ashfox`로 저장하세요. 표준 용기의 받침, 바닥, 벽, 목과 적재 프레임을 재사용합니다. 몸통 내부는 2u × 2u지만 목을 통과할 수 있는 짐의 단면은 1u × 1u입니다.

```ashfox
ashfox 1
model travel_flask {
  import "std/model/rig/rigid" as rigid;
  import "std/model/prop/vessel" as vessel;
  import "std/asset/furniture/decor_finishes" as finishes;
  settings { density = 16; forward = north; profile = prop; }
  skeleton = rigid.RigidRoot;
  use flask : vessel.Vessel {
    height = 5u;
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

고정된 용기도 바닥 중심에 맞춰 배치합니다. 내용물을 꺼내려면 진입 경로를 거꾸로 따라갑니다. 장면에 맞는 에셋을 고르세요.

| 내용물이나 뚜껑이 있는 에셋 | 적재 가능한 빈 용기 | 따로 넣을 물건 |
| --- | --- | --- |
| `linen_basket` | `empty_basket` | `linen_stack` |
| `fruit_bowl` | `empty_bowl` | `fruit` |
| `hammer_tray` | `empty_tray` | `smiths_hammer` |
| `barrel` | `open_barrel` | `linen_stack` |
| `spruce_crate` | `open_crate` | `linen_stack` |

표에서 적재 프레임을 제공하는 에셋은 빈 용기뿐입니다. `quench_trough`, `washstand`, `yard_farm.Trough`의 수면은 충돌 부피가 없는 평면이므로 물속에서도 적재 프레임을 사용할 수 있습니다.

### 스프라이트 아틀라스

팩에 스프라이트가 두 개 이상이고 `packAtlases`가 `false`가 아니면 `sprites/atlas.png`와 `sprites/atlas.json`도 생성하고 `manifest.json`의 `spriteAtlas`에 기록합니다. 읽을 수 없는 스프라이트 PNG나 맞지 않는 9-슬라이스 여백은 빌드를 실패시킵니다. 스프라이트가 2048 x 2048 아틀라스 하나에 들어가지 않으면 아틀라스를 만들지 않으며, 각 스프라이트 레코드는 여전히 자체 이미지와 `nineSlice`를 가집니다. `atlas.json`은 `format: ashfox-sprite-atlas`, `version: 1`, `uvOrigin: top-left`, `image`, `width`, `height`, `padding`, ID별 `sprites`를 가집니다. 각 스프라이트에는 픽셀 `frame`(`x`, `y`, `w`, `h`), `uv` 사각형 `[u0, v0, u1, v1]`, 선언한 경우 `nineSlice`가 있습니다. `frame`과 `uv`는 모두 왼쪽 위 텍셀 기준이며 V는 아래로 커집니다. 텍스처 원점이 왼쪽 아래인 엔진(`flipY`를 쓰는 Three.js 등)은 `1 - v`를 사용하며 생성된 SDK가 이 변환을 처리합니다. 각 프레임은 가장자리에서 복사한 `padding` 텍셀로 둘러싸이고 완전히 투명한 텍셀은 가장 가까운 보이는 색을 가지므로 선형 필터링에서도 스프라이트 가장자리가 어두워지지 않습니다.

구조물 `.structure.json`의 `colliders`가 그 구조물의 충돌체입니다. 블록 단위 로컬 축 정렬 상자(x·z는 바닥 면적 중심, y는 패드에서 위로)이며 블록 모양별로 만들어집니다. 계단은 한 칸 높이가 `0.5` 블록 이하인 디딤판, 반 블록은 반 높이, 울타리와 담은 `1.5` 블록 높이이고, 문·사다리·카펫·횃불·랜턴·화분·덩굴은 충돌체가 없습니다. 런타임은 배치 변환(패드로 이동한 뒤 배치 방향만큼 Y축 회전)을 적용해 배치하고, 입구 칸과 층 높이는 `navigation`에서 읽습니다. 바닥 면적 상자 하나로 대체하지 마세요. 문과 실내가 막힙니다.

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
