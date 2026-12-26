# Ashfox DSL 레퍼런스

Ashfox DSL은 모델·픽셀 스프라이트·사운드·VFX·구조물·월드의 원본 형식입니다. 이 레퍼런스는 통합 `ashfox 1` 언어를 설명합니다. 원본은 UTF-8 `.ashfox` 파일로 저장하세요. GLB·PNG·WAV·NBT·JSON은 출력물이므로 에셋을 바꾸려면 원본을 편집하고 버전 관리합니다.

좁은 화면에서는 표를 가로로 스크롤해 오른쪽 열을 읽을 수 있습니다. 키보드에서는 표의 스크롤 영역에 초점을 두고 왼쪽·오른쪽 방향키를 사용하세요.

## 배치 필드

| 필드 | 의미 | 예시 |
| --- | --- | --- |
| `at` | 기준점 좌표. 사각형은 시작 모서리, 원은 중심 | `at = (4px, 8px);` |
| `size` | 축 순서로 나열한 전체 크기 | `size = (4u, 6u, 2u);` |
| `from`, `to` | 마주 보는 두 모서리 또는 시작점과 끝점 | `from = (1px, 1px); to = (9px, 3px);` |
| `rotate` | 도 단위 회전 | `rotate = (0deg, 90deg, 0deg);` |
| `facing` | 동서남북 방향 | `facing = east;` |
| `offset` | 기준점에서의 상대 이동량 | `offset = (1u, 0u, 0u);` |

VFX의 시간 구간은 `time`, 프레임의 기저 방향은 `x_axis`, `y_axis`, `z_axis`로 지정합니다.
구역의 `walk_width`나 원기둥의 `height`처럼 치수가 하나인 경우에는 해당 치수의 이름을 그대로 씁니다.

## 스펙 찾아보기

| 레퍼런스                         | 내용                                                                                     |
| -------------------------------- | ---------------------------------------------------------------------------------------- |
| [값과 표현식](values.md)         | 어휘 규칙, 닫힌 타입, 연산자, 함수, 설계 검사                                            |
| [모델 문법](model.md)            | 형상, 리그, 스켈레톤, 동작, 조립, 완전한 애니메이션 모델                                 |
| [컴포넌트와 소켓](components.md) | 매개변수, 명목적 포트, 구체적 바인딩, 부착 규칙                                          |
| [모델 텍스처](textures.md)       | 표면 계약, 아틀라스 차트, 팔레트, 스탬프, 픽셀 좌표                                      |
| [스프라이트 문법](sprites.md)    | 네이티브 레코드, 재사용 형상, 재질, 레이어, 검증                                         |
| [사운드 문법](sounds.md)         | 리터럴 레코드, 소스 변형, 필드 범위, 합성 동작                                           |
| [VFX 문법](vfx.md)               | 기하 VFX 프리미티브, 절차적 텍스처, 디졸브 스트립, 파티클 이미터                         |
| [구조물 문법](structures.md)     | Minecraft `.nbt`·glTF 2.0 GLB 건축물, 팔레트, 프리팹, 지붕, 단면 보기                    |
| [월드 문법](worlds.md)           | 지형, 구역, 경로, 광장, 배치한 구조물, 소품, 액터, 팩                                    |
| [훅과 스키마](hooks.md)          | 모듈화된 `schema`, `anchor`, `volume`, `cue`, `meta`, `zone`, `.hooks.json`, 엔진 바인딩 |

여러 에셋을 다루는 프로젝트는 [워크스페이스 설정](../guides/workspace.md)을 참고하세요. 별도의 JSON 계약이며 모든 원본을 감싸야 하는 래퍼는 아닙니다. 내장 표준 라이브러리(`import "std/..."`, 목록 조회 `ashfox library std list`)를 직접 가져오거나 `ashfox docs <topic>`으로 오프라인 문법 가이드를 열람할 수 있습니다. 완전한 제작 과정은 [모델](../guides/models.md), [스프라이트](../guides/sprites.md), [VFX](../guides/vfx.md), [사운드](../guides/sounds.md)에 있습니다.

## 소스 형태

모든 파일은 `ashfox 1` 헤더로 시작하고 최상위 단위 하나를 포함합니다. 헤더는 여섯 종류 에셋(`model`, `sprite`, `sound`, `vfx`, `structure`, `world`) 모두의 통합 언어 버전을 식별합니다.

| 최상위 단위                             | 의미                    | 허용 내용                                                                                                                 |
| --------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `model Name { … }`                      | 모델 진입점             | import, design, contract, skeleton, surface, component, motion, 조립(`settings`, `skeleton`, `motions`, `use`, `connect`) |
| `module Name { … }`                     | 재사용 모델 선언        | import와 공개·비공개 모델 선언                                                                                            |
| `sprite name { … }`                     | 픽셀 스프라이트 하나    | import, 재사용 스프라이트 선언, profile, canvas, palette, layers                                                          |
| 스프라이트에서 쓰는 `module name { … }` | 재사용 스프라이트 선언  | import와 공개 mask·material·stamp                                                                                         |
| `vfx name { … }`                        | 스타일라이즈드 VFX 하나 | import, duration, fps, loop, palette, 기하 `element`, `voxel_burst` `emitter`                                             |
| `sound name { … }`                      | 효과음 하나             | 오디오 속성, 공간, 보이스, 시퀀스, 변형, 루프·마스터링 설정                                                               |
| `structure id { … }`                    | Minecraft·GLB 건축물    | 블록 상태 팔레트, 커스텀 `.ashfox` 소품, 프리팹, 지붕, 단면·실내 연산                                                     |
| 구조물에서 쓰는 `module id { … }`       | 재사용 실내 가구        | 선택적 팔레트와 `export prefab` 모듈                                                                                      |
| `world name { … }`                      | 복셀 월드 하나          | 팩 import, 시드, 블록 크기, 지형, 구역, 경로, 광장, 배치, 미리보기                                                        |
| 월드에서 쓰는 `module id { … }`         | 팩                      | import와 이름 붙인 지형, 표면, 구조물, 소품, 액터, look, audio export                                                     |

모델 진입점의 `model Name { … }` 블록은 선언과 함께 최상위 조립(`settings`, `skeleton`, `motions`, `use`, `connect`)을 직접 담습니다. 스프라이트·사운드·구조물도 바깥 단위 안에 속성을 직접 둡니다. 공용 `module` 선언은 도메인 문맥을 따르며 import가 모듈을 다른 종류의 에셋으로 변환하지 않습니다.

## 도메인 문법 요약

| 기능                      | 모델                                                      | 스프라이트                                  | 사운드                                                                                    | 구조물                                        |
| ------------------------- | --------------------------------------------------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------- |
| 컴파일 타임 반복          | 정적 `for i in a..b` + `${i}`                             | 정적 `for i in a..b` + `${i}`               | `variants`                                                                                | 정적 `for i in a..b` + `${i}`                 |
| 산술과 타입이 있는 design | 지원                                                      | 미지원                                      | 미지원                                                                                    | 정수·블록 `params` 산술                       |
| 숫자 표기                 | `u`, `px`, `deg`, `s`, `%`/무차원 비율을 붙인 정확한 소수 | `px` 좌표·크기·반지름·축 및 무차원/`%` 제어 | `s`, `ms`, `hz`, `khz`, `db`, `lufs`, `cents`, `st`, `%` 단위, 범위 `a..b`, 전환 `a -> b` | `b` 블록 좌표·크기, `%` 또는 소수 가중치·비율 |
| 컬렉션                    | 타입이 있는 튜플·벡터 `(a, b, c)`                         | 목록 `[a, b]` 및 `{ k = v; }` 블록          | `{ k = v; }` 블록과 점 목록                                                               | `{ k = v; }` 블록과 대상 목록                 |
| import                    | 명시적 별칭과 export 선언                                 | 스프라이트 선언의 상대 import               | 모듈형 `sound` / `module` 선언                                                            | 모델·프리팹용 상대/패키지 import              |
| 주석                      | `//`, `/* … */`                                           | `//`, `/* … */`                             | `//`, `/* … */`                                                                           | `//`, `/* … */`                               |

모델 표현식을 스프라이트·사운드·구조물 속성에 복사하지 마세요. 모델 `duration = 1s;`와 사운드 `duration = 1s;`는 모두 초를 쓰고 구조물 `size = (9b, 13b, 9b);`는 블록 단위(`b`)를 씁니다. 이 언어는 기본값이 있는 매개변수형 `component`(`param name : type = default;`), `${i}` 식별자 보간을 지원하는 결정론적 컴파일 타임 정적 `for i in start..end` 언롤링(루프당 최대 128회, 중첩 깊이 최대 3), 모델용 `variant name { ... }` 매트릭스를 지원하며, 런타임 반복문·재귀·자동 부착 추론은 없습니다. 컴포넌트·모듈·명시적 import로 재사용하세요.

## 컴파일과 진단

{{source-code:0}}

독립 진입점은 명시적인 import 의존성을 컴파일합니다. 상위 워크스페이스가 있으면 설정이 선택과 출력 경로를 결정합니다. 파일명을 추측하지 말고 빌드 응답에서 출력 디렉터리를 확인하세요.

| 실패                       | 확인할 내용                                          |
| -------------------------- | ---------------------------------------------------- |
| 문법 오류                  | 헤더, 감싸는 단위, 중괄호, 속성 철자, 세미콜론       |
| 알 수 없거나 비공개인 이름 | import 별칭, 선언의 export 여부, 정확한 이름         |
| 타입·단위 불일치           | 필드의 기대 타입과 모든 피연산자 접미사              |
| 차트 불일치·격자 밖 픽셀   | 형상 치수, 차트 전개도, 아틀라스 위치, 스탬프 범위   |
| 리그·소켓 불일치           | 명목적 계약 식별자, 완전한 바인딩, 명시적 연결       |
| 이름 있는 design 검사 실패 | 작성한 관계 자체. 검사가 형상을 고치지는 않음        |
| 미사용 코드·모듈 혼재      | 미사용 import·선언·스탬프 제거 및 관심사별 모듈 분리 |

진단은 소스 위치나 필드 포인터를 포함합니다. 후속 오류를 해석하기 전에 가장 이른 원본 오류를 고치세요. 컴파일 성공은 계약 검증이며 외형과 동작은 렌더링·재생으로 판단합니다.

이 레퍼런스의 `ashfox` 코드 블록은 완전한 실행 파일입니다. `text` 블록은 주변 계약이 필요한 조각이나 문법 개요입니다. 문서 테스트는 완전한 예제를 컴파일·빌드·검증합니다. CLI 실패는 [문제 해결](../guides/troubleshooting.md)을 참고하세요.

## 타입이 지정된 설계 필드

먼저 `ashfox docs schema --card <kind>`를 실행합니다. `ashfox docs schema --json`으로
단위와 등록된 선언 목록을 확인하고, `ashfox docs schema ambience_preset --json`으로
전체 모듈 예제를 확인합니다. JavaScript에서는 `@ashfox/cli`의 `describeLanguage`를
가져와 버전 1 레지스트리를 읽습니다. 타입 열에는 단위, 범위, 선택지와 레코드 참조가 표시됩니다.

월드의 환경음 프리셋(`ambience_preset`)은 `layers`에 나열된 순서대로 음향 레이어를 섞습니다.
각 `ambience_layer`는 가져온 소리(`sound`)의 선형 게인(`gain`), 안쪽과 바깥쪽 반경(`radius`, 미터 단위),
활성 시간대(`stages`), 비와 바람의 영향(`weather`)을 지정합니다.
`interval`은 재생 사이의 최소·최대 지연 시간이며, 생략하면 소리를 반복 재생합니다.

모델과 구조물은 `asset_traits`로 배치 조건을 선언합니다. `tags`와 `activities`에는 각각 에셋 선택과
활동에 사용할 태그를 자유롭게 지정할 수 있습니다. `mount`는 부착 조건, `collision`은 배치 시 충돌 유형,
`join`은 허용하는 연결 방식을 지정합니다. `access`에는 접근할 수 있도록 비워 둘 방향을 나열하고,
`clearance`에는 확보할 여유 공간을 미터 단위로 입력합니다.

구조물과 월드는 `std/world/surface/structure`를 통해 기본 `block` 레코드를 불러옵니다.
이 레코드를 내보내는 모듈은 `ashfox library std list structure/block`으로 확인할 수 있습니다.

`dressing_item`의 `role`에는 식재 역할이나 실측한 가구 배치 슬롯을 지정합니다.
가구를 배치할 때는 `asset_query`의 `all`, `any`, `none`으로 가져온 에셋의 태그를 검사합니다.
`arrangement`의 `anchor`로 기준 가구를 선택하고 `items`에는 주변 가구의 상대 위치와 방향을 지정합니다.
`asset_traits`의 `contact`는 배치된 모델의 접촉 재질을 나타냅니다.

<!-- ashfox:schema:start -->

### `activity_period`

Hours

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `from` | `{"kind":"number","integer":true,"unit":"hour","min":0,"max":23}` | false | — | First active hour. |
| `to` | `{"kind":"number","integer":true,"unit":"hour","min":0,"max":24}` | false | — | Exclusive end hour. |
| `activity` | `{"kind":"tag"}` | false | — | Activity offered by the destination. |

### `ambience_layer`

Spatial sound

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `sound` | `{"kind":"ref","target":"export"}` | false | — | Imported voice. |
| `gain` | `{"kind":"number","unit":"none","min":5e-324,"max":1}` | false | — | Linear gain. |
| `radius` | `{"kind":"vec2","unit":"none"}` | false | — | Inner and outer radii in metres. |
| `stages` | `{"kind":"list","of":{"kind":"enum","values":["dawn","noon","golden_hour","night","day","dusk"]},"maxItems":6}` | false | — | Active time stages. |
| `weather` | `{"kind":"vec2","unit":"none"}` | true | `[0,0]` | Rain and wind coupling. |
| `interval` | `{"kind":"vec2","unit":"second"}` | true | — | Minimum and maximum delays. Omit to loop. |

### `ambience_preset`

Layer mix

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `layers` | `{"kind":"list","of":{"kind":"record","schema":"ambience_layer"},"maxItems":64}` | false | — | Ordered sound layers. |

### `ambience_query`

Environment tags

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `all` | `{"kind":"list","of":{"kind":"tag"},"maxItems":128}` | true | `[]` | Require every tag. |
| `any` | `{"kind":"list","of":{"kind":"tag"},"maxItems":128}` | true | `[]` | Require at least one listed tag. |
| `none` | `{"kind":"list","of":{"kind":"tag"},"maxItems":128}` | true | `[]` | Exclude these tags. |

### `ambience_rule`

Preset trigger

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `when` | `{"kind":"record","schema":"ambience_when"}` | false | — | Bed selection. |
| `preset` | `{"kind":"asset"}` | false | — | Local or qualified ambience preset. |
| `stages` | `{"kind":"list","of":{"kind":"enum","values":["dawn","noon","golden_hour","night","day","dusk"]},"maxItems":6}` | true | — | Active time stages. |

