# 모델 문법 레퍼런스

Ashfox 원본은 에셋의 형상·표면·리그·동작을 정의하고 [CLI](../guides/cli.md)로 직접 컴파일합니다. 정확한 `ashfox 1` 헤더 뒤에 소스 단위 하나를 쓰세요.

예제는 구분해서 표시합니다. **조각**은 큰 원본 안에 넣는 부분이고 **완전한 원본**은 헤더·단위·선언·조립을 포함해 작은 에셋 파일 하나로 쓸 수 있습니다.

상세 스펙은 [값과 표현식](values.md), [컴포넌트와 소켓](components.md), [모델 텍스처](textures.md)에 있습니다. 다른 에셋 종류는 [스프라이트](sprites.md), [사운드](sounds.md), [구조물](structures.md) 선언과 `ashfox 1` 헤더를 공유합니다.

## 배치 특성

모델이나 구조물의 진입점 안에 이름 없는 `traits` 블록을 하나 선언할 수 있습니다.

{{source-code:0}}

블록 전체를 생략해도 각 필드를 생략할 때와 같은 기본값을 사용합니다.

- `mount`의 기본값은 `ground`이며 `wall`, `ceiling`, `surface`, `span`도 허용합니다.
- `collision`의 기본값은 `solid`이며 `walkable`, `flat`, `overhang`, `none`도 허용합니다.
- `join`의 기본값은 `none`이며 `run`, `corner`도 허용합니다.
- `clearance`는 0미터 이상이어야 하며 기본값은 0미터입니다.
- `access`, `tags`, `activities`는 기본적으로 빈 목록입니다. `access`에 접근이 가능해야 하는 방향(`north`, `south`, `east`, `west`)을 나열합니다. `tags`와 `activities`에는 소문자 태그를 쓰며 점으로 구간을 구분할 수 있습니다. 컴파일러는 목록을 정렬하고 중복을 제거합니다.

디렉터리 컴파일러는 이 특성을 `assetProfile`에 담습니다. 경계와 에셋이 차지하는 미터 단위 셀을 측정하고, 두 축 모두 너비가 0.2m 이상인 평평한 지지면을 찾습니다. 바닥 점유 영역은 XZ 평면에서 한쪽 끝만 포함하는 셀 범위의 합집합입니다. 소켓은 [훅 앵커](hooks.md)에서 가져옵니다. 이러한 측정값은 원본에서 직접 지정할 수 없습니다.

`pickAsset(query, pool, seed, siteId)`는 `all`의 태그를 모두 포함하고 `none`의 태그는 하나도 포함하지 않는 프로필을 선택합니다. `any`가 비어 있지 않으면 그중 하나 이상도 포함해야 합니다. 후보마다 프로필과 유한한 양의 가중치를 지정합니다. 후보 풀 전체에서 프로필 ID는 고유해야 합니다. 검색 조건에 맞지 않는 프로필이라도 ID가 중복되면 `RangeError`가 발생합니다. 시드와 배치 지점이 같으면 새 후보가 선택될 때만 결과가 달라집니다. 일치하는 후보가 없으면 가장 가까운 태그와 함께 경고를 반환합니다. 필수 슬롯에서는 다섯 번째 인수로 `true`를 전달하면 경고 대신 오류를 받습니다.

## 1. 소스 단위

재사용 `module`과 진입점 `model` 단위를 설명합니다. 다른 종류는 [스프라이트](../guides/sprites.md)·[사운드](../guides/sounds.md)를 보세요. 단위 안의 선언은 export하여 다른 단위가 참조할 수 있습니다.

**조각 — 두 소스 단위 형태:**

{{source-code:1}}

{{source-code:2}}

블록은 중괄호, 속성 대입은 `;`로 끝냅니다. component `use`도 닫는 중괄호 뒤 `;`가 필요합니다. 파일당 단위 하나를 유지하고 모든 파일은 `ashfox 1`로 시작합니다.

### Import와 이름

import는 따옴표 상대 경로(`"./animation.ashfox"`) 또는 내장 표준 라이브러리 경로(`"std/model/rig/biped"`)를 씁니다. 별칭을 지정하면 `alias.name`으로 참조합니다. `import "std/core/material/metal" { worn_steel, brass };`로 가져온 이름은 바로 쓸 수 있습니다.

