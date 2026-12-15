# 훅과 스키마

Ashfox 에셋은 `model`, `structure`, `sprite`, `sound` 단위 전반에 걸쳐 도메인 중립적인 훅(`schema`, `anchor`, `volume`, `cue`, `meta`, `zone`, `target`)으로 게임플레이 의미론을 공유합니다.

## 설계 규칙

- **모듈화된 스키마 정의**: 재사용 가능한 `schema` 블록은 `module` 파일(`assets/module/*.ashfox`)에 작성하고 `export schema`로 내보냅니다. 엔트리 파일(`model`, `structure`, `sprite`, `sound`)은 인라인 스키마를 정의하지 않고 모듈 스키마를 `import`하여 인스턴스만 부착합니다.
- **암묵적 결합 배제**: 스키마 문법은 `ashfox 1` 언어 자체에 정의되며 특정 게임명이나 에셋명에 종속되지 않습니다.
- **내장 `std.*` 스키마**: `std.entry`, `std.road`, `std.wall_join`, `std.courtyard`, `std.sit`, `std.door_hinge`, `std.hitbox`, `std.sfx`는 별도 `import` 없이 바로 사용할 수 있습니다.

## 모듈에서 스키마 선언하기

```ashfox
ashfox 1
module gameplay_rules {
  export schema LootSpawn : anchor {
    field tier : enum(common, rare, epic) = common;
    field chance : float(0..1) = 0.65;
    field table : string;
    field prefab? : asset;
    target { minecraft = "minecraft:chest[facing=${facing}]"; }
  }

  export schema StormShelter : volume {
    field shield_ratio : float(0..1) = 1.0;
  }

  export schema MeleeHitbox : cue {
    field arc_deg : deg(10..360) = 110deg;
    field damage : number = 20;
  }

  export schema AiHearing : meta {
    field radius : float(0..120);
  }
}
```

### 지원되는 필드 타입

- 기본 타입: `string`, `bool`, `number`, `int`, `int(min..max)`, `float`, `float(min..max)`, `asset`
- 단위 숫자: `unit` / `u`, `block` / `b`, `pixel` / `px`, `deg` (`deg(min..max)`), `second` / `ms` (`second(0s..1s)`), `hz` / `khz`
- 단위 변환: `s`/`ms`와 `hz`/`khz` 리터럴은 서로 바꿔 쓸 수 있습니다. 할당값, 기본값, 범위 경계는 검증과 출력 전에 필드에 선언된 단위로 변환되므로 `second` 필드의 `250ms`는 `0.25`로 컴파일됩니다. 단위 없는 숫자는 이미 선언된 단위로 간주합니다.
- 벡터: `vec2`, `vec3`
- 열거형: `enum(value_a, value_b, ...)` (사용 시 따옴표 없는 식별자 사용)
- 선택 필드: 필드 이름 뒤에 `?` 추가 (예: `field prefab? : asset;`)

## 에셋의 훅 선언

- **`anchor <id> : <schema> { ... }`**: 3D(`u`, `b`) 또는 2D 스프라이트(`px`) 좌표계의 점 마커입니다. 선택적으로 `bone = <id>;`, `room = <id>;`, `floor = <id>;` 부모 연결과 `at = (...);`, `facing = north|south|east|west|up|down;`를 지정합니다.
- **벡터 단위**: 벡터는 한 가지 단위만 가집니다(단위 없는 성분은 그 단위를 따름). 단위를 섞으면 `hooks.mixed-unit`입니다. 모델은 `u` 또는 `b`(1b = 16u), 구조물과 컴파운드는 `b`, 스프라이트는 `px`를 받으며, 그 밖의 단위는 `hooks.invalid-unit`입니다.
- **`volume <id> : <schema> { ... }`**: `from`/`to` 또는 `from`/`size` 기반 공간 영역으로, 선택적 `bone`/`room`/`floor` 부모 및 `enclosure = enclosed|semi_open|open;`를 지원합니다.
- **`cue <id> : <schema> { ... }`**: `clip = <name>;`과 `at = <time>` 또는 `at = <from>..<to>`로 지정하는 타임라인 마커/구간입니다.
- **`meta <id> : <schema> { ... }`**: `target = <asset|sound>;` 또는 전역 속성에 바인딩되는 타입화된 메타데이터입니다.
- **`zone <id> [: std.courtyard] { ... }`**: `enclosure = enclosed|semi_open|open;`을 가지는 구조물 동선/공간 구역입니다.
- **`target <anchor_id> { minecraft = "<blockstate>"; }`**: Minecraft `.nbt` 변환 시 특정 구조물 앵커에 대해 스키마의 `target` 템플릿을 재정의합니다.

## 독립 실행 가능한 구조물 훅 예제

{{source-code:0}}

## 출력 및 엔진 바인딩

- **사이드카 JSON**: 훅이 선언된 에셋을 빌드하면 출력 옆에 `<target>.hooks.json`이 생성됩니다.
- **구조물 좌표계**: `.hooks.json`, glTF 앵커 노드, `extras.ashfox.hooks`, `.structure.json`은 하나의 좌표계(X/Z는 바닥 면 중앙, Y는 지면 기준)를 씁니다(`.nbt`는 그리드 셀 유지). `std.entry` 같은 소켓 앵커는 구조물 소켓에서 위치를 받으므로, `at` 없이 `room = cell; wall = south;`이면 남쪽 벽 중앙 바닥 셀입니다.
- **리그 프레임**: 리그 `anchor`와 `socket` 프레임은 관절에 붙은 훅 앵커(스키마 `rig.anchor`, `rig.socket`, 소켓 계약은 `props.contract`)로 내보냅니다. `equip(socket, …)`은 이 프레임에만 장착하며 모르는 소켓이면 실패합니다. 훅 앵커는 리그 프레임 id를 재사용할 수 없습니다(`hooks.duplicate-rig-frame`).
- **glTF**: 3D 모델과 구조물은 추가 드로우 콜 없이 `anchor_<id>` 빈 노드(`bone` 지정 시 해당 본 노드의 자식)를 추가하며, 정규화된 훅 페이로드를 `extras.ashfox.hooks`에 기록합니다. 앵커와 `hitzone_<id>` 노드는 본 로컬 포즈 `inverse(boneWorld) * 모델공간포즈`를 가지며, 런타임 SDK의 유일한 배치 기준입니다. `.hooks.json` 위치는 모델 공간 메타데이터일 뿐 대체값으로 쓰지 않습니다([엔진 계약](../guides/sdk.md#engine-contract)).
- **타입 코드 생성**: `--sdk three|unity|godot` (예: `ashfox build --sdk three,unity,godot`)를 전달하면 `<build>/sdk/` 아래의 런타임 SDK와 함께 타입 훅 스키마가 생성됩니다.