### `ambience_rules`

Rule priority

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `rules` | `{"kind":"list","of":{"kind":"asset"},"maxItems":256}` | false | — | Rules applied in declaration order. |

### `ambience_when`

Sound bed filter

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `biome` | `{"kind":"record","schema":"ambience_query"}` | true | — | Biome tags. |
| `settlement` | `{"kind":"record","schema":"ambience_query"}` | true | — | Settlement regime tags. |
| `weather` | `{"kind":"record","schema":"ambience_query"}` | true | — | Weather profile tags. |

### `ambient_effect`

Timed particles

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `initial_speed` | `{"kind":"number","unit":"none"}` | true | `0` | Initial vertical velocity in metres per second. |
| `spread` | `{"kind":"number","unit":"none","min":0}` | true | `0` | Horizontal spread speed. |
| `condition` | `{"kind":"tag"}` | true | — | Weather condition for local emitters. |
| `height` | `{"kind":"number","unit":"none","min":0}` | false | — | Height of the emission band in metres. |
| `surface` | `{"kind":"bool"}` | true | `false` | Emit at the terrain surface. |
| `spawn_rate` | `{"kind":"number","unit":"none","min":5e-324}` | false | — | Particles per second. |
| `lifetime` | `{"kind":"number","unit":"none","min":5e-324}` | false | — | Particle lifetime in seconds. |
| `size_start` | `{"kind":"number","unit":"none","min":0}` | false | — | Initial size. |
| `size_end` | `{"kind":"number","unit":"none","min":0}` | false | — | Final size. |
| `color_start` | `{"kind":"color"}` | false | — | Initial colour. |
| `color_end` | `{"kind":"color"}` | false | — | Final colour. |
| `alpha_start` | `{"kind":"number","unit":"none","min":0,"max":1}` | false | — | Initial opacity. |
| `alpha_end` | `{"kind":"number","unit":"none","min":0,"max":1}` | false | — | Final opacity. |
| `blend` | `{"kind":"enum","values":["additive","alpha"]}` | false | — | Blend mode. |
| `buoyancy` | `{"kind":"number","unit":"none"}` | false | — | Vertical acceleration. |
| `drag` | `{"kind":"number","unit":"none","min":0}` | false | — | Drag. |
| `wind_coupling` | `{"kind":"number","unit":"none","min":0}` | false | — | Wind response. |
| `curl_strength` | `{"kind":"number","unit":"none","min":0}` | false | — | Turbulence. |
| `lit` | `{"kind":"bool"}` | false | — | Receive scene lighting. |
| `emissive_gain` | `{"kind":"number","unit":"none","min":0}` | false | — | Emissive gain. |
| `soft_fade` | `{"kind":"number","unit":"none","min":0}` | false | — | Soft depth range. |
| `stages` | `{"kind":"list","of":{"kind":"enum","values":["dawn","noon","golden_hour","night","day","dusk"]},"maxItems":4}` | false | — | Active time stages. |
| `sprite` | `{"kind":"enum","values":["puff","voxel_cube","cross_card","shard"]}` | false | — | Particle shape. |
| `requires_radius` | `{"kind":"bool"}` | true | `false` | Use a point source with a radius. |
| `attach_light` | `{"kind":"bool"}` | true | `false` | Use the light at the attachment. |

### `animal`

Herd

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `model` | `{"kind":"asset"}` | false | — | Animated model. |
| `habitat` | `{"kind":"tag"}` | false | — | Yard class or crop. |
| `feed` | `{"kind":"tag"}` | true | `"graze"` | Feeding animation clip. |
| `scale` | `{"kind":"number","unit":"none","min":0.01,"max":100}` | true | `1` | Model scale. |
| `herd` | `{"kind":"number","integer":true,"unit":"none","min":1,"max":256}` | false | — | Animals per group. |
| `dwell` | `{"kind":"number","integer":true,"unit":"none","min":1,"max":256}` | false | — | Minimum feeding time in seconds. |
| `speed` | `{"kind":"number","unit":"none","min":0.01,"max":50}` | false | — | Walking metres per second. |
| `daylight` | `{"kind":"bool"}` | true | `false` | Active only during daylight. |
| `share` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | `1` | Fraction of matching sites. |
| `flight_clearance` | `{"kind":"expression"}` | true | — | Present only for a flyer: height above the highest obstacle on its way, a positive length in b or m. |

### `arrangement`

Grouped assets

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `anchor` | `{"kind":"record","schema":"arrangement_anchor"}` | false | — | Central asset. |
| `items` | `{"kind":"list","of":{"kind":"record","schema":"arrangement_item"},"maxItems":64}` | false | — | Relative placements. |

### `arrangement_anchor`

Center furniture

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `query` | `{"kind":"record","schema":"asset_query"}` | false | — | Furniture selector. |

### `arrangement_item`

Relative placement

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `query` | `{"kind":"record","schema":"asset_query"}` | false | — | Furniture selector. |
| `count` | `{"kind":"vec2","unit":"none"}` | true | — | Inclusive count range. |
| `density` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | — | Placements per interior square block. |
| `at` | `{"kind":"enum","values":["around","on_top","beside","under","along_wall","above","in_opening"]}` | false | — | Relative placement. |
| `facing` | `{"kind":"enum","values":["anchor","outward","parallel"]}` | true | — | Orientation relative to the anchor. |

### `asset_query`

Match imported assets.

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `all` | `{"kind":"list","of":{"kind":"tag"},"maxItems":128}` | true | `[]` | Require every tag. |
| `any` | `{"kind":"list","of":{"kind":"tag"},"maxItems":128}` | true | `[]` | Require at least one listed tag. |
| `none` | `{"kind":"list","of":{"kind":"tag"},"maxItems":128}` | true | `[]` | Exclude these tags. |

### `asset_ref`

Imported asset

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `source` | `{"kind":"ref","target":"import"}` | false | — | Local import alias for the asset source. |

### `asset_traits`

Placement facts declared on a model or structure.

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `tags` | `{"kind":"list","of":{"kind":"tag"},"maxItems":128}` | true | `[]` | Open selection tags. |
| `contact` | `{"kind":"enum","values":["foliage","glass","metal","stone","wood"]}` | true | — | Contact material of the placed model. |
| `face` | `{"kind":"bool"}` | true | — | Require visible eyes on a model even for a non-creature profile. |
| `exhaust` | `{"kind":"bool"}` | true | — | A source that needs open air or a whole chimney above it. |
| `mount` | `{"kind":"enum","values":["ground","wall","ceiling","surface","span"]}` | true | `"ground"` | Attachment constraint. |
| `collision` | `{"kind":"enum","values":["solid","walkable","flat","overhang","none"]}` | true | `"solid"` | Placement collision class. |
| `access` | `{"kind":"list","of":{"kind":"enum","values":["north","south","east","west"]},"maxItems":4}` | true | `[]` | Sides to keep reachable. |
| `clearance` | `{"kind":"number","unit":"metre","min":0}` | true | `0` | Free space in metres. |
| `join` | `{"kind":"enum","values":["none","run","corner"]}` | true | `"none"` | Permitted joining mode. |
| `activities` | `{"kind":"list","of":{"kind":"tag"},"maxItems":128}` | true | `[]` | Open activity tags. |

### `audio_rule`

rule name { } in an export audio.

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `preset` | `{"kind":"ref","target":"export"}` | false | — | A design : ambience_preset. |
| `near_water` | `{"kind":"number","unit":"metre","min":0,"max":256}` | true | — | Only within this distance of water. |
| `above` | `{"kind":"number","unit":"metre","min":-1024,"max":1024}` | true | — | Only at this height above sea level or higher. |
| `below` | `{"kind":"number","unit":"metre","min":-1024,"max":1024}` | true | — | Only lower than this height above sea level. |
| `stages` | `{"kind":"list","of":{"kind":"enum","values":["dawn","noon","golden_hour","night","day","dusk"]},"maxItems":6}` | true | — | Only at these times of day. |
| `space` | `{"kind":"enum","values":["inside","outside"]}` | true | — | Only inside buildings, or only outside them. |

### `biome`

Terrain cover

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `yard` | `{"kind":"record","schema":"yard_band"}` | true | — | Include tree weights in yards within this elevation band. |
| `tags` | `{"kind":"list","of":{"kind":"tag"},"maxItems":128}` | true | — | Biome traits. |
| `strata` | `{"kind":"list","of":{"kind":"asset"},"minItems":1,"maxItems":2}` | true | — | Rock surfaces from shallow to deep. |
| `flora` | `{"kind":"list","of":{"kind":"record","schema":"biome_flora"},"maxItems":64}` | true | — | Plant selections. |
| `climate` | `{"kind":"record","schema":"biome_range"}` | true | — | Select land in this temperature and humidity range. |
| `splat` | `{"kind":"enum","values":["rock","frozen","vegetated","sand"]}` | true | — | Terrain blend channel. |
| `overlay` | `{"kind":"asset"}` | true | — | Shared priority rules. |
| `surfaces` | `{"kind":"list","of":{"kind":"record","schema":"terrain_rule"},"minItems":1,"maxItems":64}` | false | — | End with an unconditional surface. |
| `base` | `{"kind":"asset"}` | true | — | Coarse terrain surface. |
| `slot` | `{"kind":"asset"}` | true | — | Variant atlas slot for the base material. |
| `horizon` | `{"kind":"color"}` | false | — | Far terrain colour. |

### `biome_flora`

Dry ground cover

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `query` | `{"kind":"record","schema":"asset_query"}` | false | — | Plant tags. |
| `density` | `{"kind":"number","unit":"none","min":0,"max":1}` | false | — | Coverage fraction. |

### `biome_range`

Inclusive climate bounds

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `temperature` | `{"kind":"vec2","unit":"none"}` | false | — | Temperature interval. |
| `humidity` | `{"kind":"vec2","unit":"none"}` | false | — | Moisture interval. |

### `block`

Surface and Java ID

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `palette_key` | `{"kind":"tag"}` | true | — | Source palette identifier when different from the design name. |
| `form` | `{"kind":"enum","values":["full","stair","slab","fence","wall","pane","door","trapdoor","post","panel","sheet","foliage","boxes"]}` | false | — | Geometry mechanism. |
| `surface` | `{"kind":"tag"}` | false | — | Default surface. |
| `top` | `{"kind":"tag"}` | true | — | Upper surface. |
| `bottom` | `{"kind":"tag"}` | true | — | Lower surface. |
| `front` | `{"kind":"tag"}` | true | — | Facing surface. |
| `lit_front` | `{"kind":"tag"}` | true | — | Lit front surface. |
| `panel` | `{"kind":"tag"}` | true | — | Door panel. |
| `window` | `{"kind":"tag"}` | true | — | Door inset. |
| `handle` | `{"kind":"tag"}` | true | — | Door handle. |
| `trim` | `{"kind":"tag"}` | true | — | Door frame. |
| `corbel` | `{"kind":"tag"}` | true | — | Stair used for corbels and arches. |
| `backing` | `{"kind":"tag"}` | true | — | Full block supporting a stair. |
| `boxes` | `{"kind":"list","of":{"kind":"record","schema":"block_box"},"maxItems":64}` | true | `[]` | Ordered local prisms. |
| `alternate_boxes` | `{"kind":"list","of":{"kind":"record","schema":"block_box"},"maxItems":64}` | true | `[]` | Ordered local prisms. |
| `alternate` | `{"kind":"enum","values":["hanging","head"]}` | true | — | State selecting alternate prisms. |
| `layer` | `{"kind":"enum","values":["opaque","cutout","emissive"]}` | true | `"opaque"` | Render pass. |
| `emissive` | `{"kind":"record","schema":"emission"}` | true | — | Emission record { intensity, color, radius }. |
| `interact` | `{"kind":"enum","values":["door","chest","furnace","repair","sleep","workstation"]}` | true | — | Interaction. |
| `pillar` | `{"kind":"bool"}` | true | `false` | Orient end faces along the state axis. |
| `walkable` | `{"kind":"bool"}` | true | — | Supports standing. |
| `passable` | `{"kind":"bool"}` | true | `false` | Allows passage. |
| `climbable` | `{"kind":"bool"}` | true | `false` | Allows vertical traversal. |
| `defaults` | `{"kind":"list","of":{"kind":"tag"},"maxItems":64}` | true | `[]` | Placement roles supplied by this block. |
| `tags` | `{"kind":"list","of":{"kind":"tag"},"maxItems":64}` | true | `[]` | Classification tags. |
| `keys` | `{"kind":"list","of":{"kind":"tag"},"maxItems":64}` | true | `[]` | State properties inherited across substitutions. |
| `minecraft` | `{"kind":"string"}` | true | — | Java Edition registry path. |

### `block_box`

Box in 1/16 blocks

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `from` | `{"kind":"vec3","unit":"none"}` | false | — | Minimum corner. |
| `to` | `{"kind":"vec3","unit":"none"}` | false | — | Maximum corner. |
| `surface` | `{"kind":"tag"}` | true | — | Surface override. |
| `trim` | `{"kind":"bool"}` | true | `false` | Use the surrounding trim surface. |
| `role` | `{"kind":"enum","values":["top","bottom","side","front"]}` | true | — | Face material override. |
| `layer` | `{"kind":"enum","values":["opaque","cutout","emissive"]}` | true | — | Render pass. |
| `exclude` | `{"kind":"bool"}` | true | `false` | Exclude this box from its own point light shadow. |
| `skip_mask` | `{"kind":"number","unit":"none","integer":true,"min":0,"max":63}` | true | `0` | Hidden faces. |

### `bridge_profile`

Deck and supports

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `kit` | `{"kind":"asset"}` | false | — | Stamp kit for deck, rails and support pieces. |
| `clearance` | `{"kind":"number","unit":"metre","min":0}` | false | — | Minimum crossing height above water. |
| `rounding` | `{"kind":"number","unit":"metre","min":0}` | true | `0` | Allowance before rounding the deck height up. |
| `thickness` | `{"kind":"number","unit":"metre","min":0.01}` | false | — | Deck collider thickness. |
| `bed_support` | `{"kind":"bool"}` | true | `false` | Extend supports to the river bed. |
| `supports` | `{"kind":"list","of":{"kind":"number","unit":"metre","min":0},"maxItems":32}` | false | — | Increasing span thresholds for adding a bay. |

### `bridge_rule`

Span match

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `profile` | `{"kind":"asset"}` | false | — | Crossing profile reference. |
| `min_span` | `{"kind":"number","unit":"metre","min":0}` | true | — | Inclusive minimum span. |
| `max_span` | `{"kind":"number","unit":"metre","min":0}` | true | — | Inclusive maximum span. |
| `below_clearance` | `{"kind":"number","unit":"metre","min":0}` | true | — | Exclusive channel clearance limit. |

### `bridge_rules`