**조각 — 재사용 애니메이션 모듈 가져오기:**

{{source-code:3}}

경로·별칭·선언 이름·필수 바인딩을 명시합니다. 비슷한 이름으로 rig·surface·chart·joint를 고르지 않습니다. 다른 단위나 진입점 조립에서 쓸 선언에는 `export`를 붙이세요.

## 2. 값과 선언

대입은 `name = expression;`입니다. 일반 리터럴 단위는 다음과 같습니다.

| 리터럴          | 의미                     |
| --------------- | ------------------------ |
| `4u`            | 위치·크기 모델 단위      |
| `0.5m`          | 미터 단위 배치 여유 공간 |
| `16px`, `16tx`  | 텍스처 픽셀              |
| `12deg`         | 도 단위 회전             |
| `1.5s`          | 초 단위 동작 시간        |
| `0.5`, `50%`    | 크기 또는 강도 비율      |
| `16`            | density·fps 같은 정수    |
| `true`, `false` | 불리언                   |
| `#d16b3a`       | 색                       |

벡터는 `(0u, 4u, 0u)`, `(0deg, 10deg, 0deg)`, `(1, 1, 1)` 같은 괄호를 사용합니다. 이름 있는 값·산술·비교·벡터 `.x`, `.y`, `.z`를 쓸 수 있습니다. 주변 선언의 기대 단위를 유지하세요. `4u`와 `4px`는 다릅니다.

지원 선언은 다음과 같습니다.

- `design`: 정확한 공유 치수와 이름 있는 검사. 완전한 검증 패턴은 [정밀 모델링](../guides/precision-modeling.md).
- `resource Name : rig_contract`, `skeleton`: 동작 관절과 구체 정지 프레임.
- `resource Name : surface_contract`, `surface`: 차트 배치·재질·픽셀.
- `component`: 타입 포트를 갖는 재사용 형상.
- `motion`: 이름 있는 관절 트랙.
- `settings`, `skeleton`, `motions`, `use`, `connect`: `model` 본문에서 직접 지정하는 스켈레톤·동작·component 인스턴스와 선택적 socket 연결.

지면에 닿아야 하는 쓰러짐 유지 동작은 `purpose = collapse;`로 선언합니다. 보행 검사에는 `stride` 또는 `symmetric_stride`, 그립 정렬에는 `aim` 또는 `aim_rest`, 그 밖의 클립에는 `rest` 또는 `action`을 사용합니다. 동작 이름을 바꿔도 용도는 바뀌지 않습니다.

리그 앵커에 `role = seat;`를 지정하면 좌석 공간을 검사합니다. `SeatMount` 소켓은 자체 검사 대상을 선언합니다.

모델 본문에서 `waive ground_contact = "Suspended display";`처럼 검사 예외를 선언할 수 있습니다. 등록된 모델 검사마다 한 번만 선언하고 사유를 비워 두지 마세요. 검사 결과와 사유가 보고서에 남습니다. 지정한 검사만 납품 차단 대상에서 빠지며 점수와 기준점은 그대로 적용됩니다.

## 3. 형상과 표면

### 컴포넌트와 형상

component는 재사용 형상 트리를 소유합니다. 보통 rig contract·surface contract를 하나씩 요구하고 형상 본을 관절에 연결하며 큐브·평면마다 차트를 지정합니다.

**조각 — rig에 연결된 component:**

{{source-code:4}}

형상 노드는 다음처럼 중첩합니다.

