# 스프라이트 문법 레퍼런스

네이티브 스프라이트는 4×4 슈퍼샘플링 해석적 SDF와 OKLCH 재질 셰이더로 `64×64`, `128×128`, 또는 `256×256` 결정적 정사각형 PNG(기본 `128×128`)를 생성합니다. 지원 프로필은 `item`, `tile`, `icon`, `ui_9slice`, `crosshair`, `hud_bar`, `decal`입니다. CPU 오딧, `preview inspect`, 빌드 명령은 [스프라이트 제작](../guides/sprites.md)을 참고하세요.

## 루트와 리터럴 문법

`ashfox 1` 다음에 `sprite name { … }`를 씁니다. 루트 필수 속성은 `profile`, `canvas`이며 레이어는 원본 순서대로 이름 있는 선언입니다. `ui_9slice` 프로필은 `slice = (left, right, top, bottom);`(`px` 단위, 다른 프로필은 거부)가 필수이며, `{ nineSlice: { left, right, top, bottom } }` 메타데이터를 담은 `<target>.sprite.json`을 함께 출력합니다. `alpha`(`0..1`), 도형 `feather`(`px`), `clip_to` + `inset`은 내부 클리핑과 부드러운 알파 합성을 지원합니다.

| 형태        | 예제                                                      |
| ----------- | --------------------------------------------------------- |
| 대입        | `canvas = (128px, 128px);`                                |
| 중첩 레코드 | `shade { form = round; light = top_left; contrast = 2; }` |
| 목록        | `points = [(32px, 44px), (64px, 88px), (104px, 38px)];`   |
| 빈 목록     | `axis = [];`                                              |
| 참조        | `material = shared.steel;`                                |

좌표(`canvas`, `at`, `size`, `axis`, 도형 점·위치·반지름·두께)에는 부동소수점 `px` 값을 쓸 수 있습니다. `contrast`, `specular`, `amount`, `density`, `jitter`, `seed` 등 단위 없는 수치에는 `px`를 쓰지 않으며 백분율(`%`)은 비율 필드에 허용됩니다.

## 레이어 선언

레이어 ID는 고유(`[a-z][a-z0-9_]{0,47}`)하며 선언 순서대로 합성됩니다.

| 레이어                                                                                                 | 필드                                                                                                                                                | 의미                                                                                                  |
| ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `fill name`                                                                                            | `material`, `pattern`, 선택 `grain`, `alpha`                                                                                                        | 전체 캔버스를 심리스 래핑 패턴으로 채움 (`tile` 용도)                                                 |
| `rect`/`ellipse`/`circle`/`capsule`/`polygon`/`line`/`blade`/`arc`/`ring`/`star`/`bezier`/`patch name` | 도형 필드(`radius`, `from`/`to`, `rx`/`ry`), `material`, `shade`, 선택 `grain`, `mirror`, `pattern`, `clip`, `clip_to`, `inset`, `feather`, `alpha` | 4×4 슈퍼샘플링 해석적 SDF 도형을 직접 선언해 래스터화                                                 |
| `part name`                                                                                            | `mask`, `material`, `at`, `shade`, 선택 `grain`, `mirror`, `pattern`, `clip_to`, `inset`, `alpha`                                                   | 재사용 합성 SDF 마스크 명암 처리                                                                      |
| `pattern name`                                                                                         | `material`, `pattern`, 선택 `clip`, `clip_to`, `inset`, `alpha`                                                                                     | 2D 표면 패턴(`solid`, `gradient`, `blotch`, `stripe`, `brick`, `plank`, `voronoi`, `dither`, `crack`) |
| `outline name`                                                                                         | `mode` (`sel_out`, `dark`), `strength` (`1..3`), `inner_rim`                                                                                        | 거리장 기반 부드러운 실루엣 아웃라인과 좌상단 내측 림 하이라이트                                      |
| `erase name`                                                                                           | `shape` (`rect`, `ellipse`, `capsule`, `polygon`, `line`, `blade`, `arc`, `ring`, `star`, `bezier`, `patch`)                                        | 해석적 SDF로 내부 노치나 구멍 지우기                                                                  |

도형과 패턴 레이어에서는 `clip`을 명시했든 기본값을 사용하든 `clip_to`가 우선합니다. `clip_to`가 없으면 `clip = canvas;`는 투명한 픽셀에도 칠할 수 있고, `clip = occupied;`는 현재 캔버스의 알파에 비례해 적용 범위를 조절합니다. 도형의 기본값은 `canvas`, 패턴의 기본값은 `occupied`입니다.

`blotch` 패턴에서 `density = 0%;`이면 기본 재질이 그대로 보입니다. `density = 100%;`이면 노이즈 값이 가장 높은 지점을 포함해 레이어가 칠하는 모든 픽셀에 패턴이 적용됩니다.

### 표면 채널 및 합성 마스크

`export resource name : mask { size = (128px, 128px); capsule base { ... } }`로 SDF 도형들을 묶어 재사용 실루엣을 만듭니다. 모든 도형/패턴/파트 레이어는 `clip_to = layer_id;`와 선택적 `inset`으로 이전 레이어 내부에 100% 밀착 클리핑됩니다.

차가운 색조의 슬레이트 위에서 줄눈이 잘 보이도록 보로노이 경계에 따뜻한 색조의 줄눈 재질을 사용합니다.

{{source-code:0}}