Crossing order

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `authored` | `{"kind":"asset"}` | true | — | Default for manually specified crossings. |
| `automatic` | `{"kind":"list","of":{"kind":"record","schema":"bridge_rule"},"maxItems":64}` | false | — | First matching rule wins. End with an unconditional profile. |

### `building_site`

Lot preferences

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `districts` | `{"kind":"list","of":{"kind":"enum","values":["citadel_acropolis","civic_plaza","market_ward","artisan_residential","shoreline","rural_homestead","outskirts_farmland"]},"maxItems":32}` | false | — | Districts in preference order. |
| `infill` | `{"kind":"bool"}` | true | `false` | Repeat on vacant lots. |
| `party_wall` | `{"kind":"bool"}` | true | `false` | Allow shared side walls. |
| `side_yard_m` | `{"kind":"number","unit":"none","min":0,"max":2}` | false | — | Side clearance in metres. |
| `back_yard_m` | `{"kind":"number","unit":"none","min":0,"max":96}` | false | — | Rear clearance in metres. |
| `setback_m` | `{"kind":"number","unit":"none","min":0,"max":96}` | false | — | Front clearance in metres. |
| `plaza_rank` | `{"kind":"number","unit":"none","min":0,"integer":true}` | true | — | Lower ranks get plaza frontage first. |
| `yard` | `{"kind":"enum","values":["cottage","shopfront","forge","inn","farm","civic","none"]}` | false | — | Yard dressing kit. |

### `building_sound`

Building audio

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `query` | `{"kind":"record","schema":"asset_query"}` | false | — | Building tag query. |
| `preset` | `{"kind":"tag"}` | false | — | Sound preset label. |
| `exclusive` | `{"kind":"bool"}` | true | `false` | Suppress light sounds. |

### `camera`

camera { } in a preview: at most one, not with camera = top.

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `preset` | `{"kind":"tag"}` | true | — | A camera preset by its name, such as natural_eye. |
| `fov` | `{"kind":"number","unit":"plain"}` | true | — | Field of view in degrees, 15 to 110. |
| `focus` | `{"kind":"enum","values":["auto_center","subject","distance"]}` | true | — | What the lens focuses on. |
| `distance` | `{"kind":"number","unit":"plain"}` | true | — | Focus distance. |
| `ev_compensation` | `{"kind":"number","unit":"plain"}` | true | — | Exposure in stops above or below the look. |

### `camera_preset`

View

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `fov` | `{"kind":"number","unit":"ratio"}` | false | — | Fov. |
| `focus` | `{"kind":"enum","values":["auto_center","subject","distance"]}` | false | — | Focus. |
| `distance` | `{"kind":"number","unit":"ratio"}` | false | — | Distance. |
| `ev_compensation` | `{"kind":"number","unit":"ratio"}` | false | — | Ev compensation. |

### `cave_profile`

Vault and lights

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `primary` | `{"kind":"bool"}` | true | `false` | Use for caves without a profile. |
| `height` | `{"kind":"number","unit":"metre","min":0.01}` | false | — | Default crown height. |
| `height_range` | `{"kind":"vec2","unit":"metre"}` | true | — | Inclusive permitted crown heights for passages and branches. |
| `radius_range` | `{"kind":"vec2","unit":"metre"}` | true | — | Inclusive permitted radii for passages and branches. |
| `lining` | `{"kind":"asset"}` | false | — | Vault ceiling detail surface. |
| `light_surface` | `{"kind":"asset"}` | false | — | Suspended light surface. |
| `shape` | `{"kind":"enum","values":["bank","haunch","arch"]}` | false | — | Vault contour. |
| `roughness` | `{"kind":"number","unit":"metre","min":0}` | true | `0` | Ceiling relief amplitude. |
| `spring` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | `0.35` | Arch spring height fraction. |
| `lighting` | `{"kind":"enum","values":["torch","lantern","crystal","strip","none"]}` | false | — | Default light source. |

### `climate_profile`

Terrain choices

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `label` | `{"kind":"tag"}` | false | — | Region climate name. |
| `temperature` | `{"kind":"number","unit":"none"}` | false | — | Base temperature. |
| `humidity` | `{"kind":"number","unit":"none"}` | false | — | Base humidity. |
| `submerged` | `{"kind":"asset"}` | false | — | Submerged ground. |
| `channel` | `{"kind":"asset"}` | false | — | River channels. |
| `exposed` | `{"kind":"asset"}` | false | — | Exposed substrate. |
| `shore` | `{"kind":"asset"}` | true | — | Low shoreline. |
| `frozen_cover` | `{"kind":"asset"}` | true | — | Frozen high ground. |
| `snow_line` | `{"kind":"vec2","unit":"none"}` | true | — | Normal and cold snow lines. |
| `cover` | `{"kind":"list","of":{"kind":"record","schema":"climate_rule"},"minItems":1,"maxItems":64}` | false | — | Ordered choices ending with an unconditional biome. |

### `climate_rule`

First matching ground cover

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `biome` | `{"kind":"asset"}` | false | — | Biome reference. |
| `temperature_below` | `{"kind":"number","unit":"none"}` | true | — | Exclusive upper temperature bound. |
| `sediment_max` | `{"kind":"number","unit":"none"}` | true | — | Maximum sediment. |
| `sediment_above` | `{"kind":"number","unit":"none"}` | true | — | Exclusive lower sediment bound. |
| `fertility_above` | `{"kind":"number","unit":"none"}` | true | — | Exclusive lower moisture bound after sediment enrichment. |

### `decoration`

decoration { } in an export surface: small detail.

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `use` | `{"kind":"ref","target":"export"}` | false | — | A prop with a model file: small detail on one cell that blocks nothing. Large, solid or moving things go through populate. |
| `density` | `{"kind":"number","unit":"plain","min":0,"max":1}` | false | — | Share of the free cells of the surface that carry one. |

### `dressing_budget`

Site limits

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `per_site` | `{"kind":"number","integer":true,"unit":"none","min":1,"max":1024}` | false | — | Maximum number of props. |

### `dressing_item`

Fixture request

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `role` | `{"kind":"tag"}` | true | — | Planting role or measured furniture slot. |
| `asset` | `{"kind":"asset"}` | true | — | Fixture reference. |
| `query` | `{"kind":"record","schema":"asset_query"}` | true | — | Match candidate tags. |
| `at` | `{"kind":"enum","values":["door","front","side","back","yard","wall","corner","sign","post","eave","seam","boundary","gate","edge","crossing","cable","row","center","junction","verge","ring","pole","stock","grove","hedgerow","shrub","midpoint","parking"]}` | false | — | Placement anchor. |
| `alternatives` | `{"kind":"list","of":{"kind":"enum","values":["door","front","side","back","yard","wall","corner","sign","post","eave","seam","boundary","gate","edge","crossing","cable","row","center","junction","verge","ring","pole","stock","grove","hedgerow","shrub","midpoint","parking"]},"maxItems":8}` | true | `[]` | Fallback anchors in order. |
| `mount` | `{"kind":"enum","values":["ground","wall","span"]}` | true | — | Support mechanism. |
| `spacing` | `{"kind":"number","unit":"metre","min":0.01}` | true | — | Repeat distance. |
| `chance` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | — | Probability of a request. |
| `count` | `{"kind":"vec2","unit":"none"}` | true | — | Minimum and maximum repeats. |
| `blind` | `{"kind":"bool"}` | true | — | Requires uninterrupted wall. |
| `unlit` | `{"kind":"bool"}` | true | — | Only place if no light hangs here. |
| `reach` | `{"kind":"number","unit":"metre","min":0.01}` | true | — | Maximum span. |

### `dressing_kit`

Items and limits

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `zone` | `{"kind":"enum","values":["yard","wall_base","street","overhead","enclosure","kerb","field","roof","plaza"]}` | false | — | Measured zone. |
| `crop` | `{"kind":"tag"}` | true | — | Field rotation role. |
| `when` | `{"kind":"record","schema":"dressing_when"}` | true | — | Site filter. |
| `items` | `{"kind":"list","of":{"kind":"record","schema":"dressing_item"},"maxItems":128}` | false | — | Requests in priority order. |
| `budget` | `{"kind":"record","schema":"dressing_budget"}` | true | — | Placement budget. |

### `dressing_theme`

Ordered kits

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `kits` | `{"kind":"list","of":{"kind":"asset"},"maxItems":256}` | false | — | Kits active in this theme. |

### `dressing_when`

Site filters

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `tags` | `{"kind":"record","schema":"asset_query"}` | true | — | Match candidate tags. |
| `tier` | `{"kind":"vec2","unit":"none"}` | true | — | Inclusive tier range, starting at one. |

### `emission`

Physical linear emission

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `intensity` | `{"kind":"number","unit":"none","min":0}` | false | — | Emission intensity in linear scene units. |
| `color` | `{"kind":"vec3","unit":"none","min":0}` | false | — | Linear nonnegative RGB emission colour. |
| `radius` | `{"kind":"number","unit":"metre","min":0}` | false | — | Emission radius in metres. |

### `export_actor`

export actor name = "./bird.ashfox"; or export design name : resident|vehicle|animal { model = import alias; ... }. Moving thing for populate.use; a design adds behaviour, and flight_clearance = 4b; (b or m) makes it fly.

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |

### `export_audio`

export audio name { rule name { preset = alias.name; near_water = 12m; } }. Ambient sound for world audio: every rule whose facts all hold plays.

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |

### `export_look`

export look name { preset = sunlit_voxel; ... }. A look block (preset, sun, fog, clouds, weather) for world look.

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |

### `export_prop`

export prop name = "./lamp.ashfox";. Still object for populate.use.

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |

### `export_structure`

export structure name = "./house.ashfox";. Building for place.use. Its doors become the entrances.

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |

### `export_surface`

Ground of a terrain or paving of path.surface and plaza.surface: one material, or a mix.

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `patch` | `{"kind":"number","integer":true,"unit":"block","min":1,"max":64}` | true | `"3b"` | Size of the noise patches in whole blocks. |

### `export_terrain`

Heights, sea level, landforms, and ground surfaces for terrain.preset.

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `base` | `{"kind":"number","unit":"metre","min":-1024,"max":1024}` | false | — | Ground height before relief and landforms. |
| `relief` | `{"kind":"number","unit":"metre","min":0,"max":512}` | false | — | Height of the rolling noise added to the base; 0m is flat. |
| `sea` | `{"kind":"number","unit":"metre","min":-1024,"max":1024}` | false | — | Sea level; ground below it is under water. |
| `max_slope` | `{"kind":"number","integer":true,"unit":"plain","min":0,"max":64}` | true | `"2"` | Largest step to a neighbour cell, in half blocks, that still takes a building. |
| `top` | `{"kind":"ref","target":"export"}` | false | — | Surface of the ground where no other role applies. |
| `soil` | `{"kind":"ref","target":"export"}` | true | `"top"` | Surface below the skin, down to soil_depth. When written, needs soil_depth. |
| `rock` | `{"kind":"ref","target":"export"}` | true | `"top"` | Surface of steep cells, and of the ground below soil_depth. When written, needs rock_slope and soil_depth. |
| `shore` | `{"kind":"ref","target":"export"}` | true | `"top"` | Surface of dry cells within shore_width of water. When written, needs shore_width. |
| `bed` | `{"kind":"ref","target":"export"}` | true | `"top"` | Surface of the ground under water. |
| `soil_depth` | `{"kind":"number","unit":"block","min":0,"max":64}` | true | — | Depth of the soil under the skin. |
| `rock_slope` | `{"kind":"number","unit":"plain","min":0,"max":64}` | true | — | Rise over run from which a dry cell is steep; 1 is 45 degrees. |
| `shore_width` | `{"kind":"number","unit":"block","min":0,"max":64}` | true | — | Width of the shore from the water, in whole blocks. |

### `fixture_light`

Lamp origin in metres and output

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `colors` | `{"kind":"list","of":{"kind":"color"},"maxItems":16}` | false | — | Palette per placement. |
| `radius` | `{"kind":"number","unit":"none","min":5e-324}` | false | — | Falloff radius. |
| `intensity` | `{"kind":"number","unit":"none","min":5e-324}` | false | — | Light output. |
| `height` | `{"kind":"number","unit":"none","min":5e-324}` | true | — | Height above the base. |
| `reach` | `{"kind":"number","unit":"none"}` | true | — | Reach along the forward axis. |
| `fixture` | `{"kind":"tag"}` | false | — | Registered light fixture. |
| `shadow` | `{"kind":"bool"}` | true | `false` | Cast shadows. |

### `fixture_stop`

Prop activity

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `groups` | `{"kind":"list","of":{"kind":"enum","values":["water","notices","shopping","rest","morning","midday"]},"maxItems":6}` | false | — | Destination groups. |
| `activity` | `{"kind":"tag"}` | false | — | Activity at this stop. |
| `dwell` | `{"kind":"number","unit":"none","min":5e-324}` | false | — | Duration in seconds. |
| `sides` | `{"kind":"list","of":{"kind":"enum","values":["front","left","right","back"]},"maxItems":4}` | false | — | Access sides. |
| `outward` | `{"kind":"bool"}` | true | `false` | Face away from the prop. |

### `flora`

Ground sprite

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `tags` | `{"kind":"list","of":{"kind":"tag"},"maxItems":64}` | false | — | Tags for world queries. |
| `form` | `{"kind":"enum","values":["cross","blades","card_cluster","rosette","pad"]}` | false | — | Card arrangement. |
| `texture` | `{"kind":"asset"}` | false | — | Sprite reference. |
| `upper` | `{"kind":"tag"}` | true | — | Second sprite above the first. |
| `height` | `{"kind":"vec2","unit":"metre"}` | true | — | Height range. |
| `card_width` | `{"kind":"number","unit":"metre","min":0.001}` | true | — | Card width. |
| `blades` | `{"kind":"number","unit":"none","integer":true,"min":1,"max":16}` | true | — | Upright card count. |
| `bend` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | — | Tip deflection. |
| `emissive` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | — | Self illumination. |
| `wind` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | — | Wind response. |
| `tint` | `{"kind":"bool"}` | true | — | Tint by ground colour. |

### `flora_patch`

First matching habitat

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `habitats` | `{"kind":"list","of":{"kind":"tag"},"maxItems":64}` | false | — | Biomes or local habitats. |
| `density` | `{"kind":"number","unit":"none","min":0,"max":1}` | false | — | Coverage. |
| `shade` | `{"kind":"bool"}` | true | — | Require canopy shade. |
| `meadow_lt` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | — | Noise threshold. |
| `meadow_gt` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | — | Noise threshold. |
| `flower_lt` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | — | Noise threshold. |
| `flower_gt` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | — | Noise threshold. |
| `species` | `{"kind":"list","of":{"kind":"record","schema":"flora_share"},"maxItems":64}` | false | — | Plant weights. |

### `flora_share`

Relative weight

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `plant` | `{"kind":"asset"}` | false | — | Plant design. |
| `weight` | `{"kind":"number","unit":"none","min":0.001}` | false | — | Positive weight. |

