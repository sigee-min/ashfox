# 훅과 스키마

Ashfox 에셋은 `model`, `structure`, `sprite`, `sound` 단위 전반에 걸쳐 도메인 중립적인 훅(`schema`, `anchor`, `volume`, `cue`, `meta`, `zone`, `target`)으로 게임플레이 의미론을 공유합니다.

## 설계 규칙

- **모듈화된 스키마 정의**: 재사용 가능한 `schema` 블록은 `module` 파일(`assets/module/*.ashfox`)에 작성하고 `export schema`로 내보냅니다. 엔트리 파일(`model`, `structure`, `sprite`, `sound`)은 인라인 스키마를 정의하지 않고 모듈 스키마를 `import`하여 인스턴스만 부착합니다.
- **암묵적 결합 배제**: 스키마 문법은 `ashfox 1` 언어 자체에 정의되며 특정 게임명이나 에셋명에 종속되지 않습니다.
- **내장 `std.*` 스키마**: `std.entry`, `std.road`, `std.wall_join`, `std.courtyard`, `std.sit`, `std.door_hinge`, `std.hitbox`, `std.sfx`는 별도 `import` 없이 바로 사용할 수 있습니다.

## 모듈에서 스키마 선언하기

{{source-code:0}}

동작 기능은 앵커의 3차원 `at` 위치를 회전축 또는 이동 기준점으로 사용합니다. `leaf`에는 모델 상태에 선언한 고유한 강체 관절을, `angle`에는 최대 각변위의 절댓값을 도 단위로 지정합니다. 직선 이동은 `capability slide`에서 `travel`을 블록 단위의 `b` 필드에 연결합니다. 실제 동작은 상태 표에서 정합니다.

피격 영역은 볼륨의 `bone`과 모델 단위의 축 정렬 경계 `from`, `to`로 지정합니다. 볼륨 ID는 피격 영역의 이름이며 배율은 양수여야 합니다. 내보낸 상자는 관절 자세를 따라 움직입니다.

모델은 자기 볼륨을 직접 선언합니다. 컴포넌트도 볼륨을 선언할 수 있고, `use`마다 그 사용의 본에 복사본이 하나씩 생깁니다. `bone`은 컴포넌트의 지오메트리 본 이름입니다. 바인딩한 본은 해당 관절을 따르고, 그 밖의 본은 컴포넌트를 따릅니다. 피격 영역 ID는 `<use>/<volume>`입니다. 모듈은 컴포넌트, room, floor 밖에 볼륨을 선언할 수 없습니다.

```ashfox
ashfox 1
module armor {
  export resource Frame : rig_contract { joint root { parent = none; role = root; channels = rotation; } }
  surface Plate {
    material = opaque;
    texture atlas {
      background = bg; background_alpha = 255;
      palette { bg = #101010; iron = (#156979, #3CA4B1, #9ADBDA); }
      chart plate { layout = box; fill = iron; }
    }
  }
  export component Chest {
    requires rig sk : Frame;
    requires surface skin : Plate;
    bind bone body to sk.root;
    geometry {
      bone body { cube shell { at = (-4u, 0u, -4u); size = (8u, 8u, 8u); surface = skin.plate; } }
    }
    volume core : std.hitbox { bone = body; from = (-2u, 2u, -4u); to = (2u, 6u, -1u); damage_mult = 2; }
  }
}
```

모델에서 `use chest : body.Chest { ... }`를 쓰면 그 모델에 `chest/core` 피격 영역이 생깁니다.

소유권 앵커는 조명을 배치에 연결합니다. 초기 상태, 색상, 세기, 반경, 발광 종류를 스키마 필드에 연결합니다. 선택 문자열 `facets`와 `mask`에는 각각 발광과 그림자 제외에 사용하는 모델 부품 경로를 공백으로 구분해 지정합니다. 한 기구에 광원이 여러 개면 광원마다 경로를 따로 지정합니다.

출입구는 앵커 ID를 구조물 소켓에 연결합니다. `at`으로 블록 단위 위치를 지정하거나 `room`과 벽 방향 필드(이 예에서는 `side`)를 지정해 벽 중앙에 배치합니다. 경로 탐색과 카메라는 계산된 소켓을 사용합니다. 해당 칸에 문이 있으면 출입구와 문이 배치 ID와 개구부 ID를 공유합니다.

3D 좌석 앵커에서 `rest = lean;`으로 선언된 자세를 선택합니다. 각 프로필은 앵커를 기준으로 블록 단위의 이동량과 도 단위의 회전각을 지정합니다. 내보낸 좌석에 가구 배치와 앵커의 식별자가 함께 기록되므로 여러 가구가 같은 프로필을 독립적으로 사용할 수 있습니다.

### 지원되는 필드 타입

- 기본 타입: `string`, `bool`, `number`, `int`, `int(min..max)`, `float`, `float(min..max)`, `asset`
- 단위 숫자: `unit` / `u`, `block` / `b`, `pixel` / `px`, `deg` (`deg(min..max)`), `second` / `ms` (`second(0s..1s)`), `hz` / `khz`
- 단위 변환: `s`/`ms`와 `hz`/`khz` 리터럴은 서로 바꿔 쓸 수 있습니다. 할당값, 기본값, 범위 경계는 검증과 출력 전에 필드에 선언된 단위로 변환되므로 `second` 필드의 `250ms`는 `0.25`로 컴파일됩니다. 단위 없는 숫자는 이미 선언된 단위로 간주합니다.
- 벡터: `vec2`, `vec3`
- 열거형: `enum(value_a, value_b, ...)` (사용 시 따옴표 없는 식별자 사용)
- 선택 필드: 필드 이름 뒤에 `?` 추가 (예: `field prefab? : asset;`)