스프라이트 `module` 안의 `export resource name : tile`은 `canvas`(기본 `64×64`), 단일 값 `roughness`, `metallic`, `normal_strength`를 받습니다. 월드 블록 지형 텍스처는 월드 아틀라스에서 `128×128` PBR(`BaseColor`, `Normal`, `ORM`, `Height`)로 수학적 합성됩니다.

## 재사용 선언과 OKLCH 램프

`sprite` 또는 `module` 내부에 `export resource name : mask`, `export resource name : material`, `export resource name : finish`를 선언합니다. 상대 경로 `import "./shared.ashfox" as shared;`를 지원합니다.

- `mode = auto; base = #rrggbb; preset = <preset>;`는 OKLCH 색조 이동 5단 램프를 자동 생성합니다(`warm`, `cool`, `metal`, `gem`, `wood`, `stone`, `organic`, `cloth`, `emissive`, `vivid`).
- `mode = explicit; colors = [#c0, #c1, #c2];` (또는 5색)은 sRGB 휘도가 감소하지 않아야 하며 양 끝 색이 달라야 합니다. 어두운 톤이 뭉개지지 않도록 상대 휘도 `0.14` 이상을 권장합니다.

## 명암과 입자

- `shade`: `form` (`flat`, `round`, `bevel`, `cylinder`, `facet`), 선택 `finish`(이 파일이나 가져온 모듈의 finish 이름). `finish`가 없는 조명 없는 `form = flat`은 `form`만 허용합니다. 조명이 적용되는 셰이드는 `light`(`top_left` 등 8방향)와 `contrast`(`0..3`)가 필수이며 선택 `specular`(`0..2`)를 받습니다. `bevel`/`cylinder`에는 `axis`(서로 다른 두 점)가 필수이고, `spine`이 있는 finish는 다른 폼에서도 `axis`를 받습니다. finish가 `spine`, `bevel`, `band` 중 하나를 선언하면 선택 `bevel_width`를 받습니다. 그 밖의 가장자리 폭은 finish가 있으면 `4px`, 평범한 `bevel`이면 `3px`입니다.
- `finish`: 명암 수치의 묶음이며, 생략한 항목은 평범한 명암 그대로입니다. `highlight { power = 1..128; strength = 0..1; tint = 0..1; }`는 반짝임을 정합니다(`tint`는 반짝임을 표면 색에 가깝게 하며, 기본 명암은 `20`, `0.14`, `0`). `transmission`(`0..1`)은 스치는 가장자리를 밝힙니다. `facet`(`0..1`)은 `bevel`을 뺀 모든 폼에서 그 반지름의 평평한 중심 둘레를 여덟 면으로 깎습니다. `bevel { profile = linear | round; depth = 0..1; }`은 원통 폼이거나 면을 깎거나 능선을 세우는 경우가 아니면 가장자리를 기울입니다. `spine { spread = 0..1; tilt = 0..1; glint = 0..1; rim = 0..1; }`은 칼날의 척추선이나 `axis`를 따라 능선을 세웁니다. `spread`는 가장자리 폭에 대한 능선 반폭, `tilt`는 옆면 기울기, `glint`는 능선의 반짝임이며, `rim`은 둘 다 없는 `flat` 폼의 가장자리를 둥글립니다. `band { groove = 0..1; spread = 0.01..1; tone = -4..4; }`는 명암을 가장자리 폭 안에 두고 그 폭의 `groove` 위치에 선을 냅니다.
- `std/sprite/finish`는 `metal`, `blade`, `glass`, `gem`, `emboss`, `gold`, `panel`을 내보냅니다.
- `grain`: `mode` (`none`, `clustered`, `soft`, `directional`), `directional`일 때 `axis` (`horizontal`, `vertical`, `diagonal`), `amount` (`0..2`), `seed` (`0..4294967295`).

## 완전한 재사용 스프라이트

`patch mark { at = (2px, 3px); rows = [".0.", "010", ".0."]; }`처럼 마스크에 픽셀을 그립니다. 정수 좌표는 왼쪽 위 모서리입니다. 행 수와 각 행의 너비는 1~256이며 모든 행의 너비가 같아야 합니다. `.`은 투명하고 `0`부터 `9`까지는 팔레트 인덱스입니다. `index = 0;`을 지정하면 해당 셀만 선택하며 생략하면 모든 불투명 셀을 선택합니다. 색상은 레이어의 재질로 정합니다.

`import "std/sprite/ui/badges" as badges;`로 가져온 뒤 `part`에서 `mask = badges.bezel;`로 속이 빈 테두리를 사용하세요. `std/sprite/ui/damage_font`를 `font`로 가져오면 `font.digit_7` 등의 마스크를 사용할 수 있습니다. `font.metrics.baseline`은 위에서 기준선까지의 거리이고 `font.metrics.advance`는 다음 글자까지의 가로 거리입니다. 단위는 픽셀입니다.

`badge.ashfox`로 저장하세요:

{{source-code:1}}

{{source-code:2}}

추가 재질과 타일·아이템 예제는 `docs/showcase/assets/sprites/`(`wayfinder_dial.ashfox`, `seed_pouch.ashfox`, `reed_mat.ashfox`)와 내장 `"std/sprite/..."` 모듈(`ashfox library std list sprite`), 여러 개를 묶어 출력하려면 [워크스페이스 설정](../guides/workspace.md)을 참고하세요.