### `furniture_palette`

Interior surfaces

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `wood` | `{"kind":"tag"}` | false | — | Primary wood. |
| `dark_wood` | `{"kind":"tag"}` | false | — | Dark wood. |
| `trim` | `{"kind":"tag"}` | false | — | Trim. |
| `metal` | `{"kind":"tag"}` | false | — | Hardware. |
| `stone` | `{"kind":"tag"}` | false | — | Stone. |
| `fabric` | `{"kind":"tag"}` | false | — | Fabric. |
| `highlight_tile` | `{"kind":"tag"}` | false | — | Highlights. |
| `art` | `{"kind":"tag"}` | false | — | Wall art. |
| `utility_tag` | `{"kind":"tag"}` | false | — | Semantic tag for wall storage. |
| `display_tile` | `{"kind":"tag"}` | false | — | Shelf ornament. |

### `interior_mood`

Indoor lighting

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `fixture_tint` | `{"kind":"color"}` | false | — | Lamp tint. |
| `strip` | `{"kind":"color"}` | false | — | Strip tint. |
| `fire_tint` | `{"kind":"color"}` | false | — | Ember tint. |
| `ember_core` | `{"kind":"color"}` | false | — | Hot fire_tint tint. |
| `sun_dir` | `{"kind":"vec3","unit":"none"}` | false | — | Default sunlight direction. |
| `intensity` | `{"kind":"number","unit":"none","min":0,"max":1}` | false | — | Shaft brightness. |
| `shaft_length_b` | `{"kind":"number","unit":"none","min":0,"max":96}` | false | — | Shaft length in blocks. |
| `contact_ao` | `{"kind":"number","unit":"none","min":0,"max":1}` | false | — | Contact shadow strength. |

### `interior_profile`

Interior profile

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `layer` | `{"kind":"enum","values":["floor_pattern","baseboard","wainscot","molding","ceiling","truss","partition","alcove","railing","drapery"]}` | false | — | Layer this profile can fill. |
| `parts` | `{"kind":"list","of":{"kind":"record","schema":"profile_part"},"maxItems":64}` | true | `[]` | Boxes in the frame of the layer. |
| `corners` | `{"kind":"list","of":{"kind":"record","schema":"profile_part"},"maxItems":8}` | true | `[]` | Boxes at each room corner. |
| `shallow` | `{"kind":"list","of":{"kind":"record","schema":"profile_part"},"maxItems":16}` | true | `[]` | Alcove boxes where the wall is too thin to carve. |
| `depth` | `{"kind":"vec2","unit":"none"}` | true | — | Depth range of a shallow alcove. |
| `sill` | `{"kind":"number","unit":"none","min":0,"max":32}` | true | `0` | Default lift of a shallow alcove. |
| `form` | `{"kind":"enum","values":["curtain","slits","panel","pennant","strands","chain","cable","pipe"]}` | true | — | Hanging geometry of a drapery. |
| `accent` | `{"kind":"enum","values":["primary","alternate","edge","wall","plinth","ceiling","timber","metal","stone","fabric","highlight","trim","glazing","pane","foliage","pipe"]}` | true | — | Second surface role of a drapery. |
| `surface` | `{"kind":"enum","values":["primary","alternate","edge","wall","plinth","ceiling","timber","metal","stone","fabric","highlight","trim","glazing","pane","foliage","pipe"]}` | true | — | Surface role of a drapery. |
| `open` | `{"kind":"bool"}` | true | `false` | The ceiling shows the slab above and the truss of the style. |
| `block` | `{"kind":"tag"}` | true | — | Block default role for block exports. |
| `audio` | `{"kind":"record","schema":"vignette_audio"}` | true | — | Sound at the profile. |

### `landform`

landform name { } in an export terrain.

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `kind` | `{"kind":"enum","values":["basin","ridge"]}` | false | — | A basin lowers the ground, a ridge raises it. |
| `at` | `{"kind":"vec2","unit":"metre","min":-32768,"max":32768}` | false | — | Centre (x, z) from the terrain centre. |
| `radius` | `{"kind":"number","unit":"metre","min":0,"max":32768}` | false | — | Distance at which the landform fades out. |
| `delta` | `{"kind":"number","unit":"metre","min":0,"max":1024}` | false | — | Depth of a basin or height of a ridge. |
| `retain_water` | `{"kind":"enum","values":["true","false"]}` | true | `"true"` | Of a basin: false lets its water out, so no lake stands in it above sea level. |

### `layer`

layer name { } in an export surface: one material.

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `block` | `{"kind":"ref","target":"export"}` | false | — | A surface, or a form = full block. |
| `weight` | `{"kind":"number","unit":"plain","min":0,"max":1000}` | false | — | Relative share in the middle of a paving and on the ground; some layer must be above 0. |
| `edge` | `{"kind":"number","unit":"plain","min":0,"max":1000}` | true | — | Relative share at the border, the weight when left out; some layer must be above 0. |

### `leaf_cluster`

Species leaf cluster maps

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `size` | `{"kind":"number","unit":"texel","min":1,"max":512,"integer":true}` | false | — | Texels per block edge. |
| `seed` | `{"kind":"number","unit":"none","min":0,"max":2147483647,"integer":true}` | false | — | Repeatable pattern seed (procedural). |
| `shape` | `{"kind":"enum","values":["lobed","ovate","needle","frond","lanceolate","blossom","palmate","cordate","scale","bipinnate","fan","vine"]}` | false | — | Botanical cluster silhouette. |
| `accent` | `{"kind":"enum","values":["none","berry","snow"]}` | true | `"none"` | Optional cluster accent. |
| `accent_ramp` | `{"kind":"list","of":{"kind":"color"},"maxItems":4}` | true | `[]` | Optional accent colours. |
| `twig_color` | `{"kind":"color"}` | true | — | Optional interior shoot and petiole colour. |
| `density` | `{"kind":"number","unit":"none","min":0.3,"max":1,"integer":false}` | true | `0.72` | Target interior foliage coverage. |
| `leaf_scale` | `{"kind":"number","unit":"none","min":0.4,"max":2,"integer":false}` | true | `1` | Relative leaf blade size. |
| `ramp` | `{"kind":"list","of":{"kind":"color"},"maxItems":16}` | false | — | Shadow to highlight colours (procedural). |
| `roughness` | `{"kind":"record","schema":"texture_roughness"}` | false | — | Roughness parameters (procedural). |
| `relief` | `{"kind":"number","unit":"none","min":0.0001,"max":0.05,"integer":false}` | true | `0.02` | Relief in metres. |
| `metallic` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | true | `0` | Metal fraction. |
| `translucency` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | false | — | Transmitted light fraction. |

### `look_preset`

Look

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `implicit` | `{"kind":"bool"}` | true | `false` | Select this standard record when look is omitted. |
| `zenith` | `{"kind":"color"}` | false | — | Zenith. |
| `horizon` | `{"kind":"color"}` | false | — | Horizon. |
| `sun_halo` | `{"kind":"color"}` | false | — | Sun halo. |
| `horizon_glow` | `{"kind":"number","unit":"ratio"}` | false | — | Horizon glow. |
| `alpenglow` | `{"kind":"number","unit":"ratio"}` | false | — | Alpenglow. |
| `mie_halo` | `{"kind":"number","unit":"ratio"}` | false | — | Mie halo. |
| `sun_key_r` | `{"kind":"number","unit":"ratio"}` | false | — | Sun key r. |
| `sun_key_g` | `{"kind":"number","unit":"ratio"}` | false | — | Sun key g. |
| `sun_key_b` | `{"kind":"number","unit":"ratio"}` | false | — | Sun key b. |
| `sun_elevation` | `{"kind":"number","unit":"degree"}` | false | — | Sun elevation. |
| `sun_azimuth` | `{"kind":"number","unit":"degree"}` | false | — | Sun azimuth. |
| `sky_bounce_r` | `{"kind":"number","unit":"ratio"}` | false | — | Sky bounce r. |
| `sky_bounce_g` | `{"kind":"number","unit":"ratio"}` | false | — | Sky bounce g. |
| `sky_bounce_b` | `{"kind":"number","unit":"ratio"}` | false | — | Sky bounce b. |
| `ground_bounce` | `{"kind":"color"}` | false | — | Ground bounce. |
| `ambient_r` | `{"kind":"number","unit":"ratio"}` | false | — | Ambient r. |
| `ambient_g` | `{"kind":"number","unit":"ratio"}` | false | — | Ambient g. |
| `ambient_b` | `{"kind":"number","unit":"ratio"}` | false | — | Ambient b. |
| `fog_color` | `{"kind":"color"}` | false | — | Fog color. |
| `fog_density` | `{"kind":"number","unit":"ratio","min":0}` | false | — | Fog density. |
| `fog_height_falloff` | `{"kind":"number","unit":"ratio","min":0}` | false | — | Fog height falloff. |
| `cloud_altitude` | `{"kind":"number","unit":"none","integer":true,"min":0}` | false | — | Cloud altitude. |
| `cloud_coverage` | `{"kind":"number","unit":"ratio","min":0,"max":1}` | false | — | Cloud coverage. |
| `cloud_density` | `{"kind":"number","unit":"ratio","min":0}` | true | `1` | Cloud optical density. |
| `cloud_contrast` | `{"kind":"number","unit":"ratio","min":0}` | true | `1` | Cloud luminance contrast. |
| `weather_rain` | `{"kind":"number","unit":"ratio","min":0,"max":1}` | true | `0` | Initial precipitation intensity. |
| `weather_wetness` | `{"kind":"number","unit":"ratio","min":0,"max":1}` | true | `0` | Initial surface wetness. |
| `weather_puddle_level` | `{"kind":"number","unit":"ratio","min":0,"max":1}` | true | `0` | Initial standing puddle level. |
| `weather_ripple_rate` | `{"kind":"number","unit":"ratio","min":0}` | true | `0` | Surface rain ripple frequency in Hz. |
| `exposure_ev` | `{"kind":"number","unit":"ratio"}` | false | — | Exposure ev. |
| `grade_saturation` | `{"kind":"number","unit":"ratio","min":0,"max":2}` | true | `1` | Display chroma multiplier in [0, 2]. |
| `grade_shadow_fade` | `{"kind":"number","unit":"ratio","min":0,"max":1}` | true | `0` | Low-luminance chroma fade toward charcoal in [0, 1]. |
| `grade_highlight_fade` | `{"kind":"number","unit":"ratio","min":0,"max":1}` | true | `0` | Bright-shoulder chroma neutralization in [0, 1]. |
| `grade_contrast` | `{"kind":"number","unit":"ratio","min":0.5,"max":2}` | true | `1` | Black- and white-preserving midtone contrast in [0.5, 2]. |
| `block_light` | `{"kind":"color"}` | false | — | Block light. |
| `night_emissive_gain` | `{"kind":"number","unit":"ratio","min":0}` | false | — | Night emissive gain. |
| `anchor_stage` | `{"kind":"enum","values":["dawn","noon","golden_hour","night"]}` | false | — | Anchor stage. |

### `natural_family`

Collision group

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `tags` | `{"kind":"list","of":{"kind":"tag"},"maxItems":64}` | false | — | Tags for world queries. |
| `seed_offset` | `{"kind":"number","unit":"none","integer":true,"min":-2147483648,"max":2147483647}` | true | — | Offset the asset hash to preserve authored stamp variation. |
| `form` | `{"kind":"enum","values":["rock","log","shrub"]}` | false | — | Collision class. |
| `variants` | `{"kind":"list","of":{"kind":"tag"},"maxItems":64}` | false | — | Authored design names. |

### `opening_style`

Window dressing

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `plinth_trim` | `{"kind":"bool"}` | true | — | Use the plinth surface for opening trim. |
| `sill_detail` | `{"kind":"bool"}` | true | — | Dress the window ledge. |

### `particle_layout`

Emitter anchors

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `props` | `{"kind":"asset"}` | false | — | Local design with point attachments. |
| `structures` | `{"kind":"asset"}` | false | — | Local design with building attachments. |
| `areas` | `{"kind":"asset"}` | false | — | Local design with regional attachments. |
| `terrain` | `{"kind":"list","of":{"kind":"list","of":{"kind":"tag"},"maxItems":2},"maxItems":128}` | false | — | Pairs of biome and area tags. |
| `dry` | `{"kind":"list","of":{"kind":"tag"},"maxItems":128}` | false | — | Area tags restricted to dry ground. |
| `flowers` | `{"kind":"list","of":{"kind":"tag"},"maxItems":128}` | false | — | Assets that emit petals. |
| `light` | `{"kind":"tag"}` | false | — | Light type that produces smoke. |
| `boosted` | `{"kind":"record","schema":"asset_query"}` | false | — | Building tag query. |
| `rate` | `{"kind":"number","unit":"none","min":5e-324}` | false | — | Multiplier for increased smoke. |

### `path`

A street or track through a zone. Paths with rank central are allowed only in medium or large zones.

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `in` | `{"kind":"ref","target":"local"}` | false | — | Local zone block that contains this path. |
| `rank` | `{"kind":"enum","values":["access","local","central"]}` | false | — | Network tier; central forbids small. |
| `from` | `{"kind":"ref","target":"local"}` | true | — | Optional local path or plaza where this path starts. |
| `to` | `{"kind":"ref","target":"local"}` | true | — | Optional local path or plaza where this path ends. |
| `links` | `{"kind":"list","of":{"kind":"ref","target":"local"},"maxItems":9007199254740991}` | true | `"[]"` | Optional connected paths or plazas, written as [a, b]. |
| `surface` | `{"kind":"ref","target":"export"}` | true | — | Optional pack export defining path paving material. |

### `place`

Buildings on the lots of a zone. A zone that places structures states walk_width and walk_surface. With connect = nearest, every structure in use needs an exterior door. support = water needs connect = none, because nobody walks across bare water.

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `in` | `{"kind":"ref","target":"local"}` | false | — | Local zone block where structures are placed. |
| `use` | `{"kind":"ref","target":"export"}` | false | — | Structure to place, or [a, b, ...] with at least two that alternate in that order. |
| `count` | `{"kind":"number","integer":true,"unit":"plain","min":1,"max":10000}` | false | — | Exact whole number of structures to place, from 1 to 10000. |
| `front` | `{"kind":"ref","target":"local"}` | true | — | Optional local path or plaza that lots should face. |
| `connect` | `{"kind":"enum","values":["nearest","none"]}` | true | `"nearest"` | nearest requires a valid exterior port; none skips connection. |
| `support` | `{"kind":"enum","values":["land","shore","water"]}` | true | `"land"` | land stands on dry ground; shore stands across the bank, entry and approach dry and the rest over water; water stands on the water surface. |

### `plaza`