## 에셋의 훅 선언

- **`anchor <id> : <schema> { ... }`**: 3D(`u`, `b`) 또는 2D 스프라이트(`px`) 좌표계의 점 마커입니다. 선택적으로 `bone = <id>;`, `room = <id>;`, `floor = <id>;` 부모 연결과 `at = (...);`, `facing = north|south|east|west|up|down;`를 지정합니다. 구조물에서 `at`은 앵커가 속한 방·층·프리팹 안의 점이며 1/16블록 격자를 따릅니다. 정수도 그 점을 그대로 가리키므로 첫 칸의 가로 중앙은 `0.5b`입니다. 회전 배치하면 점이 칸과 함께 돌고, 격자를 벗어난 값은 컴파일 오류입니다. 다만 entry 앵커와 `std.road`, `std.wall_join`, `std.courtyard`는 격자 연결점이라 `at`이 정수로 칸 하나를 가리킵니다.
- **벡터 단위**: 벡터는 한 가지 단위만 가집니다(단위 없는 성분은 그 단위를 따름). 단위를 섞으면 `hooks.mixed-unit`입니다. 모델은 `u` 또는 `b`(1b = 16u), 구조물과 컴파운드는 `b`, 스프라이트는 `px`를 받으며, 그 밖의 단위는 `hooks.invalid-unit`입니다.
- **`volume <id> : <schema> { ... }`**: `from`/`to` 또는 `from`/`size` 기반 공간 영역으로, 선택적 `bone`/`room`/`floor` 부모 및 `enclosure = enclosed|semi_open|open;`를 지원합니다.
- **`cue <id> : <schema> { ... }`**: `clip = <name>;`과 `at = <time>` 또는 `at = <from>..<to>`로 지정하는 타임라인 마커/구간입니다.
- **`meta <id> : <schema> { ... }`**: `target = <asset|sound>;` 또는 전역 속성에 바인딩되는 타입화된 메타데이터입니다.
- **`zone <id> [: std.courtyard] { ... }`**: `enclosure = enclosed|semi_open|open;`을 가지는 구조물 동선/공간 구역입니다.
- **`target <anchor_id> { minecraft = "<blockstate>"; }`**: Minecraft `.nbt` 변환 시 특정 구조물 앵커에 대해 스키마의 `target` 템플릿을 재정의합니다.

## 독립 실행 가능한 구조물 훅 예제

{{source-code:1}}

## 출력 및 엔진 바인딩

- **사이드카 JSON**: 훅이 선언된 에셋을 빌드하면 출력 옆에 `<target>.hooks.json`이 생성됩니다.
- **구조물 좌표계**: `.hooks.json`, glTF 앵커 노드, `extras.ashfox.hooks`, `.structure.json`은 하나의 좌표계(X/Z는 바닥 면 중앙, Y는 지면 기준)를 씁니다(`.nbt`는 그리드 셀 유지). `std.entry` 같은 소켓 앵커는 구조물 소켓에서 위치를 받으므로, `at` 없이 `room = cell; wall = south;`이면 남쪽 벽 중앙 바닥 셀입니다.
- **리그 프레임**: 리그 `anchor`와 `socket` 프레임은 관절에 붙은 훅 앵커(스키마 `rig.anchor`, `rig.socket`, 소켓 계약은 `props.contract`)로 내보냅니다. `equip(socket, …)`은 이 프레임에만 장착하며 모르는 소켓이면 실패합니다. 훅 앵커는 리그 프레임 id를 재사용할 수 없습니다(`hooks.duplicate-rig-frame`).
- `desk` 같은 사용자 정의 앵커는 프리팹을 배치할 때마다 그 위치와 회전을 따르고 `Pair_2.Desk_1.desk`처럼 배치 경로가 붙은 ID를 받으며, 구조물에 직접 선언한 앵커는 작성한 ID를 유지합니다.
- **glTF**: 3D 모델과 구조물은 추가 드로우 콜 없이 `anchor_<id>` 빈 노드(`bone` 지정 시 해당 본 노드의 자식)를 추가하며, 정규화된 훅 페이로드를 `extras.ashfox.hooks`에 기록합니다. 앵커와 `hitzone_<id>` 노드는 본 로컬 포즈 `inverse(boneWorld) * 모델공간포즈`를 가지며, 런타임 SDK의 유일한 배치 기준입니다. `.hooks.json` 위치는 모델 공간 메타데이터일 뿐 대체값으로 쓰지 않습니다([엔진 계약](../guides/sdk.md#engine-contract)).
- **타입 코드 생성**: `--sdk three|bevy`(예: `ashfox build .ashfoxworkspace --sdk three,bevy`)를 전달하면 `<build>/sdk/` 아래의 런타임 SDK와 함께 타입 훅 스키마가 생성됩니다(Three.js는 `ashfox-three.ts`, Bevy 0.20.1은 `bevy/src/hooks.rs`).
