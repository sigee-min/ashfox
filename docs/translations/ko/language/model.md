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

| 노드           | 필수 속성                                            | 유용한 선택 속성                                                                                                                                     |
| -------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bone`         | 없음                                                 | `at`, `rotate`, `pivot`, `visible`                                                                                                                   |
| `cube`         | `at`, `size`, surface chart 하나                     | `offset`, `rotate`, `pivot`, `visible`, `inflate`, `mirror`, `mirror_x`                                                                              |
| `plane`        | `at`, `size`, `u_axis`, `v_axis`, surface chart 하나 | `rotate`, `pivot`, `visible`, `mirror_x`                                                                                                             |
| `taper`        | `at`, `size`, `top_scale`, surface chart 하나        | `axis` (`x\|y\|z`, 기본값 `y`), `offset`, `rotate`, `pivot`, `visible`, `inflate`, `mirror_x`                                                        |
| `wedge`        | `at`, `size`, surface chart 하나                     | `slope` (`north\|south\|east\|west`, 기본값 `north`), `offset`, `rotate`, `pivot`, `visible`, `inflate`, `mirror_x`                                  |
| `cylinder`     | `at`, `radius`, `height`, surface chart 하나         | `sides` (`6\|8\|12`, 기본값 `8`), `axis` (`x\|y\|z`, 기본값 `y`), `radius_top` (기본값 `radius`), `offset`, `rotate`, `pivot`, `visible`, `mirror_x` |
| `locator`      | 없음                                                 | `at`, `rotate`, `visible`                                                                                                                            |
| cube 안 `face` | 없음                                                 | `enabled`, `rotate`                                                                                                                                  |

`inflate`는 한 축의 양쪽 면을 바깥으로, 음수면 안으로 옮깁니다. 숫자 하나는 세 축에 모두 적용되고
`(x, y, z)`는 축마다 정합니다. 크기, UV, 차트는 정수 단위 그대로이므로
`size = (1u, 9u, 1u); inflate = (-0.25u, 0u, -0.25u);`는 반 단위 굵기의 막대를 그립니다. 어느 축도
뒤집힐 수 없고, 납작해지는 축은 최대 하나입니다.

큐브의 바깥쪽 면이 같은 평면에서 조금이라도 겹치면 관절이나 회전 각도가 달라도 컴파일과 모델 감사에서 오류가 발생합니다. 겹친 부분을 잘라 내거나 이음매를 따라 부품을 나누세요. 서로 반대 방향을 향하는 내부 면이 맞닿거나 모서리끼리만 닿는 경우는 허용됩니다.

bone에는 bone·cube·plane·taper·wedge·cylinder·locator가 들어갑니다. cube에는 `north`, `south`, `east`, `west`, `up`, `down` face가 들어가며 면 회전은 `0`, `90`, `180`, `270`입니다. `cube`, `plane`, `taper`, `wedge`, `cylinder`에 `mirror_x = <id>;`를 주면 `x = 0` 대칭 형제 노드를 합성하고 `rotate.y`와 `rotate.z`의 부호를 반전합니다. `taper`, `wedge`, `cylinder`는 glTF/GLB(`LOD0`/`LOD1`/`LOD2`)로 내보낼 수 있으며 Minecraft 블록/액터 대상(`java_block`/`bedrock`/`geckolib5`)에서는 명시적으로 실패합니다.

### 부품별 충돌

`collision`을 생략하면 형상에서 충돌체를 자동으로 계산합니다. 큐브, 평면, 테이퍼, 쐐기, 원기둥마다 이름 없는 `collision` 블록을 하나까지 쓸 수 있습니다. 장식은 상자 없이 `exclude`로 표시합니다. `proxy`에는 상자를 하나 이상 지정해 해당 부품의 충돌체만 바꿉니다.

```text
cube trim {
  at = (4u, 0u, 0u); size = (2u, 8u, 2u); surface = skin.trim;
  collision { mode = exclude; }
}
cube post {
  at = (0u, 0u, 0u); size = (4u, 8u, 4u); surface = skin.post;
  collision {
    mode = proxy;
    box { from = (1u, 0u, 1u); to = (3u, 8u, 3u); }
  }
}
```

회전 전 부품의 `at`을 원점으로 삼아 끝점을 `u` 단위로 적습니다. 모든 좌표는 유한해야 하며 각 축에서 `to`가 `from`보다 커야 합니다. 컴파일러가 피벗, 크기 배율, 회전, 본과 배치 변환을 한 번씩 적용합니다. 모든 부품을 제외하면 충돌체 목록이 비어 있습니다. 표시 범위, 화면 선택, 소켓, 피격 영역, 조명과 열림 동작은 원래 형상을 따릅니다.

지역 월드는 구조물에 배치한 소품을 블록으로 설치하며, 블록 칸 하나에는 상자가 두 개까지 들어갑니다. `profile = block`이거나 상태가 있는 모델은 지정한 상자를 그대로 지켜야 합니다. 그 밖의 모델은 월드가 충돌체를 감싸는 상자 두 개를 맞춥니다.

### 상자 면에 그리기

큐브 안에 `patch`를 작성합니다. 상자 바깥에서 선택한 로컬 면을 정면으로 볼 때
왼쪽 위가 `(0px, 0px)`입니다. 열은 오른쪽으로, 행은 아래로 늘어납니다.
문자 하나는 연결한 표면 팔레트의 키이며 원본 텍셀 하나를 칠합니다. 점은 바탕색을
그대로 둡니다. 좌표를 정한 뒤 상자를 회전하세요. 컴파일러는 차트를 칠한 뒤
가장자리 픽셀을 아틀라스 여백까지 확장합니다.

빈 행은 허용하지 않으며 모든 행의 폭이 같아야 합니다. 사각형은 면 안에 들어가야
하며 투명한 칸도 다른 패치와 겹칠 수 없습니다. `at`에는 컴포넌트 매개변수도 쓸 수 있어 컴포넌트 하나를 크기가 다른 머리에 맞출 수 있습니다. 모양을 바꾸려면 아틀라스에 변형을 넣을 여유 공간을 두고 크기가 같은 변형 중 하나를 `initial`로 선택합니다.
모션의 `expression`에 패치 이름을 씁니다. 양옆의 패치가 시차를 두고 바뀌게 하려면
두 패치에 같은 이름과 변형 키를 쓰고 두 번째 패치에 `paired = second;`를 넣은 뒤
전환 구간에 `stagger`를 설정합니다.

**전체 소스**에 고정 무늬와 시간에 따라 바뀌는 신호, 돌출된 장식이 있습니다.
`mark.ashfox`로 저장하고 `ashfox build mark.ashfox`를 실행하세요. 신호를 계속
켜 두려면 `ambient` 바인딩과 사용하지 않는 모션을 제거합니다.

```ashfox
ashfox 1
model mark {
  import "std/core/palette/ramps" as ramps;
  resource R : rig_contract {
    joint root { parent = none; role = root; channels = rotation; }
  }
  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); } }
  surface Ink {
    material = opaque;
    texture sheet {
      density = 1; atlas = (128px, 128px); background = b; background_alpha = 255;
      palette { b = ramp(#355473, ramps.cool); a = #ffc43b; w = ramp(#fdfbf0, ramps.warm); }
      chart shell { layout = box; fill = b; pattern ao { strength = 0.36; radius = 0.7u; } pattern gradient { to = w; axis = y; soft = 0.2; } }
      chart stud { layout = box; fill = w; pattern border { paint = b; width = 1px; edges = bottom; } }
    }
  }
  component Badge {
    requires rig rig : R;
    requires surface ink : Ink;
    bind bone root to rig.root;
    geometry {
      bone root {
        cube box {
          at = (-4u, 0u, -4u); size = (8u, 8u, 8u); surface = ink.shell;
          patch mark { face = north; at = (1px, 2px); rows = ["a..", "aaw"]; }
          patch signal {
            face = north; at = (1px, 5px); initial = lit;
            variant lit { rows = ["www"]; }
            variant dark { rows = ["a.."]; }
          }
        }
        cube stud { at = (-3u, 4u, -5u); size = (2u, 2u, 1u); surface = ink.stud; }
      }
    }
  }
  motion pulse : R {
    purpose = action; loop = loop; duration = 2s; fps = 20;
    expression signal { at 0s = lit; at 1s..1.2s = dark; }
  }
  settings { density = 16; forward = north; profile = block; }
  skeleton = S;
  motions = [ambient = pulse];
  use badge : Badge { rig = R; ink = Ink; }
}
```

cube·plane 크기는 양수여야 합니다. plane의 size는 unit 두 성분이고 `u_axis`·`v_axis`는 서로 다른 부호 있는 단위 축입니다. 바인딩된 본은 이미 rig에서 배치를 받으므로 충돌하는 `at`·`rotate`·`pivot`을 추가하지 마세요.

### 표면 계약과 표면

`style`은 차트 필드와 패턴을 공유합니다. 계약 이름을 생략한 표면은 차트에서 계약을 추론합니다. 공유 surface contract는 아틀라스와 형상이 쓸 이름 있는 chart를, 구체 surface는 재질·텍스처 레시피를 제공합니다. 아틀라스 크기와 차트의 `size`를 생략하면 컴파일러가 연결된 형상의 치수에서 크기를 추론하고 차트를 자동 배치합니다. 큐브 box chart는 UV 전개도와 정확히 맞아야 합니다.

**조각 — 차트 계약과 구체 표면:**

{{source-code:5}}

chart는 `box`·`flat`, coverage는 기본값인 `opaque`·`binary`·`optional`, material은 `opaque`·`cutout`·`double`입니다. 레시피에는 atlas·background·palette·chart가 있고 `grain`은 선택입니다([grain 리소스](textures.md#grain-resources) 또는 `none`, 예: `grain grains.clustered { seed = ...; }`). `tone voxel`은 조명을 받지 않는 `emissive` 텍스처에만 픽셀 명암을 적용하며, 면 로컬 stamp로 의도한 무늬를 추가하세요. 정밀 가이드는 정확한 픽셀 무늬·앵커 스탬프를 보여줍니다.

### 하나의 표면에 여러 배색 적용하기

직물 예제의 세 견본은 리그, 컴포넌트, 차트 하나를 공유합니다. 저장소 루트에서
`ashfox build docs/examples/textile/.ashfoxworkspace`를 실행하면 예제를 빌드할 수 있습니다.

1. 표면 팔레트에 `fabric = ramp(yarn, ramps.cool); edge = ramp(hem, ramps.warm);`를 씁니다.
   한정자 없이 쓴 `yarn`과 `hem`은 사용 시 지정할 색상 이름입니다. 단색이나 세 가지 색으로
   구성한 튜플의 각 항목에도 이름을 쓸 수 있습니다. 리터럴, 한정자가 있는 디자인 필드,
   램프 프로필은 표면에 고정됩니다.
2. 배색마다 `export design Moss { yarn: color = #397463; hem: color = #e7e69a; }`처럼
   디자인을 하나씩 선언합니다.
3. 컴포넌트의 `use` 블록에서 필수 표면 포트에 `paint = bind(cloth.weave, dyes.Moss);`를
   지정합니다. 표면과 디자인 모듈을 각각 `cloth`와 `dyes`로 가져오거나 같은 파일의 선언을
   직접 쓰세요. 다른 인스턴스나 모델에서도 디자인만 바꿔 색을 변경할 수 있습니다.

요청한 이름마다 `color` 필드가 있는 디자인 하나를 지정하세요. 필드가 없거나 타입이 다르거나
포트를 중복 지정하면 사용 위치에 오류가 표시됩니다. 같은 표면에 같은 색을 지정하면 구운
텍스처를 공유합니다. 색상 역할이 없는 팔레트는 `skin = warm_fur;`처럼 표면을 직접 지정합니다.

## 4. 리그와 스켈레톤

rig contract는 관절 이름·부모 관계·로컬 프레임·허용 채널·선택적 대칭 파트너를 선언합니다. skeleton은 각 관절의 구체 정지 원점·프레임으로 구현합니다.

**조각 — rig와 skeleton:**

{{source-code:6}}

관절은 `position`, `rotation`, `scale` 채널 조합(예: `channels = (position, rotation);`)과 선택적 `limits`, `chain`, `ik_limb`, `anchor` 메타데이터를 선언합니다. 각 관절에는 `limits` 블록을 하나만 선언할 수 있으며, 블록 안의 `pitch`, `yaw`, `roll` 범위는 축마다 한 번만 지정할 수 있습니다. motion은 허용 채널만 사용합니다. parent·mirror는 관절 이름(없으면 생략 또는 `none`, 항등 `handedness = right`와 항등 `frame`도 생략 가능)입니다. 프레임의 `x_axis`, `y_axis`, `z_axis`는 부호 있는 직교 축이고 skeleton bind마다 정지 `parent_origin`과 비항등 프레임을 명시합니다.

월드의 배치마다 움직일 단단한 부품에는 리그 관절에 `leaf = hinge_x;`를 선언합니다. `rotation` 채널과 함께 `hinge_x`, `hinge_y`, `hinge_z`를, `position` 채널과 함께 `slide_x`, `slide_y`, `slide_z`를 고릅니다. 축은 닫힌 상태의 skeleton bind를 기준으로 하는 로컬 축입니다. 부모가 있고 자식 관절이 없는 필수 관절을 쓰고, 움직이는 형상을 그 뼈에 둡니다. 관절 ID가 로컬 부품 ID가 됩니다. 지역 월드에서 배치 리그는 게임이 보낸 자세 값을 사용합니다. 단독으로 내보낸 모델은 작성된 클립을 유지합니다.

관절의 기능은 `role`로 선언합니다. 골반에는 `role = hips;`를, 팔다리의 각 마디에는 `upper_limb`, `lower_limb`, `end_limb` 중 하나를 지정합니다. `limb`에는 `arm`, `leg`, `wing`, `tentacle` 중 하나를 지정하고 `side = left;` 또는 `side = right;`로 방향을 표시합니다. 네발 동물은 `pair = front;` 또는 `pair = back;`으로 앞뒤 다리를 구분합니다. 루트에 `locomotion = biped;`를 지정하면 신체 비율에 따라 동작을 조정하고, `locomotion = quadruped;`를 지정하면 네발 보행을 검사합니다. 손에 든 물체의 관절에는 `role = prop; attachment = held;`를 지정합니다.

장비에는 `role = grip;` 또는 `role = armor;`를 지정합니다. 효과 원점에는 `role = effect;`를, 양손 장비의 움직이는 보조 손 소켓에는 `role = support;`를 씁니다. 장비 소켓에만 부착할 수 있습니다. 방어구 메타데이터에는 호스트 리그가 선언한 슬롯 이름을 씁니다. 독립 아이템은 주 손잡이 위치에 `std/core/hook/combat`의 `WeaponGripAnchor`를 배치합니다. `normal`은 전방의 반대인 로컬 +Z 방향을 가리키며 영벡터일 수 없습니다. 손잡이에 닿아야 하는 입체에는 `grip_contact = true;`를 지정합니다.

몸체는 손바닥 상자마다 `grasp = true;`를 표시합니다. 그 상자의 중심이 손의 쥐는 점이며 형상과 같은 좌표를 씁니다. 손의 `held` 관절이 그 점에 놓이고, 그 관절에 묶인 형상이 함께 옮겨지며, 손의 잡기 소켓은 그 점에서 잽니다. 손바닥을 표시하지 않은 손은 `held` 관절의 골격 바인드를 쓰고, 없으면 반대 손의 바인드를 좌우 반전해 씁니다. 손에 드는 장비는 원점을 손잡이 중심에 두고 만듭니다. 날밑이 있는 칼은 날밑이 주먹 윗면에 닿게 둡니다. 표준 활만 예외입니다. 원점은 화살 축이고 손잡이 중심은 2u 아래입니다.

바인딩의 **`parent_origin`**은 부모 관절 프레임 기준이고 루트는 모델 프레임입니다. 회전 없는 몸통 y가 `13u`, 어깨 모델 y가 `19.5u`, x가 `6.5u`라면 `(6.5u, 6.5u, 0u)`를 사용합니다. 부모 프레임은 자식 배치 전에 이 오프셋을 회전·반사합니다. skeleton에서는 `origin`을 `parent_origin`의 별칭으로 쓸 수 없습니다. 형상과 소켓 프레임의 `at`은 각각의 로컬 좌표계를 기준으로 합니다.

### 유지되는 부품 자세

모델의 `states`에 로컬 이름과 0~15의 고유한 정수 코드를 지정합니다. 상태마다 리그의 모든 `leaf` 관절(1~16개)을 한 번씩 지정하세요. 힌지는 로컬 축을 따라 ±180도, 슬라이드는 ±256u 범위이며 나머지 두 성분은 0입니다. 값은 스켈레톤 바인드 자세 기준입니다. `initial`과 적재 위치의 `state = "open";`은 선언한 상태를 가리켜야 합니다. 같은 위치에 `clip`이나 `time`을 함께 쓰지 마세요.

`transition`은 서로 다른 두 상태 사이의 한 방향에만 적용합니다. `duration`은 0~10초이며 생략하면 0초입니다. 선언하지 않은 방향은 소리와 효과 없이 즉시 이동합니다. 수치를 선형 보간하므로 −170도에서 170도로 가면 0도를 지납니다. 도중에 방향을 바꾸면 화면에 보이는 자세에서 새 방향에 지정한 시간 전체를 사용합니다. 도착한 자세는 다음 변경까지 유지합니다.

`sound`와 `vfx`에는 게임 팩의 일회성 사운드와 효과 ID를 하나씩 지정할 수 있습니다. 변경에 성공할 때 모델 루트에서 선언 순서대로 한 번씩 시작합니다. 초기화, 반복 입력, 실패, 탐색, 복원과 보간 종료는 큐를 발생시키지 않습니다. 중복 코드와 이름, 중복 전환, 잘못된 관절과 단위, 정의되지 않은 상태는 컴파일 오류입니다. 팩을 빌드할 때 누락된 큐와 반복 재생 자산을 거부합니다.

아래 파일을 각각 `spruce_chest.ashfox`와 `signal_panel.ashfox`로 저장하세요. `std/asset/furniture`의 `hinge_creak`과 `latch_clack`, Quay 예제의 `devices` 폴더에 있는 `spark`를 사용하세요. 월드 팩에서는 전환에 지정한 ID로 한 번만 재생되는 에셋을 가져오세요. 게임 팩에 `std/asset/furniture/spruce_chest`를 넣을 때는 한 번만 재생되는 소리 두 개를 `hinge_creak`과 `latch_clack`이라는 ID로 함께 넣어야 합니다. 패널은 5에서 2로 돌아올 때 즉시 조용히 이동합니다.

```ashfox
ashfox 1
model spruce_chest {
  import "std/model/prop/container" as chest;
  import "std/asset/furniture/finishes" as finishes;

  traits { tags = [chest, storage]; access = [north]; activities = [store]; contact = wood; }
  anchor use_point : std.station { at = (0u, 10u, 0u); facing = north; station_kind = "store"; }
  component SpruceChest {
    requires rig rigging : chest.ChestRig;
    requires surface skin : finishes.SpruceChestFinish;
    requires surface joinery : finishes.ChestLidFinish;
    bind bone root to rigging.root;
    bind bone lid to rigging.lid;
    geometry {
      bone root {
        cube base { collision { mode = proxy; box { from = (0u,-1u,-1u); to = (18u,6u,10u); } } at = (-9u, 1u, -5u); size = (18u, 1u, 9u); surface = skin.spruce1; }
        cube frontFoot { collision { mode = exclude; } at = (-9u, 0u, -5u); size = (3u, 1u, 2u); mirror_x = frontFootRight; surface = joinery.foot; }
        cube rearFoot { collision { mode = exclude; } at = (-9u, 0u, 3u); size = (3u, 1u, 2u); mirror_x = rearFootRight; surface = joinery.foot; }
        cube bodyBand { collision { mode = exclude; } at = (-7u, 2u, -6u); size = (1u, 5u, 1u); mirror_x = bodyBandRight; surface = joinery.bodyBand; }
        cube boxFront { collision { mode = exclude; } at = (-8u, 2u, -5u); size = (16u, 5u, 1u); surface = skin.oak1; }
        cube boxBack { collision { mode = exclude; } at = (-8u, 2u, 3u); size = (16u, 5u, 1u); surface = skin.oak1; }
        cube boxLeft { collision { mode = exclude; } at = (-8u, 2u, -4u); size = (1u, 5u, 7u); surface = joinery.end; }
        cube boxRight { collision { mode = exclude; } at = (7u, 2u, -4u); size = (1u, 5u, 7u); surface = joinery.end; }
        cube skirtBack { collision { mode = exclude; } at = (-8u, 7u, 3u); size = (16u, 2u, 1u); surface = joinery.trim; }
        cube hingeRail { collision { mode = exclude; } at = (-9u, 9u, 3u); size = (18u, 1u, 1u); surface = joinery.rail; }
        locator store {
          role = "cargo"; at = (0u, 2u, -2u);
          capacity = (14u, 5u, 4u); load = (4u, 3u, 4u);
          entry = (0u, 16u, 0u); exit = (0u, 16u, 0u);
          state = "open";
        }
      }
      bone lid {
        cube skirtFront { collision { mode = exclude; } at = (-8u, 7u, -5u); size = (16u, 2u, 1u); surface = joinery.trim; }
        cube skirtLeft { collision { mode = exclude; } at = (-8u, 7u, -4u); size = (1u, 2u, 7u); surface = joinery.trimEnd; }
        cube skirtRight { collision { mode = exclude; } at = (7u, 7u, -4u); size = (1u, 2u, 7u); surface = joinery.trimEnd; }
        cube lining { collision { mode = exclude; } at = (-9u, 9u, -5u); size = (18u, 1u, 8u); surface = joinery.lining; }
        cube lid { collision { mode = proxy; box { from = (-2u,-3u,-2u); to = (16u,1u,8u); } } at = (-7u, 10u, -4u); size = (14u, 1u, 8u); surface = joinery.top; }
        cube lidBand { collision { mode = exclude; } at = (-7u, 7u, -6u); size = (1u, 3u, 1u); mirror_x = lidBandRight; surface = joinery.lidBand; }
        cube lock { collision { mode = exclude; } at = (-1u, 7u, -6u); size = (2u, 3u, 1u); surface = skin.brass1; }
      }
    }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = chest.ChestSkeleton;
  states {
    initial = closed;
    state closed = 0 { lid.rotation = (0deg,0deg,0deg); }
    state open = 1 { lid.rotation = (86deg,0deg,0deg); }
    transition closed to open { duration = 0.5s; sound = "hinge_creak"; }
    transition open to closed { duration = 0.35s; sound = "latch_clack"; }
  }
  use body : SpruceChest { rigging = chest.ChestRig; skin = finishes.SpruceChestFinish; joinery = finishes.ChestLidFinish; }
}
```

```ashfox
ashfox 1
model signal_panel {
  import "std/asset/furniture/finishes" as finishes;
  resource SignalRig : rig_contract {
    joint root { parent = none; role = root; channels = rotation; }
    joint panel { parent = root; role = prop; leaf = slide_x; channels = position; }
  }
  skeleton Frame : SignalRig {
    bind root { parent_origin = (0u,0u,0u); }
    bind panel { parent_origin = (0u,1u,0u); }
  }
  component Signal {
    requires rig frame : SignalRig;
    requires surface skin : finishes.SpruceChestFinish;
    bind bone root to frame.root;
    bind bone panel to frame.panel;
    geometry {
      bone root { cube stop { collision { mode = exclude; } at = (-8u,1u,-2u); size = (1u,2u,4u); surface = skin.spruce1; } cube rail { collision { mode = proxy; box { from = (0u,0u,0u); to = (16u,1u,4u); } } at = (-8u,0u,-2u); size = (16u,1u,4u); surface = skin.oak1; } }
      bone panel { cube sign { at = (-7u,1u,-1u); size = (6u,8u,2u); surface = skin.brass1; } }
    }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = Frame;
  states {
    initial = docked;
    state docked = 2 { panel.position = (0u,0u,0u); }
    state raised = 5 { panel.position = (8u,0u,0u); }
    transition docked to raised { duration = 0.25s; sound = "latch_clack"; vfx = "spark"; }
  }
  use body : Signal { frame = SignalRig; skin = finishes.SpruceChestFinish; }
}
```

게임 매니페스트의 모델과 GLB의 `extras.ashfox`에 동일한 `states`가 있습니다. Three.js에서는 불러온 모델 루트에 `await runtime.bindStates(id, root)`를 호출한 뒤 `change(code)`, `update(seconds)`, `seek(code)`를 사용합니다. Bevy에서는 `animation::AshfoxStateBinding::bind(world, root, table, resolve)`에 `Arc<ModelStates>`와 관절 ID를 엔티티로 변환하는 함수를 넘깁니다. 같은 세 메서드의 첫 인수에 `world`를 추가하세요. 같은 루트를 다시 바인딩하면 원래 관절 변환을 기준으로 초기 자세를 복원하며 소리나 시각 효과가 발생하지 않습니다.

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

### 여러 동작에서 포즈 공유하기

모듈이나 모델에서 동작과 같은 위치에 `pose`를 선언하며, 다른 모듈과
공유하려면 `export`를 붙입니다. 이 포즈를 사용하는 각 동작과 동일한 리그
계약을 지정하세요. 동작이나 레이어에서 로컬 이름이나 모듈 한정 이름으로
포즈를 참조하고 시간과 보간 곡선을 따로 지정할 수 있습니다. 한 동작에서만
쓰는 포즈는 해당 동작 안에 선언하세요. 로컬 포즈와 공유 포즈의 이름은 서로
달라야 합니다.

생략한 채널에는 키가 생기지 않습니다. 회전을 명시적으로 0으로 지정하면
기본 자세의 회전이 키에 기록됩니다. 아래 예에서는 첫 동작에서 팔을 들고
다음 동작에서 그 자세를 유지합니다.

```text
ashfox 1
module signals {
  import "std/model/rig/biped" as biped;
  pose raised : biped.BipedRig { right_arm.rotation = (60deg, 0deg, 0deg); }

  export motion signal : biped.BipedRig {
    purpose = action; duration = 1s; fps = 30; loop = once;
    pose low { right_arm.rotation = (0deg, 0deg, 0deg); }
    at 0s pose low smooth;
    at 1s pose raised smooth;
  }
  export motion hold : biped.BipedRig {
    purpose = action; duration = 1s; fps = 30; loop = loop;
    at 0s pose raised smooth;
    at 1s pose raised smooth;
  }
}
```

### 서로 다른 리그에서 트랙 공유하기

모듈이나 모델에 `tracks` 그룹을 선언하면 상징적 슬롯 이름으로 키프레임
트랙을 리그와 무관하게 보관할 수 있습니다. 다른 모듈과 공유하려면 `export`를
붙이세요. 동작이나 레이어 안에서는 `bind <tracks> { slot = joint; ... }`로
모든 슬롯을 해당 동작 리그의 관절에 명시적으로 연결합니다. 슬롯 바인딩이
누락되거나 알 수 없는 슬롯, 잘못된 리그 대상, 중복 채널이 있으면 컴파일이
실패합니다.

```text
ashfox 1
module wing_beats {
  import "std/model/rig/winged" as bird;
  import "std/model/rig/winged_quadruped" as drake;

  tracks sweep {
    track wing_l.rotation {
      key 0s = (0, 0, -10deg) smooth;
      key 1s = (0, 0, 10deg) smooth;
    }
  }

  export motion bird_sweep : bird.WingedRig {
    purpose = action; duration = 1s; fps = 30; loop = once;
    bind sweep { wing_l = left_wing; }
  }
  export motion drake_sweep : drake.WingedQuadrupedRig {
    purpose = action; duration = 1s; fps = 30; loop = once;
    bind sweep { wing_l = wing_l; }
  }
}
```

## 6. 조립

`model` 단위는 본문에서 직접 구체 skeleton 하나, 서로 다른 motion 0개 이상(`motions = [...]`), component 인스턴스 1개 이상을 선택하고 고정 density·forward를 설정합니다.

**조각 — skeleton·motion·component 선택:**

{{source-code:8}}

현재 density는 `16`, forward는 `north`, `south`, `east`, `west`입니다. 선택적 `profile`(`creature`, `prop`, `block`)은 `ashfox check`의 품질 감사 가중치를 지정하며 충돌 프로필을 구분합니다. 컴파일러는 본 기준 상자와 볼록 껍질을 `.hooks.json`과 게임 매니페스트에 기록합니다. 지역 배치는 인덱스에 등록된 `spatial.json`을 사용합니다. 선택적 `crowd = true;`와 `crowd_fps = 30;`(`1..120`)을 지정하면 스키닝된 모든 애니메이션 클립을 리틀엔디언 RGBA16F 3x4 아핀 본 애니메이션 텍스처(`<name>.bat.bin` + `<name>.bat.json`)로 베이크하여 `createCrowd()` GPU 인스턴스 군중 렌더링에 사용할 수 있습니다(`crowd = true`가 없는 모델에는 출력 오버헤드가 없습니다). 모델 하나의 BAT는 축당 16384 텍셀(가로는 스킨 조인트당 3 텍셀, 세로는 모든 클립의 베이크 프레임당 1행)과 총 64 MiB로 제한되며, 어느 한도든 넘으면 진단과 함께 내보내기가 실패하므로 `crowd_fps`, 클립 길이, 클립 수 또는 애니메이션 조인트를 줄이세요. `use`는 이름 있는 인스턴스를 만들고 모든 required 포트를 연결합니다. 조립의 `skeleton`은 구체 구현, `use`의 rig 포트 바인딩은 대응 rig contract를 지정합니다. 예를 들어 `motions = [walk: stride = moves.step, patrol = moves.step, idle: rest]`에서 왼쪽은 미리보기와 게임에서 쓰는 액션 이름입니다. 지정한 motion은 skeleton의 rig와 목적이 일치해야 합니다. 목적만 지정하면 로컬 동작과 명시적으로 참조한 동작 중 정확히 하나가 일치해야 합니다. `walk`와 `patrol`은 베이크한 트랙 하나를 공유합니다. 정적인 모델은 이 할당을 생략하세요. GLB 애니메이션 이름은 클립 ID이며 extras에 `ashfoxActions`와 `ashfoxLabel`이 있습니다. 게임 매니페스트와 군중 데이터는 각 액션의 `clipId`를 제공합니다.

소켓 부착에는 명시적 계약과 제공·요구 endpoint를 연결합니다. 방향은 `provider.port -> required.port`이며 가까운 형상으로 부착을 추론하지 않습니다.

**조각 — 명시적 소켓 연결:**

{{source-code:9}}

### 작성 컨벤션과 위생 규칙

컴파일 단계에서 독립 진입점과 워크스페이스 전반의 모듈형 `.ashfox` 구조 위생을 강제합니다.

- `asset.unused-import` — 어떤 선언도 참조하지 않는 import 별칭을 제거합니다.
- `asset.unused-declaration` — 진입점의 미사용 선언이나 모듈의 미사용 비공개 선언을 제거합니다.
- `asset.texture.unused-stamp` — 선언한 모든 `stamp`는 최소 한 차트 면에서 사용하거나 삭제해야 합니다.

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

- **`hitzone <id>`**는 스켈레톤의 `bone`에 `box`(기본값), `capsule`, `sphere` 중 하나를 바인딩합니다. 공통 히트존은 `rig_contract` 안에 선언합니다. 모델에서 새 ID를 추가하거나 같은 ID의 선언 전체를 교체할 수 있습니다. 한 범위에서 같은 ID를 두 번 선언할 수 없습니다. 교체할 때 생략한 필드는 기본값으로 돌아갑니다. `tag`의 기본값은 ID이고 `multiplier`의 기본값은 1입니다. 양수인 배수와 `weakpoint` 같은 태그는 메타데이터로만 제공됩니다. 컴파일러는 히트존을 `.hooks.json`, `manifest.json`, glTF의 `hitzone_<id>` 노드에 기록합니다.
  최종 선언이 가리키는 본은 선택한 스켈레톤에 있어야 합니다. 히트존 크기와 위치는 해당 본에 직접 붙은 가시 부품만으로 정합니다. 예를 들어 팔 전체가 위팔 본에 붙은 간략한 모델은 위팔 히트존을 상속하고 빈 아래팔 본의 히트존은 생략합니다. 모델에서 빈 아래팔 본에 히트존을 직접 선언하면 오류가 발생합니다.
- **손상 상태(Damage states)**: `variant <name> { ... }` 블록 안에 `state = intact | damaged | destroyed;`(선택적으로 `break_vfx = "...";`, `break_sound = "...";`)를 선언해 런타임 `setDamageState(state)`로 전환 가능한 손상/파괴 엔트리(`<modelId>_damaged`, `<modelId>_destroyed`)를 전개합니다.
- **방어구·장비 키트 (`std/model/armor/*`)**: `std/model/armor/helm`의 `HeadHelmSocket`(`head_helm`), `cuirass`, `shield` 소켓 계약을 사용해 런타임 `equip(socket, assetId)`로 장비를 착탈할 수 있습니다.

{{source-code:12}}

## 9. 모델의 GLB 한도

더 큰 GLB 한도가 필요하면 `settings`에서 `budget_profile`을 지정하세요.
두 리그 프로필에서 컴파일러는 기본 자세에서 보이는 형상을 감싸는 경계 상자의 가장 긴 축을 미터로
측정합니다. 역할이 있고 보이는 형상이 직접 연결된 리그 관절만 한 번씩 셉니다.
빈 관절과 소켓은 제외하며 같은 관절에 부품을 반복해도 개수가 늘지 않습니다.
유효한 스켈레톤에서 두 최솟값을 모두 만족해야 하며 내보낸 메시에는 스킨이 있어야 합니다.

| 선택                  | 최소 길이 | 최소 관절 수 | 근거리 삼각형 | 인코딩된 GLB | 근거리 드로 호출(스킨 적용 시) | 중거리 / 근거리 삼각형 | 원거리 삼각형 | 원거리 드로 호출 | 예상 GPU 메모리 |
| --------------------- | --------: | -----------: | ------------: | -----------: | -----------------------------: | ---------------------: | ------------: | ---------------: | --------------: |
| 생략, prop 또는 block |         — |            — |         2,000 |      192 KiB |                          4 (2) |                    65% |       목표 60 |                1 |               — |
| 생략, creature        |         — |            — |         1,500 |      320 KiB |                          4 (3) |                    55% |       목표 60 |                1 |               — |
| `rigged_medium`       |     1.5 m |            8 |         2,304 |      384 KiB |                              3 |                    55% |            60 |                1 |               — |
| `rigged_large`        |       2 m |           20 |         3,456 |      512 KiB |                              3 |                    55% |            60 |                1 |               — |
| `vehicle`             |         — |            — |        24,576 |      768 KiB |                          4 (4) |                    55% |           512 |                1 |          96 MiB |

애니메이션, 내장 텍스처와 모든 상세 단계를 합친 GLB 전체에 파일 크기 한도를 적용합니다.
프로필을 명시하면 원거리 삼각형 한도를 지켜야 합니다. 생략하면 근거리 삼각형이 60개
이하일 때 중거리 비율 검사를 건너뜁니다. 검사와 빌드는 부적격이거나 한도를 초과한 모델을 거부합니다.

하나의 루트로 움직이는 대형 강체 조립품은 `profile = prop; budget_profile = vehicle;`을
사용합니다. 회전날개나 문처럼 일부만 움직여도 되며 최소 관절 수는 없습니다. 캐릭터 관절,
군중 재생, 고정 상태, 손에 드는 장비 및 방어구 선언은 사용할 수 없습니다. 중거리와 원거리
메시가 모두 필요합니다. 이미지마다 가로 × 세로 × 4바이트 × 1.33(밉맵 포함)에 중복을 제외한
지오메트리 버퍼 뷰 크기를 더합니다. 이미지 크기를 읽을 수 없으면 실패합니다.

갑판과 문에 각각 고유한 `std.hitbox` 볼륨을 선언하세요. `bone`으로 관절을 지정하고 로컬
좌표에서 유한한 `from`과 각 축에서 더 큰 `to`를 사용하세요. GLB에는 `hitzone_<id>` 노드가,
훅에는 `colliders.hitzones`가 남습니다. Three.js의 `hitzonesAt`과 Bevy의 `hitzones_at`에
같은 시점의 포즈와 인스턴스 행렬을 전달하면 표시 중인 메시와 무관하게 월드 변환을 얻습니다.

다음 두 예제는 `"libraries": [{"name":"std"}]`를 선언한 워크스페이스에서 빌드할 수 있는 완전한 소스입니다.
배달원은 길이가 2.06 m이고 관절이 17개입니다. 추적견은 길이가 2.15 m이고 관절이
23개입니다. 배달원에 `rigged_large`를 지정하면 관절 수 진단을 확인할 수 있습니다.

{{source-code:18}}

{{source-code:19}}