An open paved square in a zone. Set at and frame together so the plaza origin has an explicit coordinate space.

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `in` | `{"kind":"ref","target":"local"}` | false | — | Local zone block that contains this plaza. |
| `size` | `{"kind":"vec2","unit":"block","min":0,"max":4096}` | false | — | Plaza width and depth (w, d) in blocks or metres. |
| `at` | `{"kind":"vec2","unit":"block","min":-32768,"max":32768}` | true | — | Optional 2D plaza center (x, z) in blocks or metres; requires frame. |
| `frame` | `{"kind":"enum","values":["zone","terrain","world"]}` | true | — | Coordinate space for plaza at. |
| `tolerance` | `{"kind":"number","unit":"block","min":0,"max":4096}` | true | `"0b"` | How far from at the plaza may be moved to fit the ground. When written, needs at and frame. |
| `links` | `{"kind":"list","of":{"kind":"ref","target":"local"},"maxItems":9007199254740991}` | true | `"[]"` | Optional connected paths or plazas, written as [a, b]. |
| `surface` | `{"kind":"ref","target":"export"}` | true | — | Optional pack export defining plaza paving material. |

### `populate`

Props or actors along a path or over a zone. Choose along with exactly one of spacing or count, or in with exactly one of density or count. An actor with flight_clearance flies: leave support out.

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `along` | `{"kind":"ref","target":"local"}` | true | — | Linear target path or plaza; pair with spacing or count. |
| `in` | `{"kind":"ref","target":"local"}` | true | — | Area target zone; pair with density or count. |
| `use` | `{"kind":"ref","target":"export"}` | false | — | Pack prop or actor export to scatter or spawn. |
| `spacing` | `{"kind":"number","unit":"block","min":1,"max":4096}` | true | — | Distance between items in blocks or metres; use only with along. |
| `density` | `{"kind":"number","unit":"plain","min":0,"max":1}` | true | — | Share of area to fill, above 0 up to 1; use only with in. |
| `count` | `{"kind":"number","integer":true,"unit":"plain","min":1,"max":100000}` | true | — | Exact whole number of items, from 1 to 100000. |
| `support` | `{"kind":"enum","values":["land","shore","water"]}` | true | `"land"` | land is dry ground; shore is dry ground beside water; water is the water surface. Leave it out for a flying actor. |

### `preview`

A named camera view. at and target come together and are two different points.

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `camera` | `{"kind":"enum","values":["perspective","top","front","back","left","right"]}` | true | — | Projection: top is a map from above. |
| `at` | `{"kind":"vec3","unit":"block"}` | true | — | Camera point (x, y, z) from the terrain centre, y up. |
| `target` | `{"kind":"vec3","unit":"block"}` | true | — | Point (x, y, z) that the camera looks at. |
| `size` | `{"kind":"vec2","unit":"plain"}` | true | — | Picture (width, height) in pixels, 16 to 2048. |
| `stage` | `{"kind":"enum","values":["dawn","noon","golden_hour","night"]}` | true | — | Time of day. |
| `weather` | `{"kind":"enum","values":["clear","rain","snowstorm","ashfall"]}` | true | — | Replaces that of the look. |
| `rain` | `{"kind":"number","unit":"plain"}` | true | — | Rain, 0 to 1; replaces that of the look. |
| `wetness` | `{"kind":"number","unit":"plain"}` | true | — | Wetness, 0 to 1; replaces that of the look. |
| `look` | `{"kind":"tag"}` | true | — | A look preset such as golden_hour; replaces that of the world. |
| `quality` | `{"kind":"enum","values":["ultra","high","balanced","mobile"]}` | true | — | Quality tier. |
| `background` | `{"kind":"enum","values":["environment","transparent"]}` | true | — | transparent leaves out the sky and keeps its light. |

### `profile_part`

Profile box

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `u` | `{"kind":"vec2","unit":"none"}` | true | `[0,0]` | Ends along the run, in 1/16 block from u_at. |
| `y` | `{"kind":"vec2","unit":"none"}` | true | `[0,0]` | Bottom and top, in 1/16 block from y_at. |
| `v` | `{"kind":"vec2","unit":"none"}` | true | `[0,0]` | Ends across the run, in 1/16 block from v_at. |
| `u_at` | `{"kind":"vec2","unit":"none"}` | true | `[0,0]` | Fraction of the frame length each u end starts at. |
| `y_at` | `{"kind":"vec2","unit":"none"}` | true | `[0,0]` | Fraction of the frame height each y end starts at. |
| `v_at` | `{"kind":"vec2","unit":"none"}` | true | `[0,0]` | Fraction of the frame width each v end starts at. |
| `tile` | `{"kind":"enum","values":["primary","alternate","edge","wall","plinth","ceiling","timber","metal","stone","fabric","highlight","trim","glazing","pane","foliage","pipe"]}` | false | — | Surface role of the room style. |
| `odd_tile` | `{"kind":"enum","values":["primary","alternate","edge","wall","plinth","ceiling","timber","metal","stone","fabric","highlight","trim","glazing","pane","foliage","pipe"]}` | true | — | Surface role on every second cell. |
| `tint` | `{"kind":"color"}` | true | — | Fixed tint. |
| `odd_tint` | `{"kind":"color"}` | true | — | Tint on every second cell. |
| `glow` | `{"kind":"bool"}` | true | `false` | Emit light in the strip color of the room. |
| `lit` | `{"kind":"bool"}` | true | `false` | Draw only when the room has a strip light color. |
| `layer` | `{"kind":"enum","values":["opaque","emissive","translucent","cutout"]}` | true | — | Render pass. |
| `every` | `{"kind":"vec2","unit":"none"}` | true | `[0,0]` | Repeat period along u and v; 0 places once. |
| `start` | `{"kind":"vec2","unit":"none"}` | true | `[0,0]` | First repeat position along u and v. |
| `rise` | `{"kind":"number","unit":"none","min":-96,"max":96}` | true | `0` | Stepped climb across v; negative climbs from the far end. |
| `variant` | `{"kind":"number","unit":"none","min":0,"max":7,"integer":true}` | true | — | Cell variant that draws this box; all. |
| `min` | `{"kind":"vec3","unit":"none"}` | true | `[0,0,0]` | Smallest frame length, height and width. |
| `role` | `{"kind":"enum","values":["trim","overhead","truss","grate","divider","door","rail","inset","recess"]}` | true | — | Collision and clearance role. |
| `shade` | `{"kind":"bool"}` | true | `false` | Take contact shading. |
| `flat` | `{"kind":"bool"}` | true | `false` | Draw only the top and bottom faces of a thin box. |

### `resident`

NPC

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `model` | `{"kind":"asset"}` | false | — | Model reference. |
| `speed` | `{"kind":"number","unit":"none","min":0.01,"max":50}` | true | `1.2` | Walking metres per second. |
| `carry` | `{"kind":"enum","values":["none","night","dusk"]}` | true | `"none"` | Handheld light timing. |
| `trade` | `{"kind":"tag"}` | true | — | Occupation. |
| `tags` | `{"kind":"list","of":{"kind":"tag"},"maxItems":32}` | true | `[]` | Occupational tags. |
| `corridor` | `{"kind":"list","of":{"kind":"enum","values":["dawn","noon","golden_hour","night"]},"minItems":1,"maxItems":4}` | true | — | Active stages on boulevard sidewalks. |
| `schedule` | `{"kind":"list","of":{"kind":"record","schema":"activity_period"},"minItems":1,"maxItems":24}` | true | `[]` | Daily destinations. |
| `yard` | `{"kind":"tag"}` | true | — | Home yard class. |
| `route` | `{"kind":"enum","values":["household","patrol","commute"]}` | true | `"household"` | Daily route. |
| `work` | `{"kind":"list","of":{"kind":"tag"},"maxItems":32}` | true | `[]` | Work fixtures in order. |
| `fields` | `{"kind":"bool"}` | true | `false` | Visit nearby fields. |
| `host` | `{"kind":"bool"}` | true | `false` | Stay at the gathering place. |
| `share` | `{"kind":"number","unit":"none","min":0.000001,"max":1}` | true | `1` | Relative model weight. |
| `flight_clearance` | `{"kind":"expression"}` | true | — | Present only for a flyer: height above the highest obstacle on its way, a positive length in b or m. |

### `road_edge`

Edge

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `kind` | `{"kind":"enum","values":["none","curb","shoulder","gutter"]}` | false | — | Shape. |
| `height` | `{"kind":"number","unit":"metre","min":0}` | false | — | Height. |
| `surface` | `{"kind":"asset"}` | true | — | Surface. |

### `road_lane`

Lane

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `use` | `{"kind":"enum","values":["walk","drive","cycle","rail","median","verge"]}` | false | — | Use. |
| `width` | `{"kind":"number","unit":"metre","min":0.01,"max":64}` | false | — | Width. |
| `surface` | `{"kind":"asset"}` | false | — | Surface. |

### `road_profile`

Road

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `lanes` | `{"kind":"list","of":{"kind":"record","schema":"road_lane"},"minItems":1,"maxItems":32}` | false | — | Ordered strips. |
| `edge` | `{"kind":"record","schema":"road_edge"}` | false | — | Edge. |
| `wear` | `{"kind":"number","unit":"none","min":0,"max":1}` | false | — | Wear. |
| `contour_bias` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | — | Contour bias. |
| `grade_mode` | `{"kind":"enum","values":["cut","fill","retaining","stairs","bridge"]}` | true | — | Grade mode. |
| `edge_blend` | `{"kind":"enum","values":["linear","smoothstep","quintic"]}` | true | — | Curve. |
| `clearance_mask` | `{"kind":"list","of":{"kind":"tag"},"maxItems":32}` | true | — | Clearance. |
| `noise_damp` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | — | Damp. |
| `smooth_radius` | `{"kind":"number","unit":"metre","min":0,"max":64}` | true | — | Smooth. |
| `falloff_radius` | `{"kind":"number","unit":"metre","min":0,"max":128}` | true | — | Falloff. |
| `retaining_threshold` | `{"kind":"number","unit":"metre","min":0,"max":64}` | true | — | Wall drop. |

### `room_finish`

Surface selectors

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `floor` | `{"kind":"tag"}` | true | — | Floor surface tag. |
| `wall` | `{"kind":"tag"}` | true | — | Wall surface tag. |
| `wainscot` | `{"kind":"bool"}` | true | — | Enable wall panels. |
| `floor_pattern` | `{"kind":"tag"}` | true | — | Floor profile. |
| `ceiling` | `{"kind":"tag"}` | true | — | Ceiling profile. |
| `baseboard` | `{"kind":"tag"}` | true | — | Base profile. |
| `molding` | `{"kind":"tag"}` | true | — | Crown profile. |
| `opening_style` | `{"kind":"tag"}` | true | — | Local opening_style record. |
| `wall_decor` | `{"kind":"tag"}` | true | — | Local wall_decor record. |

### `room_light`

Lighting targets

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `level` | `{"kind":"number","unit":"none","min":0}` | false | — | Target light level. |
| `warmth` | `{"kind":"number","unit":"none","min":0,"max":1}` | false | — | Warm light fraction. |

### `room_program`

Room activities

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `tags` | `{"kind":"list","of":{"kind":"tag"},"maxItems":128}` | true | `[]` | Room tags. |
| `slots` | `{"kind":"list","of":{"kind":"record","schema":"room_slot"},"maxItems":64}` | true | `[]` | Activity slots. |
| `finish` | `{"kind":"record","schema":"room_finish"}` | true | — | Surface finish. |
| `light` | `{"kind":"record","schema":"room_light"}` | true | — | Lighting targets. |

### `room_slot`

Furniture use

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `activity` | `{"kind":"tag"}` | false | — | Activity tag. |
| `query` | `{"kind":"record","schema":"asset_query"}` | false | — | Furniture selector. |
| `count` | `{"kind":"vec2","unit":"none"}` | true | — | Inclusive count range. |
| `density` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | — | Placements per interior square block. |
| `group` | `{"kind":"tag"}` | true | — | Arrangement reference. |
| `required` | `{"kind":"bool"}` | true | `false` | Require coverage. |

### `search_terms`

Related search terms

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `groups` | `{"kind":"list","of":{"kind":"list","of":{"kind":"tag"},"maxItems":128},"maxItems":1024}` | false | — | Each group starts with the query followed by its related terms. |

### `settlement_defaults`

Def

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `grid_palettes` | `{"kind":"list","of":{"kind":"enum","values":["timber_stone","masonry_slate","stucco_tile","concrete_glass","modular_alloy"]},"maxItems":32}` | false | — | Explicit palettes selecting the grid theme on any plan. |
| `fortified_palettes` | `{"kind":"list","of":{"kind":"enum","values":["timber_stone","masonry_slate","stucco_tile","concrete_glass","modular_alloy"]},"maxItems":32}` | false | — | Palettes selecting the citadel theme when fortified. |
| `compact` | `{"kind":"asset"}` | false | — | Small settlement. |
| `general` | `{"kind":"asset"}` | false | — | General settlement. |
| `fortified` | `{"kind":"asset"}` | false | — | Citadel plan. |
| `grid` | `{"kind":"asset"}` | false | — | Open grid plan. |
| `boulevard` | `{"kind":"asset"}` | false | — | Boulevard construction. |
| `boulevards` | `{"kind":"list","of":{"kind":"enum","values":["cobble","dirt","stone","gravel","sand","asphalt","concrete","clay"]},"maxItems":32}` | false | — | Surfaces using the boulevard approach. |

### `settlement_district`

Zone

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `id` | `{"kind":"tag"}` | false | — | Display name for lots in this district. |
| `radius` | `{"kind":"vec2","unit":"none"}` | false | — | Inclusive distance range relative to the settlement radius. |
| `buildings` | `{"kind":"record","schema":"asset_query"}` | false | — | Eligible structure tags. |
| `height` | `{"kind":"vec2","unit":"none"}` | true | — | Inclusive height range in blocks. |

### `settlement_features`

Opts

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `sidewalks` | `{"kind":"bool"}` | true | `false` | Enable sidewalks. |
| `steady_lights` | `{"kind":"bool"}` | true | `false` | Enable steady lights. |
| `markings` | `{"kind":"bool"}` | true | `false` | Enable markings. |
| `fixed_grade` | `{"kind":"bool"}` | true | `false` | Enable fixed grade. |
| `straight_streets` | `{"kind":"bool"}` | true | `false` | Enable straight streets. |
| `dense_sites` | `{"kind":"bool"}` | true | `false` | Enable dense sites. |
| `skyline` | `{"kind":"bool"}` | true | `false` | Enable skyline. |
| `paved_approaches` | `{"kind":"bool"}` | true | `false` | Enable paved approaches. |
| `street_furniture` | `{"kind":"bool"}` | true | `false` | Enable street furniture. |
| `terraces` | `{"kind":"bool"}` | true | `false` | Enable terraces. |
| `gate_towers` | `{"kind":"bool"}` | true | `false` | Enable gate towers. |
| `farmland` | `{"kind":"bool"}` | true | `false` | Enable farmland. |
| `steps` | `{"kind":"bool"}` | true | `false` | Enable steps. |
| `shoreline` | `{"kind":"bool"}` | true | `false` | Enable shoreline. |

