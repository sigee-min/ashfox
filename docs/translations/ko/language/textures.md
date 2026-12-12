# 모델 텍스처 스펙

모델 표면은 차트와 재질 ABI를 정의하는 계약과 재질·픽셀로 구현하는 구체 표면의 두 선언입니다. 독립적인 [스프라이트 문법](sprites.md)과는 다릅니다.

## 계약과 구현

| 범위 | 선언 | 요구사항 |
| --- | --- | --- |
| `surface contract Skin` | `chart name box { coverage = …; }` | `width`/`height` 선택; 생략 시 바인딩된 형상에서 추론 |
| 계약 | `material = opaque;` | `opaque`, `cutout`, `double` |
| `surface red: Skin` | `material = opaque;` | 계약 재질 구현 |
| 표면 | `texture atlas { … }` | 명시적인 텍스처 레시피 하나 |

[완전한 모델 표면](model.md#complete-source)에서 시작하세요. 너비·높이·원점에 [design 값](values.md)을 사용할 수 있습니다. 바인딩 시 차트 이름·coverage·재질을 검사하며 철자가 같다고 다른 계약이 같아지지는 않습니다.

## 텍스처 레시피 필드

| 문장 | 의미 |
| --- | --- |
| `atlas = (16px, 8px);` | 선택적 텍스처 크기. 각 축은 1~4,096 범위의 정수 텍셀로 지정합니다. 생략하면 결정적으로 자동 패킹합니다. |
| `density = 2;` | 선택적 아틀라스 PPU 배수(`1`, `2`, `4`; 기본 `1`, `creature`/`prop`은 `2` 권장) |
| `render_mode = emissive;` | 선택적 표면 셰이딩(`default` 또는 발광 코어·눈·룬용 `emissive`) |
| `background = shade;` | 차트 밖 팔레트 역할 |
| `background_alpha = 255;` | 정수 alpha `[0,255]` |
| `palette { shade = #2e2420; coat = ramp(#c94f2a, warm); }` | 단색, 3색 램프 `(#shadow, #base, #light)`, 또는 OKLCH 색조 이동 프리셋 `ramp(#hex, warm|cool|metal|gem|wood|stone|organic|cloth|emissive|vivid)` (어두운 색은 `luma >= 0.14` 권장) |
| `chart body box { fill = coat; }` | 차트 레시피; `origin` 생략 시 자동 패킹, 선택 `grain = clustered\|soft\|fur\|wood\|cloth\|brushed\|none;` |
| `material opaque { roughness = 0.72; metallic = 0.15; }` / `chart body box { fill = coat; roughness = 0.25; metallic = 0.92; roughness_variation = 0.08; }` | 선택적 PBR 파라미터: `roughness` (`0..1`, 기본 `0.88`), `metallic` (`0..1`, 기본 `0.0`), `roughness_variation` (`0..0.3`). 균일 표면은 스칼라 glTF 계수만 출력하며 혼합 PBR은 아틀라스당 공용 MetallicRoughness+AO PNG 하나를 합성(추가 드로우 콜 0) |
| `grain clustered\|soft\|fur\|wood\|cloth\|brushed\|none { seed = 23; }` | 선택적 텍스처 기본 grain (`seed` 선택; 생략 시 `none`) |
| `tone voxel\|painterly;` | 조명을 받지 않는 `render_mode = emissive` 텍스처용 선택적 셰이딩 모드(`voxel` 방향성 플랫 톤 또는 `painterly` 형태 추종 그라디언트). 조명을 받는 텍스처는 엔진이 면 법선으로 음영을 처리하므로 무시합니다 |
| `stamp eye { pixels = "ee/e."; e = shade; }` | 재사용 픽셀 기호 |

형상은 `surface = skin.body;`로 required surface 포트와 chart를 참조합니다. 큐브·평면마다 정확히 하나가 필요합니다. 계약에 차트 크기를 명시한 경우 `(w, h, d)` 박스는 `(2*w + 2*d, h + d)`와 일치해야 하며, 크기와 원점을 생략하면 컴파일러가 정확한 전개도를 추론해 결정적으로 패킹합니다.

`opaque` coverage는 불투명 픽셀, `binary`는 투명·불투명, `optional`은 필수 커버리지를 완화합니다. 재질과 함께 선택하세요. `cutout`·`double`은 명시적 재질이며 임의 분수 alpha 혼합의 별칭이 아닙니다.

## 면·패턴·커버리지

box 차트 면은 `north`, `south`, `east`, `west`, `up`, `down`입니다. `face <dir> { ... }` 안에서 `fill = <role>;` 재정의, `mirror = <other-dir>;` 수평 미러링, `grain = clustered|soft|none;` 설정을 할 수 있습니다. 면 로컬 스탬프 좌표는 아틀라스 원점이 아니라 해당 면의 왼쪽 위에서 시작합니다.

차트나 면은 다섯 가지 결정적 패턴을 지원합니다:

| 패턴 | 필수 및 선택 속성 | 용도 |
| --- | --- | --- |
| `pattern blotch` | `paint`, `scale` (`vec3<texel>` 1–128), `density` (`ratio` 0–1), `phase` | 유기적 털·돌 얼룩 클러스터 |
| `pattern gradient` | `to`, `axis` (`u\|v\|x\|y\|z`), 선택 `from`, `space` (`local\|model`), `soft` (`ratio`) | 2px 클러스터 형태 전환(배·등·모델 전체 명암) |
| `pattern border` | `paint`, 선택 `width` (`1px`–`16px`), `edges` (`all\|top\|bottom\|sides`) | 테두리, 벨트, 갑옷 외곽선, 목재 프레임 |
| `pattern stripe` | `paint`, `axis` (`u\|v\|x\|y\|z`), `period`, 선택 `width`, `phase` | 깃털, 갈비뼈, 줄무늬, 판자 |
| `pattern edge` | `paint`, 선택 `width`, `mode` (`highlight\|darken`) | 칠해진 차트 영역의 상단/좌측 림 또는 틈새 강조 |
| `pattern ao` | 선택 `strength` (`ratio` 0–1), `radius` (`unit` 또는 `texel` <= 16) | 인접 형상 기반 3D 접촉 앰비언트 오클루전 |

`blotch`, `gradient`, `border`, `stripe`, `edge` 패턴은 `stamp` 배치 앞에 와야 합니다. `ao`는 CPU에서 3D 틈새 차폐를 누적합니다. 조명을 받는 텍스처는 ORM 맵의 차폐 채널에만 담고, 조명을 받지 않는(`emissive`) 텍스처는 `grain` 전 `tone`과 함께 기본 색에 굽습니다.

flat 차트는 `mask { … }`로 픽셀을 선택합니다. 계약이 `binary`이면 필수이고 `optional`이면 선택이며 `opaque`이면 사용할 수 없습니다.
좌표는 계약 텍셀 단위입니다. `density`는 샘플 간격을 바꾸며 텍셀 중심의 부호 있는 거리가 0 이하일 때 포함됩니다.

```text
chart mane flat {
  mask {
    capsule lock { from = (3px, 1px); to = (8px, 11px); radius = 2px; mirror = x; }
    rect trim { mode = subtract; x = 0px; y = 10px; width = 12px; height = 2px; }
  }
}
```

`rect`(선택 속성 `radius`, `chamfer`), `ellipse`, `circle`, `capsule`, `polygon`, `arc`, `ring`, `star`, `line`, `path`(베지어 제어점 3개 또는 4개와 두께)를 사용할 수 있습니다.
선언 순서대로 `mode = add`(기본값), `subtract`, `intersect`를 적용합니다. `repeat { count = 3; step = (2px, 0px); }`는 원본을 포함해 3개를 배치합니다. `mirror = x` 또는 `mirror = y`로 차트 중심을 기준으로 그룹을 반사합니다.
각 도형과 최종 마스크는 한 텍셀 이상을 포함해야 합니다. 모듈 안에 `export mask Crest { … }`를 선언하고 `plumes`로 가져오면 차트에서 `mask = plumes.Crest;`로 참조합니다.

## 스탬프

레시피에서 한 번 정의하고 box의 face 안이나 flat chart에 직접 배치합니다. `pixels`는 `/`로 나눈 같은 너비 행의 문자열입니다. `.`은 투명, 소문자·숫자는 팔레트 매핑입니다. 쓰인 기호마다 정확히 한 매핑이 필요하고 사용하지 않는 매핑은 거부합니다.

같은 레시피 안의 조각입니다.

{{source-code:0}}

| 배치 속성 | 값과 의미 |
| --- | --- |
| `at` | anchor·offset 대신 명시적인 `vec2<texel>` |
| `anchor` | `top_left`, `top`, `top_right`, `left`, `center`, `right`, `bottom_left`, `bottom`, `bottom_right` |
| `offset` | anchor 사용 시 필수, 부호 있는 texel, 오른쪽·아래가 양수 |
| `flip` | 기본 `none`, `x`, `y`, `xy`, 사각형 안 내용 반사 |
| `protect` | 기본 `true` (스탬프 셀 보호), `false` (tone/grain 변조 허용), 또는 음이 아닌 `texel` 여백 |

배치는 스탬프를 확대하지 않습니다. 전체 스탬프·보호 사각형이 면 안에 있어야 합니다. 반 texel에 걸친 중앙 배치는 반올림하지 않고 실패합니다. flip은 내용만 바꾸며 이후 명시적 스탬프는 보호 픽셀에도 덧칠할 수 있습니다.