| 노드              | 필수 속성                                                            | 유용한 선택 속성                                                                                                                                         |
| ----------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bone`            | 없음                                                                 | `at`, `rotate`, `pivot`, `visible`                                                                                                               |
| `cube`            | `at`, `size`, surface chart 하나                                 | `offset`, `rotate`, `pivot`, `visible`, `inflate`, `mirror`, `mirror_x`                                                                              |
| `plane`           | `at`, `size`, `u_axis`, `v_axis`, surface chart 하나             | `rotate`, `pivot`, `visible`, `mirror_x`                                                                                                   |
| `taper`           | `at`, `size`, `top_scale`, surface chart 하나                    | `axis` (`x\|y\|z`, 기본값 `y`), `offset`, `rotate`, `pivot`, `visible`, `mirror_x`                                                                   |
| `wedge`           | `at`, `size`, surface chart 하나                                 | `slope` (`north\|south\|east\|west`, 기본값 `north`), `offset`, `rotate`, `pivot`, `visible`, `mirror_x`                                             |
| `cylinder`        | `at`, `radius`, `height`, surface chart 하나                     | `sides` (`6\|8\|12`, 기본값 `8`), `axis` (`x\|y\|z`, 기본값 `y`), `radius_top` (기본값 `radius`), `offset`, `rotate`, `pivot`, `visible`, `mirror_x` |
| `expression_slot` | `at`, `size`, `u_axis`, `v_axis`, 이름이 지정된 표정별 평면 차트 | `rotate`, `pivot`, `visible`                                                                                                               |
| `locator`         | 없음                                                                 | `at`, `rotate`, `visible`                                                                                                                        |
| cube 안 `face`    | 없음                                                                 | `enabled`, `rotate`                                                                                                                                    |

`head` 역할의 관절이 있는 생물과 캐릭터는 눈이 또렷하게 보이도록 만드세요. 색 대비가 뚜렷한 활성 `expression_slot`을 사용하거나, 텍스처에 스탬프를 먼저 선언한 뒤 보이는 면에 `stamp glance { face_role = eye; at = (2px, 1px); protect = true; }`처럼 배치하세요. `face_role = eye`는 스탬프를 배치할 때 지정합니다. 가려지거나 덧칠된 무늬와 돌출된 큐브는 눈으로 인정되지 않습니다. 별도의 얼굴 패널에 눈 스탬프를 찍어도 됩니다. 눈 무늬는 두개골 윤곽 안에 두고, 보이는 부분이 두개골 투영 면적의 4% 이상을 차지하도록 하세요. 컷아웃 바이저를 씌울 때는 눈 위치에 구멍을 내세요.

큐브의 바깥쪽 면이 같은 평면에서 조금이라도 겹치면 관절이나 회전 각도가 달라도 컴파일과 모델 감사에서 오류가 발생합니다. 겹친 부분을 잘라 내거나 이음매를 따라 부품을 나누세요. 서로 반대 방향을 향하는 내부 면이 맞닿거나 모서리끼리만 닿는 경우는 허용됩니다.

bone에는 bone·cube·plane·taper·wedge·cylinder·expression_slot·locator가 들어갑니다. cube에는 `north`, `south`, `east`, `west`, `up`, `down` face가 들어가며 면 회전은 `0`, `90`, `180`, `270`입니다. `cube`, `plane`, `taper`, `wedge`, `cylinder`에 `mirror_x = <id>;`를 주면 `x = 0` 대칭 형제 노드를 합성하고 `rotate.y`와 `rotate.z`의 부호를 반전합니다. `taper`, `wedge`, `cylinder`는 glTF/GLB(`LOD0`/`LOD1`/`LOD2`)로 내보낼 수 있으며 Minecraft 블록/액터 대상(`java_block`/`bedrock`/`geckolib5`)에서는 명시적으로 실패합니다.

`expression_slot`의 기본 표정은 `neutral`입니다. `neutral`이 없으면 첫 번째 표정을 사용합니다. `expression_slot`은 단일 아틀라스를 공유하는 `0.02u` 오프셋 평면(추가 드로우 콜 0)을 생성하며 `motion` 안의 `expression <slot> { at 0.00s = neutral; at 1.45s..1.49s = shut via (lowered, half, slit) close 0.084s reopen 0.156s stagger 0.009s; }` 트랙이 glTF `STEP` `scale` 키프레임으로 베이크됩니다.

cube·plane 크기는 양수여야 합니다. plane의 size는 unit 두 성분이고 `u_axis`·`v_axis`는 서로 다른 부호 있는 단위 축입니다. 바인딩된 본은 이미 rig에서 배치를 받으므로 충돌하는 `at`·`rotate`·`pivot`을 추가하지 마세요.

### 표면 계약과 표면

`style`은 차트 필드와 패턴을 공유합니다. 계약 이름을 생략한 표면은 차트에서 계약을 추론합니다. 공유 surface contract는 아틀라스와 형상이 쓸 이름 있는 chart를, 구체 surface는 재질·텍스처 레시피를 제공합니다. 아틀라스 크기와 차트의 `size`를 생략하면 컴파일러가 연결된 형상의 치수에서 크기를 추론하고 차트를 자동 배치합니다. 큐브 box chart는 UV 전개도와 정확히 맞아야 합니다.

**조각 — 차트 계약과 구체 표면:**

{{source-code:5}}

chart는 `box`·`flat`, coverage는 기본값인 `opaque`·`binary`·`optional`, material은 `opaque`·`cutout`·`double`입니다. 레시피에는 atlas·background·palette·chart와 정확히 하나의 `grain clustered { seed = ...; }`가 있습니다. `tone voxel`은 조명을 받지 않는 `emissive` 텍스처에만 픽셀 명암을 적용하며, 면 로컬 stamp로 의도한 무늬를 추가하세요. 정밀 가이드는 정확한 픽셀 무늬·앵커 스탬프를 보여줍니다.

## 4. 리그와 스켈레톤

rig contract는 관절 이름·부모 관계·로컬 프레임·허용 채널·선택적 대칭 파트너를 선언합니다. skeleton은 각 관절의 구체 정지 원점·프레임으로 구현합니다.

**조각 — rig와 skeleton:**

{{source-code:6}}

관절은 `position`, `rotation`, `scale` 채널 조합(예: `channels = (position, rotation);`)과 선택적 `limits`, `chain`, `ik_limb`, `anchor` 메타데이터를 선언합니다. 각 관절에는 `limits` 블록을 하나만 선언할 수 있으며, 블록 안의 `pitch`, `yaw`, `roll` 범위는 축마다 한 번만 지정할 수 있습니다. motion은 허용 채널만 사용합니다. parent·mirror는 관절 이름(없으면 생략 또는 `none`, 항등 `handedness = right`와 항등 `frame`도 생략 가능)입니다. 프레임의 `x_axis`, `y_axis`, `z_axis`는 부호 있는 직교 축이고 skeleton bind마다 정지 `parent_origin`과 비항등 프레임을 명시합니다.

관절의 기능은 `role`로 선언합니다. 골반에는 `role = hips;`를, 팔다리의 각 마디에는 `upper_limb`, `lower_limb`, `end_limb` 중 하나를 지정합니다. `limb`에는 `arm`, `leg`, `wing`, `tentacle` 중 하나를 지정하고 `side = left;` 또는 `side = right;`로 방향을 표시합니다. 네발 동물은 `pair = front;` 또는 `pair = back;`으로 앞뒤 다리를 구분합니다. 루트에 `locomotion = biped;`를 지정하면 신체 비율에 따라 동작을 조정하고, `locomotion = quadruped;`를 지정하면 네발 보행을 검사합니다. 손에 든 물체의 관절에는 `role = prop; attachment = held;`를 지정합니다.

소켓 계약에 `role = grip;` 또는 `role = armor;`를 지정합니다. 방어구 메타데이터에는 호스트 리그가 선언한 슬롯 이름을 씁니다. 독립 아이템은 주 손잡이 위치에 `std/core/hook/combat`의 `WeaponGripAnchor`를 배치합니다. `normal`은 전방의 반대인 로컬 +Z 방향을 가리키며 영벡터일 수 없습니다. 손잡이에 닿아야 하는 입체에는 `grip_contact = true;`를 지정합니다.

바인딩의 **`parent_origin`**은 부모 관절 프레임 기준이고 루트는 모델 프레임입니다. 회전 없는 몸통 y가 `13u`, 어깨 모델 y가 `19.5u`, x가 `6.5u`라면 `(6.5u, 6.5u, 0u)`를 사용합니다. 부모 프레임은 자식 배치 전에 이 오프셋을 회전·반사합니다. skeleton에서는 `origin`을 `parent_origin`의 별칭으로 쓸 수 없습니다. 형상과 소켓 프레임의 `at`은 각각의 로컬 좌표계를 기준으로 합니다.

## 5. 동작

motion은 움직일 rig contract를 이름으로 지정합니다. 트랙은 관절 하나의 `position`, `rotation` 또는 `scale`을 대상으로 합니다.

**조각 — 정지 공간 기준 상대 회전:**

{{source-code:7}}

속성 규칙입니다.

- `duration`: 양의 초.
- `fps`: 정수 1–240.
- `loop`: `once`, `loop`, `hold_on_last_frame`.
- `rest_relative`: 기본값이 `true`입니다.

키 시간은 길이 안에서 엄격히 증가합니다. 각 키 끝에는 보간 커브(`linear`, `step`, `smooth`, `ease_in`, `ease_out`, `ease_in_out`, `cubic`, `snap`, `anticipate`, `overshoot`, `bounce`, `elastic`, `catmullrom`)와 선택적 인자를 붙여 다음 키까지 구간을 제어합니다.

위치는 `vec3<unit>`, 회전은 `vec3<degree>`(쿼터니언 네이티브 SLERP로 베이크), 크기는 `(1, 1, 1)` 같은 양의 `vec3<ratio>`이며 관절이 해당 채널을 허용해야 합니다. 동작에는 `wave`, `pose`, `at ... pose`, `layer`, `expression`(표정 슬롯 타임라인), `ik`(`foot_lock`), `secondary`(`chain`/`joint`), 전투 연산(`squash`, `smear`, `hitstop`, `recoil`), 그리고 `cue`(`sound`, `vfx`, `event`) 블록도 사용할 수 있습니다.

## 6. 조립

`model` 단위는 본문에서 직접 구체 skeleton 하나, 서로 다른 motion 0개 이상(`motions = [...]`), component 인스턴스 1개 이상을 선택하고 고정 density·forward를 설정합니다.

**조각 — skeleton·motion·component 선택:**

{{source-code:8}}

현재 density는 `16`, forward는 `north`, `south`, `east`, `west`입니다. 선택적 `profile`(`creature`, `prop`, `block`)은 `ashfox check`의 품질 감사 가중치를 지정하며 `creature`에는 `capsule`+루트 AABB, `prop`/`block`에는 밀착 `box` 물리 `colliders`를 자동 계산해 `.hooks.json`, `assets.json`, `--sdk`로 출력합니다. 선택적 `crowd = true;`와 `crowd_fps = 30;`(`1..120`)을 지정하면 스키닝된 모든 애니메이션 클립을 리틀엔디언 RGBA16F 3x4 아핀 본 애니메이션 텍스처(`<name>.bat.bin` + `<name>.bat.json`)로 베이크하여 `createCrowd()` GPU 인스턴스 군중 렌더링에 사용할 수 있습니다(`crowd = true`가 없는 모델에는 출력 오버헤드가 없습니다). 모델 하나의 BAT는 축당 16384 텍셀(가로는 스킨 조인트당 3 텍셀, 세로는 모든 클립의 베이크 프레임당 1행)과 총 64 MiB로 제한되며, 어느 한도든 넘으면 진단과 함께 내보내기가 실패하므로 `crowd_fps`, 클립 길이, 클립 수 또는 애니메이션 조인트를 줄이세요. `use`는 이름 있는 인스턴스를 만들고 모든 required 포트를 연결합니다. 조립의 `skeleton`은 구체 구현, `use`의 rig 포트 바인딩은 대응 rig contract를 지정합니다. `motions = [...]`에 여러 동작을 나열할 수 있으며 모두 skeleton과 같은 rig를 사용하고 한 번씩만 나타나야 합니다.

소켓 부착에는 명시적 계약과 제공·요구 endpoint를 연결합니다. 방향은 `provider.port -> required.port`이며 가까운 형상으로 부착을 추론하지 않습니다.

**조각 — 명시적 소켓 연결:**

{{source-code:9}}

### 작성 컨벤션과 위생 규칙

컴파일 단계에서 독립 진입점과 워크스페이스 전반의 모듈형 `.ashfox` 구조 위생을 강제합니다.

- `asset.unused-import` — 어떤 선언도 참조하지 않는 import 별칭을 제거합니다.
- `asset.unused-declaration` — 진입점의 미사용 선언이나 모듈의 미사용 비공개 선언을 제거합니다.
- `asset.texture.unused-stamp` — 선언한 모든 `stamp`는 최소 한 차트 면에서 사용하거나 삭제해야 합니다.
- `asset.monolithic-entry` — 과도하게 큰 진입점이나 인라인 표면이 포함된 대형 크리처(프리미티브 20개 이상)는 `rig`, `surface`, `body` 모듈로 분리하세요.
- `asset.mixed-module-concerns` — 하나의 import 모듈 파일 안에 리그·동작, 구체 surface, 형상 component를 함께 섞지 마세요.

### 크리처 아트 디렉션 및 퀄리티 하한선

- **유기적 조형**: 크리처 머리·가슴·사지·털 꼬리는 `cube` 계층 + `15deg`–`22.5deg` 미세 각도 + `plane` 볼털/깃털 플룸으로 조각하세요. 주둥이·턱·가슴·부츠에 45° `wedge`를 배치하거나 털/깃털 꼬리에 단일 `cylinder`를 쓰지 마세요.
- **눈 위치와 배치**: `expression_slot`과 눈 스탬프는 두개골 높이의 `38%–64%`에 배치하세요. `68%`를 넘는 이마 위치에는 눈을 두지 마세요. 조류·그리핀·드래곤은 두 눈을 정면에 가깝게 모으지 말고 `placement = lateral_pair`를 사용하거나 두개골 양옆에 눈을 배치하세요.
- **리그 정합성과 PBR**: 사족 날개 크리처에는 `"std/model/rig/winged_quadruped"`를 사용해 다리 절단이나 수평 T-포즈 날개를 피하고, 금속(`>= 0.6`) 알베도 명도 `>= 0.42`, 무광(`metallic < 0.2`) 명도 `<= 0.94`를 유지하세요.

## 완전한 원본

작은 애니메이션 큐브의 완전한 단일 파일입니다. 큰 형상·공유 치수·픽셀 앵커에는 위 절이나 [정밀 모델링](../guides/precision-modeling.md)을 사용하세요.

**완전한 원본 — `sample.ashfox`:**

{{source-code:10}}

## 7. 정적 `for` 언롤링과 `variant` 매트릭스

`model`, `structure`, `vfx`, `sprite`에서 `for <ident> in <start>..<end> { ... }`는 반열린 정수 구간 `[start, end)`을 컴파일 타임에 결정론적으로 언롤링합니다. `${ident}` 식별자 보간(`cube seg_${i}`)과 괄호 단위 산술(`(i * 4)u`, `(32 - (i / 3) * 2)b`)을 지원하며, 루프당 최대 `128`회 반복과 최대 중첩 깊이 `3` 예산을 강제합니다(비상수 경계, 음수 보간, 예산 초과는 컴파일 오류).

`model` 단위 안의 `variant <name> { key = value; ... }` 선언은 `<modelId>_<variant>` 엔트리로 전개되어 변형별 바인딩을 `use` 인자·`surface`·훅에 치환하며, 변경되지 않은 모듈·형상·텍스처·동작은 그대로 공유합니다.

{{source-code:11}}

## 8. 본 히트존, 손상 상태 및 방어구 소켓

모델은 본(bone)에 바인딩된 전투 히트존, 단계별 손상 상태 메타데이터, 모듈형 방어구 소켓을 지원합니다:

- **`hitzone <id>`**: 스켈레톤 `bone`에 `box`·`capsule`·`sphere` 판정 볼륨과 데미지 배수 `multiplier`(`> 0`), 의미 태그 `tag`(예: `headshot`, `body`, `critical`, `weakpoint`)를 바인딩합니다. 컴파일된 히트존 좌표와 경계는 `.hooks.json`, `assets.json`, glTF `hitzone_<id>` 노드 및 런타임 SDK(`getHitZone`)로 출력됩니다.
- **손상 상태(Damage states)**: `variant <name> { ... }` 블록 안에 `state = intact | damaged | destroyed;`(선택적으로 `break_vfx = "...";`, `break_sound = "...";`)를 선언해 런타임 `setDamageState(state)`로 전환 가능한 손상/파괴 엔트리(`<modelId>_damaged`, `<modelId>_destroyed`)를 전개합니다.
- **방어구·장비 키트 (`std/model/armor/*`)**: `std/model/armor/helm`의 `HeadHelmSocket`(`head_helm`), `cuirass`, `shield` 소켓 계약을 사용해 런타임 `equip(socket, assetId)`로 장비를 착탈할 수 있습니다.

{{source-code:12}}