### `settlement_scale`

Scale

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `hamlet` | `{"kind":"record","schema":"settlement_tier"}` | false | — | Scale and density at this tier. |
| `village` | `{"kind":"record","schema":"settlement_tier"}` | false | — | Scale and density at this tier. |
| `town` | `{"kind":"record","schema":"settlement_tier"}` | false | — | Scale and density at this tier. |
| `walled_city` | `{"kind":"record","schema":"settlement_tier"}` | false | — | Scale and density at this tier. |
| `metropolis` | `{"kind":"record","schema":"settlement_tier"}` | false | — | Scale and density at this tier. |

### `settlement_theme`

Plan

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `tag` | `{"kind":"tag"}` | false | — | Dressing and ambience query tag. |
| `palette` | `{"kind":"enum","values":["timber_stone","masonry_slate","stucco_tile","concrete_glass","modular_alloy"]}` | false | — | Default building palette. |
| `vehicles` | `{"kind":"list","of":{"kind":"asset"},"maxItems":128}` | true | `[]` | Vehicle designs in lane order. |
| `animals` | `{"kind":"list","of":{"kind":"asset"},"maxItems":128}` | true | `[]` | Animal designs in selection order. |
| `flock` | `{"kind":"asset"}` | true | — | Model ID for a flock above the tallest roof. |
| `resident_budget` | `{"kind":"number","integer":true,"unit":"none","min":0,"max":256}` | true | `24` | Maximum residents of this theme across the world. |
| `population` | `{"kind":"list","of":{"kind":"asset"},"maxItems":128}` | true | `[]` | Resident designs in selection order. |
| `crossings` | `{"kind":"asset"}` | false | — | Ordered automatic bridge rules. |
| `windows` | `{"kind":"asset"}` | false | — | Window materials, grid and lighting. |
| `scale` | `{"kind":"asset"}` | false | — | Settlement tier limits. |
| `districts` | `{"kind":"list","of":{"kind":"record","schema":"settlement_district"},"maxItems":32}` | true | `[]` | Ordered districts for automatic buildings. |
| `kit_set` | `{"kind":"asset"}` | true | — | Shared dressing theme. |
| `dressing` | `{"kind":"list","of":{"kind":"asset"},"maxItems":256}` | true | `[]` | Additional dressing kits in placement order. |
| `fortified` | `{"kind":"bool"}` | true | — | Override tier fortification. |
| `road` | `{"kind":"asset"}` | false | — | Street profile. |
| `avenue` | `{"kind":"asset"}` | true | — | Main street profile, defaulting to road. |
| `avenue_min` | `{"kind":"number","unit":"metre","min":0}` | true | — | Select the avenue section by actual paved width instead of rank. |
| `plaza` | `{"kind":"enum","values":["cobble","dirt","stone","gravel","sand","asphalt","concrete","clay"]}` | false | — | Plaza surface below pavers. |
| `grade` | `{"kind":"number","unit":"none","min":0,"max":1}` | false | — | Maximum plot grade. |
| `slope` | `{"kind":"number","unit":"none","min":0,"max":1}` | false | — | Maximum road slope. |
| `features` | `{"kind":"record","schema":"settlement_features"}` | false | — | Enabled capabilities. |
| `plaza_trees` | `{"kind":"record","schema":"tree_density"}` | false | — | Counts and target canopy coverage. |
| `alley_trees` | `{"kind":"record","schema":"tree_density"}` | false | — | Counts and target canopy coverage. |
| `yard_trees` | `{"kind":"record","schema":"tree_density"}` | false | — | Counts and target canopy coverage. |
| `subdivision` | `{"kind":"enum","values":["obb","grid","voronoi"]}` | true | — | Parcel mode. |
| `axis_weights` | `{"kind":"vec2","unit":"none"}` | true | — | Weights. |
| `spacing` | `{"kind":"number","unit":"metre","min":0,"max":64}` | true | — | Spacing. |
| `setbacks` | `{"kind":"vec3","unit":"none"}` | true | — | Setbacks. |
| `parcel_area` | `{"kind":"vec2","unit":"none"}` | true | — | Area. |
| `frontage_bounds` | `{"kind":"vec2","unit":"none"}` | true | — | Frontage. |
| `uses` | `{"kind":"list","of":{"kind":"tag"},"maxItems":32}` | true | — | Uses. |
| `contour_bias` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | — | Bias. |

### `settlement_tier`

Tier

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `branches` | `{"kind":"number","integer":true,"unit":"none","min":0,"max":256}` | false | — | Side lanes. |
| `infill` | `{"kind":"number","integer":true,"unit":"none","min":0,"max":256}` | false | — | Additional houses. |
| `gap` | `{"kind":"number","integer":true,"unit":"none","min":0,"max":256}` | false | — | Open frontage in metres. |
| `fields` | `{"kind":"number","integer":true,"unit":"none","min":0,"max":256}` | false | — | Maximum agricultural plots. |
| `fortified` | `{"kind":"bool"}` | false | — | Enclose this tier by default. |

### `sound_layout`

Audio anchors

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `props` | `{"kind":"asset"}` | false | — | Local design with point attachments. |
| `structures` | `{"kind":"asset"}` | false | — | Local design with building attachments. |
| `areas` | `{"kind":"asset"}` | false | — | Local design with regional attachments. |
| `water` | `{"kind":"asset"}` | false | — | Local design with water attachments. |
| `plazas` | `{"kind":"list","of":{"kind":"tag"},"maxItems":128}` | false | — | Props marking a plaza. |
| `broad` | `{"kind":"list","of":{"kind":"tag"},"maxItems":128}` | false | — | Settlement regimes covering the full district. |
| `buildings` | `{"kind":"list","of":{"kind":"record","schema":"building_sound"},"maxItems":128}` | false | — | First matching building sound. |

### `stamp_kit`

Bridge or fort

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `style` | `{"kind":"tag"}` | false | — | Civil layout. |
| `slots` | `{"kind":"list","of":{"kind":"record","schema":"stamp_slot"},"maxItems":9}` | false | — | Structure pieces. |

### `stamp_slot`

Repeated piece

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `name` | `{"kind":"enum","values":["deck","end","pier","cap","haunch","rail","light","gate","tower"]}` | false | — | Placement slot. |
| `asset` | `{"kind":"asset"}` | false | — | Imported structure alias. |
| `design` | `{"kind":"tag"}` | true | — | Design within the structure. |
| `repeat` | `{"kind":"enum","values":["cell","column","edge_column","support","arc","edge","edge_support","once"]}` | false | — | Where to repeat the piece. |

### `structure_audit`

Building checks

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `query` | `{"kind":"record","schema":"asset_query"}` | false | — | Matching structure tags. |
| `site` | `{"kind":"record","schema":"building_site"}` | false | — | Base lot. |
| `urban` | `{"kind":"record","schema":"building_site"}` | true | — | Urban lot override. |
| `stamp` | `{"kind":"enum","values":["tree","prop"]}` | true | — | Stamp and audit mechanism. |
| `guard_post` | `{"kind":"bool"}` | true | `false` | Guard station. |
| `gather` | `{"kind":"bool"}` | true | `false` | Social destination. |
| `nonresident` | `{"kind":"bool"}` | true | `false` | Exclude from resident homes. |
| `residential` | `{"kind":"bool"}` | true | `false` | Household without a trade. |

### `structure_style`

Design defaults

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `architecture` | `{"kind":"tag"}` | false | — | Architecture key. |
| `trim_profile` | `{"kind":"tag"}` | false | — | Facade section key. |
| `block_palette` | `{"kind":"tag"}` | true | — | Vanilla block role prefix. Defaults to the architecture key. |
| `default_interior` | `{"kind":"bool"}` | true | `false` | Use when the room omits an architecture. |
| `mood` | `{"kind":"tag"}` | false | — | Default mood record. |
| `organic` | `{"kind":"number","unit":"none","min":0,"max":1}` | false | — | Construction variation. |
| `furnishings` | `{"kind":"record","schema":"furniture_palette"}` | false | — | Surface roles. |
| `floor_pattern` | `{"kind":"tag"}` | false | — | Floor profile. |
| `baseboard` | `{"kind":"tag"}` | false | — | Wall base profile, or none. |
| `wainscot` | `{"kind":"tag"}` | false | — | Lower wall profile, or none. |
| `molding` | `{"kind":"tag"}` | false | — | Upper wall profile, or none. |
| `ceiling` | `{"kind":"tag"}` | false | — | Ceiling profile, or none. |
| `truss` | `{"kind":"tag"}` | false | — | Roof support profile. |
| `bellows_tile` | `{"kind":"tag"}` | true | — | Bellows cap material. |
| `timber` | `{"kind":"tag"}` | false | — | Structural material. |
| `sliding_doors` | `{"kind":"bool"}` | true | `false` | Slide door panels along the opening. |
| `strip_light_color` | `{"kind":"color"}` | true | — | Default strip color. |
| `primary_floor` | `{"kind":"tag"}` | false | — | Primary floor. |
| `alternate_floor` | `{"kind":"tag"}` | false | — | Alternate floor. |
| `edge_tile` | `{"kind":"tag"}` | false | — | Edge tile. |
| `wall_tile` | `{"kind":"tag"}` | false | — | Wall tile. |
| `plinth_tile` | `{"kind":"tag"}` | false | — | Plinth tile. |
| `ceiling_tile` | `{"kind":"tag"}` | false | — | Ceiling tile. |

### `support_rule`

Overhang limit

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `contact` | `{"kind":"enum","values":["foliage","glass","metal","stone","wood"]}` | true | — | Contact material the limit applies to; unset applies to every other block. |
| `reach` | `{"kind":"number","unit":"none","min":0,"max":32}` | false | — | Blocks a block may stand out sideways from what carries it. |

### `surface`

World material

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `finish` | `{"kind":"enum","values":["anodized_metal","architectural_concrete","brushed_metal","corrugated_steel","emissive_glass","glass","metal","plaster","polished_stone","stone","wood"]}` | true | — | Structure tile finish. |
| `relief_pattern` | `{"kind":"enum","values":["brick","none","plank","seam","tile"]}` | true | — | Structure tile relief_pattern. |
| `contact` | `{"kind":"enum","values":["foliage","glass","metal","stone","wood"]}` | true | — | Structure tile contact. |
| `bark` | `{"kind":"bool"}` | true | `false` | Let canopy shade pass through this trunk surface. |
| `tiles` | `{"kind":"list","of":{"kind":"tag"},"maxItems":64}` | true | `[]` | Block face identifiers bound to this surface. |
| `tags` | `{"kind":"list","of":{"kind":"tag"},"maxItems":32}` | true | `[]` | Classification tags. |
| `texture` | `{"kind":"tag"}` | false | — | Source texture. |
| `roughness` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | — | Roughness. |
| `metallic` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | — | Metal fraction. |
| `emissive` | `{"kind":"record","schema":"emission"}` | true | — | Emission record { intensity, color, radius }. |
| `emission_color` | `{"kind":"vec3","unit":"none"}` | true | — | Linear RGB emission tint. |
| `relief_depth` | `{"kind":"number","unit":"metre","min":0.0001,"max":0.05}` | true | — | Physical relief depth in metres. |
| `porosity` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | — | Surface porosity in [0, 1] controlling wet darkening and absorption. |
| `puddle_affinity` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | — | Static puddle accumulation affinity in [0, 1]. |
| `height` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | — | Legacy dimensionless relief scale in [0, 1]; distinct from relief_depth in metres. |
| `variants` | `{"kind":"number","unit":"none","min":1,"max":255,"integer":true}` | true | `1` | Seeded texture choices per surface, selected by world block position. |
| `tiling` | `{"kind":"enum","values":["world","local"]}` | true | `"world"` | World repeats per metre. Local maps a single tile across the merged face. |
| `flags` | `{"kind":"record","schema":"surface_flags"}` | false | — | Interaction flags. |
| `material` | `{"kind":"enum","values":["stone","brick","cobble","plaster","wood","metal","glass","ceramic_tile","soil","foliage"]}` | true | `"stone"` | Optical class. |
| `variation` | `{"kind":"enum","values":["rot4","mirror","offset","none"]}` | true | `"none"` | Per-face variation. |
| `connect` | `{"kind":"number","unit":"none","min":0,"max":5,"integer":true}` | true | `0` | Connected edge class. |
| `strata` | `{"kind":"list","of":{"kind":"tag"},"maxItems":2}` | true | — | Shallow and deep layers under this cap. A single tile fills both depths. |
| `side` | `{"kind":"tag"}` | true | — | Surface on vertical faces. |
| `opaque` | `{"kind":"tag"}` | true | — | Opaque replacement on full voxel faces. |
| `pane_lod` | `{"kind":"tag"}` | true | — | Treat as glazing and use this surface at coarse resolution. |
| `flip_v` | `{"kind":"bool"}` | true | `false` | Reverse vertical texture coordinates. |
| `horizon` | `{"kind":"bool"}` | true | `false` | Apply mountain tones at distance. |
| `emits_light` | `{"kind":"bool"}` | true | `false` | Emit light from a civil block. |
| `verge` | `{"kind":"enum","values":["none","curb","drain"]}` | true | `"none"` | Road edge geometry. |
| `hosts` | `{"kind":"list","of":{"kind":"tag"},"maxItems":64}` | true | `[]` | Biomes that allow ground cover on this surface. |
| `leaf_blocks` | `{"kind":"list","of":{"kind":"tag"},"maxItems":64}` | true | `[]` | Block names bound to this cutout canopy in tree and natural stamps. |
| `border` | `{"kind":"tag"}` | true | — | Adjacent edge material. |

### `surface_flags`

Surface behaviour flags

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `wet` | `{"kind":"bool"}` | true | `false` | Accept rain. |
| `snow` | `{"kind":"bool"}` | true | `false` | Accept snow. |
| `triplanar` | `{"kind":"bool"}` | true | `false` | Project on three axes. |
| `natural` | `{"kind":"bool"}` | true | `false` | Forms ground contact edges. |
| `architecture` | `{"kind":"bool"}` | true | `false` | Built surface. |
| `foliage` | `{"kind":"bool"}` | true | `false` | Plant surface. |
| `water` | `{"kind":"bool"}` | true | `false` | Water surface. |

### `surface_texture`

Seamless maps

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `source` | `{"kind":"enum","values":["procedural","pbr_maps"]}` | true | `"procedural"` | Texture source: procedural recipe or project-relative PNG PBR map set. |
| `size` | `{"kind":"number","unit":"texel","min":1,"max":512,"integer":true}` | false | — | Texels per block edge. |
| `seed` | `{"kind":"number","unit":"none","min":0,"max":2147483647,"integer":true}` | false | — | Repeatable pattern seed (procedural). |
| `ramp` | `{"kind":"list","of":{"kind":"color"},"maxItems":16}` | false | — | Shadow to highlight colours (procedural). |
| `layers` | `{"kind":"list","of":{"kind":"record","schema":"texture_layer"},"maxItems":16}` | false | — | Weighted height operations (procedural). |
| `roughness` | `{"kind":"record","schema":"texture_roughness"}` | false | — | Roughness parameters (procedural). |
| `maps` | `{"kind":"record","schema":"texture_pbr_maps"}` | true | — | Project-relative PBR PNG maps (source = pbr_maps). |
| `contrast` | `{"kind":"number","unit":"none","min":0.1,"max":8,"integer":false}` | true | `1` | Height contrast around the midpoint. |
| `relief` | `{"kind":"number","unit":"none","min":0.0001,"max":0.05,"integer":false}` | true | `0.02` | Relief in metres. |
| `metallic` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | true | `0` | Metal fraction. |

### `terrain`

Ground and water from a terrain export. Set at and frame together so the terrain origin has an explicit coordinate space.

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `preset` | `{"kind":"ref","target":"export"}` | false | — | Pack export defining heights, sea level, and landforms. |
| `size` | `{"kind":"vec2","unit":"metre","min":0,"max":65536}` | false | — | Terrain width and depth in metres, written as (w, d). |
| `datum` | `{"kind":"number","unit":"metre","min":-1024,"max":1024}` | true | `"0m"` | Vertical reference height in metres on half-block ticks; defaults to 0m. |
| `at` | `{"kind":"vec3","unit":"metre","min":-32768,"max":32768}` | true | — | Optional 3D terrain origin offset (x, y, z) in metres; requires frame. |
| `frame` | `{"kind":"enum","values":["world","local"]}` | true | — | Coordinate space for terrain at (world or local). |

### `terrain_catalog`

Grid order, then remaining IDs sorted

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `biomes` | `{"kind":"list","of":{"kind":"asset"},"minItems":1,"maxItems":256}` | false | — | Biome grid order. |
| `climates` | `{"kind":"list","of":{"kind":"asset"},"minItems":1,"maxItems":256}` | false | — | Climate grid order. |
| `primary` | `{"kind":"asset"}` | false | — | Default region climate. |

### `terrain_condition`

Match all ranges

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `altitude_above` | `{"kind":"number","unit":"none"}` | true | — | Height above sea level strictly above this threshold. |
| `altitude_below` | `{"kind":"number","unit":"none"}` | true | — | Height above sea level strictly below this threshold. |
| `altitude_max` | `{"kind":"number","unit":"none"}` | true | — | Height above sea level at most this threshold. |
| `detail_above` | `{"kind":"number","unit":"none"}` | true | — | Fine noise strictly above this threshold. |
| `noise_above` | `{"kind":"number","unit":"none"}` | true | — | Broad noise strictly above this threshold. |
| `noise_below` | `{"kind":"number","unit":"none"}` | true | — | Broad noise strictly below this threshold. |
| `normal_below` | `{"kind":"number","unit":"none"}` | true | — | Vertical component of the surface normal strictly below this threshold. |
| `normal_min` | `{"kind":"number","unit":"none"}` | true | — | Vertical component of the surface normal at least this threshold. |
| `river_min` | `{"kind":"number","unit":"none"}` | true | — | River influence at least this threshold. |
| `strata_above` | `{"kind":"number","unit":"none"}` | true | — | Rock band signal strictly above this threshold. |
| `strata_below` | `{"kind":"number","unit":"none"}` | true | — | Rock band signal strictly below this threshold. |
| `slope` | `{"kind":"vec2","unit":"degree"}` | true | — | Slope in degrees. |
| `height` | `{"kind":"vec2","unit":"metre"}` | true | — | Height above sea level. |
| `moisture` | `{"kind":"vec2","unit":"none"}` | true | — | Soil moisture. |
| `distance_to_water` | `{"kind":"vec2","unit":"metre"}` | true | — | Distance to a wet cell. |
| `noise` | `{"kind":"vec2","unit":"none"}` | true | — | Broad terrain noise. |

### `terrain_overlay`

Shared rules

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `river` | `{"kind":"vec2","unit":"none"}` | false | — | Open interval of river influence for the overlay. |
| `surfaces` | `{"kind":"list","of":{"kind":"record","schema":"terrain_rule"},"minItems":1,"maxItems":64}` | false | — | Rules evaluated first. |

### `terrain_rule`

First match wins

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `surface` | `{"kind":"asset"}` | false | — | Surface reference. |
| `when` | `{"kind":"record","schema":"terrain_condition"}` | true | — | Selection ranges. |

### `texture_layer`

Height operation

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `kernel` | `{"kind":"enum","values":["fbm","voronoi","cracks","planks","bricks","tiles","strata","speckle","fibers","bark","ripples","stripes","blotch","turf","overhang","bevel_frame","masonry_bevel","micro_fracture","plank_grain"]}` | false | — | Periodic pattern. |
| `scale` | `{"kind":"number","unit":"none","min":1,"max":256,"integer":true}` | true | `6` | Periods per tile. |
| `rows` | `{"kind":"number","unit":"none","min":1,"max":256,"integer":true}` | true | — | Brick course count per tile. |
| `stagger` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | true | `0.5` | Horizontal brick row stagger in cells. |
| `octaves` | `{"kind":"number","unit":"none","min":1,"max":8,"integer":true}` | true | `3` | Noise frequency bands. |
| `amount` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | true | `1` | Height weight. |
| `width` | `{"kind":"number","unit":"texel","min":0,"max":256,"integer":false}` | true | `1` | Line width at recipe resolution. |
| `phase` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | true | `0` | Stripe or blade orientation shift in periods. |
| `pattern` | `{"kind":"enum","values":["vertical","horizontal","dashed","rings"]}` | true | `"vertical"` | Stripe layout. |
| `joint_depth` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | true | `0.5` | Joint or groove depth. |
| `lip` | `{"kind":"number","unit":"none","min":0.05,"max":0.8,"integer":false}` | true | `0.22` | Mean overhang lip depth from the top edge. |
| `amplitude` | `{"kind":"number","unit":"none","min":0,"max":0.5,"integer":false}` | true | `0.08` | Overhang lip wave amplitude in tile fraction. |
| `under_ramp` | `{"kind":"list","of":{"kind":"color"},"maxItems":16}` | true | — | Substrate shadow-to-highlight colours for overhang. |
| `under_roughness` | `{"kind":"record","schema":"texture_roughness"}` | true | — | Substrate roughness for overhang. |
| `under_seed` | `{"kind":"number","unit":"none","min":0,"max":2147483647,"integer":true}` | true | — | Substrate pattern seed for overhang. |
| `under_contrast` | `{"kind":"number","unit":"none","min":0.1,"max":8,"integer":false}` | true | `1.35` | Substrate height contrast for overhang. |
| `border` | `{"kind":"number","unit":"none","min":0.02,"max":0.45,"integer":false}` | true | `0.14` | Bevel frame border width in tile fraction. |
| `recess` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | true | `0.42` | Bevel frame inner panel recess depth. |
| `bevel` | `{"kind":"number","unit":"none","min":0.01,"max":0.3,"integer":false}` | true | — | Chamfer width fraction per masonry block. |
| `fracture_density` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | true | — | Branching crack density in [0, 1]. |
| `nails` | `{"kind":"bool"}` | true | — | Seat recessed nail heads along plank butt ends. |

### `texture_pbr_maps`

Project-relative PNG PBR map set.

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `albedo` | `{"kind":"string"}` | false | — | Project-relative sRGB albedo PNG path. |
| `normal` | `{"kind":"string"}` | false | — | Project-relative linear +Y tangent-space normal PNG path. |
| `height` | `{"kind":"string"}` | false | — | Project-relative linear height PNG path. |
| `orm` | `{"kind":"string"}` | false | — | Project-relative linear ORM (occlusion, roughness, metallic) PNG path. |

### `texture_roughness`

Height response

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `base` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | false | — | Roughness at zero elevation. |
| `from_height` | `{"kind":"number","unit":"none","min":-1,"max":1,"integer":false}` | true | `0` | Change across the height interval. |

### `tree_density`

Trees

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `counts` | `{"kind":"vec2","unit":"none"}` | false | — | Minimum and maximum trees. |
| `coverage` | `{"kind":"vec2","unit":"none"}` | false | — | Fraction of space covered by canopy. |

### `tree_habitat`

Relative weight

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `biome` | `{"kind":"tag"}` | false | — | Biome identifier. |
| `weight` | `{"kind":"number","unit":"none","min":0,"max":1}` | false | — | Palette weight. |

### `tree_override`

Species override

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `species` | `{"kind":"asset"}` | false | — | Tree species reference. |
| `height` | `{"kind":"vec2","unit":"none"}` | true | — | Height range in metres. |
| `leaves` | `{"kind":"asset"}` | true | — | Foliage surface reference with a leaf_cluster recipe. |

### `tree_species`

Growth and form

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `tags` | `{"kind":"list","of":{"kind":"tag"},"maxItems":64}` | false | — | Tags for world queries. |
| `seed_offset` | `{"kind":"number","unit":"none","integer":true,"min":-2147483648,"max":2147483647}` | true | — | Signed 32-bit value added to the terrain seed for tree variation. Defaults to zero and stays fixed across species renames. |
| `tier` | `{"kind":"enum","values":["forest","courtyard","street"]}` | false | — | Planting scale from the tree envelopes. |
| `branches` | `{"kind":"list","of":{"kind":"tag"},"maxItems":64}` | false | — | Branch designs in authored order. |
| `height` | `{"kind":"vec2","unit":"none"}` | false | — | Height range in metres. |
| `crown` | `{"kind":"vec2","unit":"none"}` | false | — | Crown spread in metres. |
| `trunk` | `{"kind":"vec2","unit":"none"}` | false | — | Trunk section in square metres. |
| `clearance` | `{"kind":"number","unit":"none","min":0}` | false | — | Minimum canopy clearance in metres. |
| `bark` | `{"kind":"tag"}` | false | — | Bark surface. |
| `block` | `{"kind":"tag"}` | false | — | Trunk block. |
| `leaves` | `{"kind":"tag"}` | true | — | Leaf texture for leafy species. |
| `habitats` | `{"kind":"list","of":{"kind":"record","schema":"tree_habitat"},"maxItems":64}` | false | — | Biome weights. |

### `trim_accent`

Facade detail

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `pipe_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `pipe_bracket_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `sconce_frame_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `sconce_glow_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `vent_frame_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `vent_grille_tile` | `{"kind":"tag"}` | false | — | Surface role. |

### `trim_canopy`

Eave treatment

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `style` | `{"kind":"enum","values":["bracketed_eave","flat_cantilever","armored_visor","arch_hood","none"]}` | false | — | Construction method. |
| `roof_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `trim_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `bracket_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `projection` | `{"kind":"number","unit":"none","min":0,"max":96}` | false | — | Extent in sixteenths. |
| `accent_tile` | `{"kind":"tag"}` | true | — | Surface role. |
| `accent_layer` | `{"kind":"enum","values":["opaque","cutout","emissive"]}` | false | — | Render layer. |

### `trim_crown`

Roofline

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `eave_style` | `{"kind":"enum","values":["rafter_tails","dentil_course","sleek_fascia","armored_eave"]}` | false | — | Construction method. |
| `ridge_beam_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `finial_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `eave_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `bracket_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `parapet_style` | `{"kind":"enum","values":["none","stepped_coping","sleek_coping","armored_coping"]}` | false | — | Construction method. |
| `coping_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `coping_accent_tile` | `{"kind":"tag"}` | false | — | Surface role. |

### `trim_frame`

Facade frame

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `always_corner_pilasters` | `{"kind":"bool"}` | false | — | Enable this detail. |
| `pilaster_depth` | `{"kind":"number","unit":"none","min":0,"max":96}` | false | — | Extent in sixteenths. |
| `primary_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `accent_style` | `{"kind":"enum","values":["tie_beam_cap","conduit_seam","gusset_collar","anodized_reveal"]}` | false | — | Construction method. |
| `shoe_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `capital_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `accent_tile` | `{"kind":"tag"}` | true | — | Surface role. |
| `accent_layer` | `{"kind":"enum","values":["opaque","cutout","emissive"]}` | false | — | Render layer. |
| `belt_depth` | `{"kind":"number","unit":"none","min":0,"max":96}` | false | — | Extent in sixteenths. |
| `belt_height` | `{"kind":"number","unit":"none","min":0,"max":96}` | false | — | Extent in sixteenths. |
| `belt_tile` | `{"kind":"tag"}` | false | — | Surface role. |

### `trim_opening`

Window border

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `pane_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `pane_layer` | `{"kind":"enum","values":["opaque","cutout","emissive"]}` | false | — | Render layer. |
| `header_style` | `{"kind":"enum","values":["keystone_arch","cornice_hood","beveled_frame","timber_lintel"]}` | false | — | Construction method. |
| `header_accent` | `{"kind":"bool"}` | false | — | Enable this detail. |
| `jamb_depth` | `{"kind":"number","unit":"none","min":0,"max":96}` | false | — | Extent in sixteenths. |
| `header_depth` | `{"kind":"number","unit":"none","min":0,"max":96}` | false | — | Extent in sixteenths. |
| `sill_depth` | `{"kind":"number","unit":"none","min":0,"max":96}` | false | — | Extent in sixteenths. |
| `recess_depth` | `{"kind":"number","unit":"none","min":0,"max":96}` | false | — | Extent in sixteenths. |
| `jamb_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `header_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `keystone_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `sill_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `mullion_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `arch_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `window_accent` | `{"kind":"enum","values":["flower_box","brise_soleil","diagnostic_trim","shutter_bracket","none"]}` | false | — | Construction method. |
| `accent_tile` | `{"kind":"tag"}` | true | — | Surface role. |
| `section` | `{"kind":"list","maxItems":2,"of":{"kind":"vec2","unit":"none"}}` | false | — | Two successive depth offsets and elevations above the opening. |

### `trim_plinth`

Wall base

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `style` | `{"kind":"enum","values":["stepped_masonry","shadow_reveal","armored_skirt"]}` | false | — | Construction method. |
| `tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `cap_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `reveal_tile` | `{"kind":"tag"}` | true | — | Surface role. |
| `size` | `{"kind":"vec2","unit":"none","min":0,"max":96}` | false | — | Depth and height in sixteenths. |
| `cap_height` | `{"kind":"number","unit":"none","min":0,"max":96}` | false | — | Extent in sixteenths. |

### `trim_profile`

Facade details

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `arch` | `{"kind":"tag"}` | false | — | Lookup key. |
| `family` | `{"kind":"tag"}` | false | — | Descriptive grouping. |
| `timber_frame` | `{"kind":"bool"}` | false | — | Enable this detail. |
| `warm_tile` | `{"kind":"tag"}` | true | — | Surface role. |
| `primary_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `bracket_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `corbel_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `arch_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `belt_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `accent_tile` | `{"kind":"tag"}` | true | — | Surface role. |
| `accent_layer` | `{"kind":"enum","values":["opaque","cutout","emissive"]}` | false | — | Render layer. |
| `mullion_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `show_flower_box` | `{"kind":"bool"}` | false | — | Enable this detail. |
| `plinth` | `{"kind":"record","schema":"trim_plinth"}` | false | — | Facade plinth. |
| `frame` | `{"kind":"record","schema":"trim_frame"}` | false | — | Facade frame. |
| `opening` | `{"kind":"record","schema":"trim_opening"}` | false | — | Facade opening. |
| `canopy` | `{"kind":"record","schema":"trim_canopy"}` | false | — | Facade canopy. |
| `crown` | `{"kind":"record","schema":"trim_crown"}` | false | — | Facade crown. |
| `details` | `{"kind":"record","schema":"trim_accent"}` | false | — | Facade accent. |

### `vehicle`

Car

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `model` | `{"kind":"asset"}` | false | — | Model reference. |
| `kind` | `{"kind":"tag"}` | false | — | Vehicle class. |
| `lane` | `{"kind":"tag"}` | false | — | Permitted road strip use. |
| `speed` | `{"kind":"number","unit":"none","min":0.01,"max":100}` | false | — | Metres per second. |
| `increment` | `{"kind":"number","unit":"none","min":0,"max":10}` | true | `0` | Speed step across three successive lanes. |
| `colors` | `{"kind":"list","of":{"kind":"color"},"maxItems":64}` | false | — | Paint cycle. |
| `share` | `{"kind":"number","integer":true,"unit":"none","min":1,"max":256}` | true | `1` | Consecutive slots in the lane cycle. |
| `flight_clearance` | `{"kind":"expression"}` | true | — | Present only for a flyer: height above the highest obstacle on its way, a positive length in b or m. |

### `vfx_palette`

Colors

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `core` | `{"kind":"color"}` | false | — | Core colour. |
| `mid` | `{"kind":"color"}` | false | — | Middle colour. |
| `edge` | `{"kind":"color"}` | false | — | Outer colour. |
| `smoke` | `{"kind":"color"}` | false | — | Smoke colour. |

### `vignette`

Station setting

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `audio` | `{"kind":"record","schema":"vignette_audio"}` | true | — | Sound at the station. |
| `contact_shade` | `{"kind":"bool"}` | true | `false` | Shade every part at its support. |
| `parts` | `{"kind":"list","of":{"kind":"record","schema":"vignette_part"},"maxItems":64}` | false | — | Local geometry in draw order. |

### `vignette_audio`

Station sound

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `cue` | `{"kind":"enum","values":["clock_tick","water_drip","chime","tech_hum","fire_loop","hearth_crackle"]}` | false | — | Sound cue. |
| `radius` | `{"kind":"number","unit":"none","min":0,"max":96}` | false | — | Range in blocks. |
| `gain_db` | `{"kind":"number","unit":"none","min":-96,"max":0}` | false | — | Gain in decibels. |

### `vignette_part`

Local detail

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `name` | `{"kind":"tag"}` | false | — | Detail name. |
| `from` | `{"kind":"vec3","unit":"none"}` | false | — | Lower corner. |
| `to` | `{"kind":"vec3","unit":"none"}` | false | — | Upper corner. |
| `surface` | `{"kind":"tag"}` | true | — | Fixed surface. |
| `role` | `{"kind":"enum","values":["wood","dark_wood","trim","metal","stone","fabric","highlight_tile"]}` | true | — | Furniture palette role. |
| `layer` | `{"kind":"enum","values":["opaque","emissive","translucent","cutout"]}` | true | — | Render pass. |
| `tint` | `{"kind":"color"}` | true | — | Fixed tint. |
| `glow` | `{"kind":"enum","values":["fixture_tint","ember_core","fire_tint"]}` | true | — | Mood tint. |

### `wall_decor`

Wall fixtures

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `bellows` | `{"kind":"bool"}` | true | — | Fit bellows and a fuel bunker in the hearth recess. |
| `loft_access` | `{"kind":"bool"}` | true | — | Provide a ladder on the north wall. |
| `wall_hooks` | `{"kind":"bool"}` | true | — | Fit utility hooks on free walls. |
| `hanging_rail` | `{"kind":"bool"}` | true | — | Mount a rail on free walls. |
| `focal_art` | `{"kind":"bool"}` | true | — | Allow framed wall art. |
| `wall_lighting` | `{"kind":"bool"}` | true | — | Prioritize wall lights over ornaments. |

### `water_preset`

Water

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `derive` | `{"kind":"list","of":{"kind":"tag"},"maxItems":128}` | true | `[]` | Standard selection keys in kind__biome_or_climate__setting form. Use any for wildcards. |
| `extinction_r` | `{"kind":"number","unit":"ratio"}` | false | — | Extinction r. |
| `extinction_g` | `{"kind":"number","unit":"ratio"}` | false | — | Extinction g. |
| `extinction_b` | `{"kind":"number","unit":"ratio"}` | false | — | Extinction b. |
| `scatter_r` | `{"kind":"number","unit":"ratio"}` | false | — | Scatter r. |
| `scatter_g` | `{"kind":"number","unit":"ratio"}` | false | — | Scatter g. |
| `scatter_b` | `{"kind":"number","unit":"ratio"}` | false | — | Scatter b. |
| `min_surface_alpha` | `{"kind":"number","unit":"ratio"}` | false | — | Min surface alpha. |
| `ggx_roughness` | `{"kind":"number","unit":"ratio"}` | false | — | Ggx roughness. |
| `toksvig_dist_m` | `{"kind":"number","unit":"ratio"}` | false | — | Toksvig dist m. |
| `toksvig_roughness_gain` | `{"kind":"number","unit":"ratio"}` | false | — | Toksvig roughness gain. |
| `refraction_strength` | `{"kind":"number","unit":"ratio"}` | false | — | Refraction strength. |
| `caustic_strength` | `{"kind":"number","unit":"ratio"}` | false | — | Caustic strength. |
| `foam_style` | `{"kind":"enum","values":["none","contact","surf","rapids"]}` | false | — | Foam style. |
| `foam_strength` | `{"kind":"number","unit":"ratio"}` | false | — | Foam strength. |
| `foam_band_width_m` | `{"kind":"number","unit":"ratio"}` | false | — | Foam band width m. |
| `foam_persistence_s` | `{"kind":"number","unit":"ratio"}` | false | — | Foam persistence s. |
| `wave_length_m` | `{"kind":"number","unit":"ratio","min":0.1,"max":1000}` | false | — | Length of the longest swell, metres. |
| `wave_amplitude_m` | `{"kind":"number","unit":"ratio","min":0,"max":3}` | false | — | Height of the swells above still water, metres. |
| `wave_steepness` | `{"kind":"number","unit":"ratio","min":0,"max":1}` | false | — | Steepness of the swells; 1 folds their crests. |
| `ripple_slope` | `{"kind":"number","unit":"ratio","min":0,"max":1}` | false | — | Slope of the small ripples on the swell. |
| `flow_speed_m_s` | `{"kind":"number","unit":"ratio","min":0,"max":10}` | false | — | Drift of the surface along the current, m/s. |
| `clarity` | `{"kind":"number","unit":"ratio"}` | false | — | Clarity. |
| `foam_r` | `{"kind":"number","unit":"ratio"}` | false | — | Foam colour, linear red. |
| `foam_g` | `{"kind":"number","unit":"ratio"}` | false | — | Foam colour, linear green. |
| `foam_b` | `{"kind":"number","unit":"ratio"}` | false | — | Foam colour, linear blue. |
| `god_rays` | `{"kind":"number","unit":"ratio","min":0,"max":2}` | false | — | Strength of light shafts seen under water. |
| `underwater_clarity` | `{"kind":"number","unit":"ratio","min":0,"max":1}` | false | — | Clarity of the view under water, 0 to 1. |
| `shore_extinction_r` | `{"kind":"number","unit":"ratio"}` | true | — | Shore extinction r. |
| `shore_extinction_g` | `{"kind":"number","unit":"ratio"}` | true | — | Shore extinction g. |
| `shore_extinction_b` | `{"kind":"number","unit":"ratio"}` | true | — | Shore extinction b. |

### `weather_preset`

Climate response

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `tags` | `{"kind":"list","of":{"kind":"tag"},"maxItems":128}` | true | `[]` | Weather selection tags. |
| `label` | `{"kind":"tag"}` | false | — | Profile label. |
| `climates` | `{"kind":"list","of":{"kind":"tag"},"maxItems":128}` | false | — | Applicable climates. |
| `fog` | `{"kind":"number","unit":"none","min":0}` | false | — | Fog multiplier. |
| `wind` | `{"kind":"number","unit":"none","min":0}` | false | — | Wind speed. |
| `cloud` | `{"kind":"number","unit":"none","min":0,"max":1}` | false | — | Cloud cover. |
| `precipitation` | `{"kind":"enum","values":["none","rain","snow","ash"]}` | false | — | Particle simulation mode. |
| `intensity` | `{"kind":"number","unit":"none","min":0,"max":1}` | false | — | Precipitation intensity. |
| `wetness` | `{"kind":"number","unit":"none","min":0,"max":1}` | false | — | Liquid wetting target. |
| `puddle_level` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | — | Standing puddle level target in [0, 1]. |
| `ripple_rate` | `{"kind":"number","unit":"none","min":0}` | true | — | Surface rain ripple frequency in Hz. |
| `effect` | `{"kind":"tag"}` | true | — | Precipitation effect. |
| `impact` | `{"kind":"tag"}` | true | — | Impact effect. |

### `window_light`

Light

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `tone` | `{"kind":"enum","values":["amber","warm","cool","cyan"]}` | false | — | Emissive colour. |
| `weight` | `{"kind":"number","unit":"none","min":1,"max":100,"integer":true}` | false | — | Relative share among lit openings. |

### `window_style`

Win

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `grid` | `{"kind":"vec2","unit":"none"}` | false | — | Pane columns and rows, each between 1 and 16. |
| `frame` | `{"kind":"tag"}` | false | — | Frame surface. |
| `glass` | `{"kind":"enum","values":["source","glass","stained_glass"]}` | false | — | Glazing surface or source block. |
| `lit_share` | `{"kind":"list","of":{"kind":"number","unit":"none","min":0,"max":1},"minItems":1,"maxItems":24}` | false | — | Uniform lit fraction or hourly fractions from midnight. |
| `ground` | `{"kind":"list","of":{"kind":"record","schema":"window_light"},"minItems":1,"maxItems":16}` | false | — | Ground floor light colours. |
| `upper` | `{"kind":"list","of":{"kind":"record","schema":"window_light"},"minItems":1,"maxItems":16}` | false | — | Upper floor light colours. |

### `world`

The world itself: seed, block size, sky and sound. World block size must evenly divide the 64m region tile (for example 0.5m, 1m, 2m, or 4m).

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `seed` | `{"kind":"number","integer":true,"unit":"plain","min":0,"max":2147483647}` | false | — | Non-negative integer that makes terrain, placement, and ids reproducible. |
| `block` | `{"kind":"number","unit":"metre","min":0,"max":64}` | false | — | Side length of one voxel block in metres; must evenly divide a 64m tile. |
| `look` | `{"kind":"ref","target":"export"}` | true | — | Optional pack export for sky, sun, fog, clouds, and weather. |
| `audio` | `{"kind":"ref","target":"export"}` | true | — | Optional pack export for ambient sound. |
| `eye_above` | `{"kind":"number","unit":"metre","min":0}` | true | — | Greatest height of a camera over the ground or water under it; a build needs it. When written, needs travel. |
| `travel` | `{"kind":"vec2","unit":"metre","min":0,"max":65536}` | true | — | Width and depth (w, d) about the terrain centre that cameras move in; a build needs it. When written, needs projection_scale. |
| `projection_scale` | `{"kind":"number","unit":"plain","min":0}` | true | — | Greatest pixels per unit at unit depth, rows / (2 tan(vertical fov / 2)); a build needs it. When written, needs eye_above. |

### `world_fixture`

Placement rules

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `pole` | `{"kind":"enum","values":["emitter","signal"]}` | true | — | Spacing class for pole fixtures. |
| `paints` | `{"kind":"list","of":{"kind":"tag"},"maxItems":64}` | true | — | Compatible model variants for deterministic paint selection. |
| `asset` | `{"kind":"asset"}` | false | — | Placed model or variant. |
| `role` | `{"kind":"tag"}` | false | — | Dressing role. |
| `half` | `{"kind":"vec2","unit":"none"}` | false | — | Planning half extents in metres. |
| `solid` | `{"kind":"number","unit":"none","min":5e-324}` | true | — | Walker obstruction height. |
| `mount` | `{"kind":"vec2","unit":"none"}` | true | — | Vertical mount interval in metres. |
| `hangs` | `{"kind":"bool"}` | true | `false` | Requires support above ground. |
| `underfoot` | `{"kind":"bool"}` | true | `false` | Does not block walkers. |
| `modern` | `{"kind":"bool"}` | true | `false` | Usable in modern streets. |
| `crown` | `{"kind":"bool"}` | true | `false` | Blocks tree crowns. |
| `glow` | `{"kind":"bool"}` | true | `false` | Emits local glow. |
| `light` | `{"kind":"record","schema":"fixture_light"}` | true | — | Point light. |
| `stop` | `{"kind":"record","schema":"fixture_stop"}` | true | — | Resident stop. |

### `yard_band`

Yard planting elevations

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `min` | `{"kind":"number","unit":"none"}` | true | — | Inclusive lower bound. |
| `below` | `{"kind":"number","unit":"none"}` | true | — | Exclusive upper bound. |

### `zone`

A district of a terrain. Set at and frame together so the zone origin has an explicit coordinate space.

| 필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명 |
| --- | --- | --- | --- | --- |
| `on` | `{"kind":"ref","target":"local"}` | false | — | Local terrain block that hosts this zone. |
| `scale` | `{"kind":"enum","values":["small","medium","large"]}` | false | — | Zone size class; central needs medium+. |
| `density` | `{"kind":"number","unit":"plain","min":0,"max":1}` | false | — | Share of each lot that the building covers, above 0 up to 1; 0.35 leaves a garden, 1 gives row houses. |
| `walk_width` | `{"kind":"number","integer":true,"unit":"plain","min":1,"max":16}` | true | — | Width in whole blocks of the walk to each door; required with a place block in the zone. |
| `walk_surface` | `{"kind":"ref","target":"export"}` | true | — | Pack surface of the walk to each door; required with a place block in the zone. |
| `size` | `{"kind":"vec2","unit":"block","min":0,"max":65536}` | true | — | Optional width and depth (w, d); omit size and at to cover the terrain. |
| `at` | `{"kind":"vec2","unit":"block","min":-32768,"max":32768}` | true | — | Optional 2D zone center (x, z) in blocks or metres; requires frame. |
| `frame` | `{"kind":"enum","values":["terrain","world"]}` | true | — | Coordinate space for zone at (terrain or world). |

<!-- ashfox:schema:end -->
