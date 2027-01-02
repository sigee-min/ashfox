# 모델 텍스처 스펙

구체 표면은 텍스처와 재질을 정의합니다. 공유 계약 이름이 없으면 차트에서 계약을 추론합니다. 마스크가 있는 차트는 `binary`, 그 외에는 `opaque`가 기본입니다. 상속, 색조, 패턴 교체는 [차트 스타일 재사용하기](../guides/models.md#reuse-a-chart-style)를 참고하세요. blotch 패턴의 기본 크기는 축마다 한 텍셀이며 위상은 0입니다.

## 계약과 구현

| 범위                               | 선언                                         | 요구사항                                    |
| ---------------------------------- | -------------------------------------------- | ------------------------------------------- |
| `resource Skin : surface_contract` | `chart name { layout = box; coverage = …; }` | `size` 선택; 생략 시 바인딩된 형상에서 추론 |
| 계약                               | `material = opaque;`                         | `opaque`, `cutout`, `double`                |
| `surface red: Skin`                | `material = opaque;`                         | 계약 재질 구현                              |
| 표면                               | `texture atlas { … }`                        | 명시적인 텍스처 레시피 하나                 |

[완전한 모델 표면](model.md#complete-source)에서 시작하세요. 너비·높이·원점에 [design 값](values.md)을 사용할 수 있습니다. 바인딩 시 차트 이름·coverage·재질을 검사하며 철자가 같다고 다른 계약이 같아지지는 않습니다.

## 텍스처 레시피 필드

| 문장                                                                                                                                                                  | 의미                                                                                                                                                                                                                                                 |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `atlas = (16px, 8px);`                                                                                                                                                | 선택적 텍스처 크기. 각 축은 1~4,096 범위의 정수 텍셀로 지정합니다. 생략하면 결정적으로 자동 패킹합니다.                                                                                                                                              |
| `density = 2;`                                                                                                                                                        | 선택적 아틀라스 PPU 배수(`1`, `2`, `4`; 기본 `1`, `creature`/`prop`은 `2` 권장)                                                                                                                                                                      |
| `render_mode = emissive;`                                                                                                                                             | 선택적 표면 셰이딩(`default` 또는 빛을 반사하는 발광 물체용 `emissive`)                                                                                                                                                                              |
| `emission_only = 12;`                                                                                                                                                 | 불꽃처럼 빛을 반사하지 않는 면에서 `render_mode` 대신 사용합니다. Three.js와 Bevy는 톤 매핑 전에 텍셀의 선형 RGB에 양의 정수를 곱합니다. 조명이 꺼지면 이 면은 화면과 깊이 버퍼, 그림자에서 사라집니다. 조명 출력은 그대로 유지됩니다.               |
| `background = shade;`                                                                                                                                                 | 바탕의 팔레트 역할. 차트가 배치되면 바탕 색은 가장 가까운 사용 픽셀을 반복함                                                                                                                                                                         |
| `background_alpha = 255;`                                                                                                                                             | 정수 alpha `[0,255]`                                                                                                                                                                                                                                 |
| `palette { shade = #2e2420; coat = ramp(#c94f2a, ramps.warm); }`                                                                                                      | 단색, 세 단계 색상 튜플 또는 가져온 OKLCH 프로필을 사용합니다. 가운데 단계는 기본 색상을 그대로 유지합니다. `import "std/core/palette/ramps" as ramps;`                                                                                              |
| `chart body { layout = box; fill = coat; }`                                                                                                                           | 차트 레시피; `at` 생략 시 자동 패킹, 선택 `grain`은 [grain 리소스](#grain-resources) 또는 `none`                                                                                                                                                     |
| `material opaque { roughness = 0.72; metallic = 0.15; }` / `chart body { layout = box; fill = coat; roughness = 0.25; metallic = 0.92; roughness_variation = 0.08; }` | 선택적 PBR 파라미터: `roughness` (`0..1`, 기본 `0.88`), `metallic` (`0..1`, 기본 `0.0`), `roughness_variation` (`0..0.3`). 균일 표면은 스칼라 glTF 계수만 출력하며 혼합 PBR은 아틀라스당 공용 MetallicRoughness+AO PNG 하나를 합성(추가 드로우 콜 0) |
| `grain grains.clustered { seed = 23; }`                                                                                                                               | 선택적 텍스처 기본 grain: 리소스 또는 `none` (`seed` 선택; 생략 시 `none`)                                                                                                                                                                           |
| `tone voxel\|painterly;`                                                                                                                                              | `render_mode = emissive` 텍스처용 선택적 셰이딩 모드(`voxel` 방향성 플랫 톤 또는 `painterly` 형태 추종 그라디언트). 조명을 받는 텍스처는 엔진이 면 법선으로 음영을 처리하므로 무시합니다                                                             |
| `stamp eye { size = (2px, 2px); rect shade { at = (0px, 0px); size = (2px, 1px); fill = shade; } dot shade_2 { at = (0px, 1px); fill = shade; } }`                    | 재사용 도형 스탬프                                                                                                                                                                                                                                   |

타일의 `surface_texture`와 `leaf_cluster`에서도 `profile = ramps.cool; ramp = [#88aabb];`로 세 단계를 만들 수 있습니다. 같은 파일의 `ramp_profile`은 이름만 씁니다.

형상은 `surface = skin.body;`로 required surface 포트와 chart를 참조합니다. 큐브·평면마다 정확히 하나가 필요합니다. 계약에 차트 크기를 명시한 경우 `(w, h, d)` 박스는 `(2*w + 2*d, h + d)`와 일치해야 하며, 크기와 원점을 생략하면 컴파일러가 정확한 전개도를 추론해 결정적으로 패킹합니다.

`opaque` coverage는 불투명 픽셀, `binary`는 투명·불투명, `optional`은 필수 커버리지를 완화합니다. 재질과 함께 선택하세요. `cutout`·`double`은 명시적 재질이며 임의 분수 alpha 혼합의 별칭이 아닙니다.

차트는 스타일이나 텍스처에서 재질을 상속하며 이름은 재질에 영향을 주지 않습니다. 작성한 `metallic`과 `roughness` 값은 그대로 유지됩니다.

모델이나 차트의 이름을 바꿀 때 아틀라스 배치, 그레인, 페인트 디테일 ID를 유지하려면 각 차트에 고유한 `paint_key`를 지정하세요. 예를 들어 `chart frame:enamel { paint_key=vehicle__panel; }`은 페인트 ID `vehicle:panel`을 유지합니다. 밑줄 두 개로 네임스페이스를 구분합니다. 키가 없으면 지오메트리에서 처음 사용한 순서로 ID를 정하므로 차트 이름을 바꿔도 ID가 유지됩니다. 파트 순서를 변경할 때는 명시적인 키를 사용하세요.

## grain 리소스

grain 리소스는 표면이 램프 안에서 어떻게 변하고 그 요철이 빛을 어떻게 받는지 선언합니다.
차트, 면, 스타일, 텍스처는 다른 리소스처럼 이름으로 참조합니다. `std/model/grain`은
`clustered`, `soft`, `fur`, `wood`, `cloth`, `brushed`를 제공합니다:
`import "std/model/grain" as grains;` 다음에 `grain = grains.brushed;`를 씁니다. 직접 만든
모듈은 자체 이름으로 질감을 선언합니다:

```ashfox
ashfox 1
module finishes {
  export resource scuffed : grain {
    tone bands { cell = (5, 1, 1); salt = 7; cut = 0.18; }
    relief fibers { axis = v; }
    normal_strength = 0.3;
  }
}
```

| 부분                                        | 필드                                                                                                                     |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `tone cluster`                              | `cell`, `mid_cell`: 1–64 texel `vec3`; `mid_cell`은 중간 톤 texel의 덩어리 크기                                          |
| `tone blur`                                 | `radius`(0–2 texel `vec3`), `salt`, `cut`(0–1); 긴 축 방향으로 노이즈가 늘어남                                           |
| `tone bands`                                | `cell`(1–64 texel `vec3`), `salt`, `cut`(0–0.5), 선택 `checker`; 축 크기가 다르면 방향이 생김                            |
| `relief fbm`, `voronoi`, `strata`, `fibers` | 선택 `scale`(1–64, 기본 1), `axis`(`u`, `v`, `both`, 기본 `u`). `octaves`(1–4, 기본 3)는 `fbm`에서만 지정할 수 있습니다. |
| `normal_strength`                           | 0–1, 기본 0; 차트나 material 값이 우선                                                                                   |

각 부분은 선택이며 `salt`는 노이즈 흐름을 고릅니다. tone이 없으면 램프 단계가 바뀌지
않습니다. relief가 없으면 `roughness_variation`은 scale 3, octave 2의 `fbm`을 샘플링합니다.
`none`은 아무것도 선언하지 않은 표면입니다. PBR 값이 없는 표면은 무광 비금속
(`roughness` 0.89, `metallic` 0)입니다.

## 면·패턴·커버리지

box 차트 면은 `north`, `south`, `east`, `west`, `up`, `down`입니다. `face <dir> { ... }` 안에서 `fill = <role>;` 재정의, `mirror = <other-dir>;` 수평 미러링, `grain`에 grain 리소스나 `none`을 설정할 수 있습니다. 면 로컬 스탬프 좌표는 아틀라스 원점이 아니라 해당 면의 왼쪽 위에서 시작합니다.

차트나 면은 다섯 가지 결정적 패턴을 지원합니다:

| 패턴               | 필수 및 선택 속성                                                                       | 용도                                           |
| ------------------ | --------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `pattern blotch`   | `paint`, `scale` (`vec3<texel>` 1–128), `density` (`ratio` 0–1), `phase`                | 유기적 털·돌 얼룩 클러스터                     |
| `pattern gradient` | `to`, `axis` (`u\|v\|x\|y\|z`), 선택 `from`, `space` (`local\|model`), `soft` (`ratio`) | 2px 클러스터 형태 전환(배·등·모델 전체 명암)   |
| `pattern border`   | `paint`, 선택 `width` (`1px`–`16px`), `edges` (`all\|top\|bottom\|sides`)               | 테두리, 벨트, 갑옷 외곽선, 목재 프레임         |
| `pattern stripe`   | `paint`, `axis` (`u\|v\|x\|y\|z`), `period`, 선택 `width`, `phase`                      | 깃털, 갈비뼈, 줄무늬, 판자                     |
| `pattern edge`     | `paint`, 선택 `width`, `mode` (`highlight\|darken`)                                     | 칠해진 차트 영역의 상단/좌측 림 또는 틈새 강조 |
| `pattern ao`       | 선택 `strength` (`ratio` 0–1), `radius` (`unit` 또는 `texel` <= 16)                     | 인접 형상 기반 3D 접촉 앰비언트 오클루전       |

`blotch`, `gradient`, `border`, `stripe`, `edge` 패턴은 `stamp` 배치 앞에 와야 합니다. `ao`는 CPU에서 3D 틈새 차폐를 누적합니다. 조명을 받는 텍스처는 ORM 맵의 차폐 채널에만 담고, 조명을 받지 않는(`emissive`) 텍스처는 `grain` 전 `tone`과 함께 기본 색에 굽습니다.

flat 차트는 `mask { … }`로 픽셀을 선택합니다. 계약이 `binary`이면 필수이고 `optional`이면 선택이며 `opaque`이면 사용할 수 없습니다.
좌표는 계약 텍셀 단위입니다. `density`에 따라 샘플 중심 간의 간격이 달라집니다. 샘플 중심에서 계산한 부호 있는 거리가 0 이하이면 해당 샘플은 도형 안에 있습니다.

{{source-code:0}}

`rect`(선택 속성 `radius`, `chamfer`), `ellipse`, `circle`, `capsule`, `polygon`, `arc`, `ring`, `star`, `line`, `path`(베지어 제어점 3개 또는 4개와 두께)를 사용할 수 있습니다.
이름을 지정한 각 도형에 선언 순서대로 `mode = add`(기본값), `subtract`, `intersect`를 적용합니다. `repeat { count = 3; step = (2px, 0px); }`는 원본을 포함해 3개를 배치합니다. `mirror = x` 또는 `mirror = y`로 차트 중심을 기준으로 그룹을 반사합니다.
각 도형과 최종 마스크는 샘플을 하나 이상 포함해야 합니다.

마스크를 공유하려면 모듈 안에 `export resource Crest : mask { … }`를 선언하세요. 모듈을 `plumes`로 가져온 뒤 차트에서 `mask = plumes.Crest;`로 참조하세요.

## 스탬프

레시피에서 한 번 정의하고 box의 face 안이나 flat chart에 직접 배치합니다. `size`는 양의 정수 px 쌍이며 최대 16,384텍셀입니다. 도형마다 이름과 팔레트 역할인 `fill`을 지정합니다. 차트 마스크와 같은 좌표계를 사용하며 선언 순서대로 칠합니다. 칠하지 않은 텍셀은 투명합니다. `dot`은 `at`에 지정한 정수 좌표의 텍셀 하나를 칠합니다. `subtract`는 도형 안의 색을 지우고 `intersect`는 도형 안에 있는 기존 색만 남깁니다.

모듈에서 `export resource glint : stamp { params { ink = color; } size = (1px, 1px); dot light { at = (0px, 0px); fill = ink; } }`를 선언할 수 있습니다. 모듈을 `face`로 가져온 뒤 텍스처에서 `stamp highlight = face.glint(white);`처럼 매개변수 순서대로 팔레트 역할을 전달합니다.

같은 레시피 안의 조각입니다.

{{source-code:1}}

| 배치 속성 | 값과 의미                                                                                          |
| --------- | -------------------------------------------------------------------------------------------------- |
| `at`      | anchor·offset 대신 명시적인 `vec2<texel>`                                                          |
| `anchor`  | `top_left`, `top`, `top_right`, `left`, `center`, `right`, `bottom_left`, `bottom`, `bottom_right` |
| `offset`  | anchor 사용 시 필수, 부호 있는 texel, 오른쪽·아래가 양수                                           |
| `flip`    | 기본 `none`, `x`, `y`, `xy`, 사각형 안 내용 반사                                                   |
| `protect` | 기본 `true` (스탬프 셀 보호), `false` (tone/grain 변조 허용), 또는 음이 아닌 `texel` 여백          |

배치는 스탬프를 확대하지 않습니다. 전체 스탬프·보호 사각형이 면 안에 있어야 합니다. 반 texel에 걸친 중앙 배치는 반올림하지 않고 실패합니다. flip은 내용만 바꾸며 이후 명시적 스탬프는 보호 픽셀에도 덧칠할 수 있습니다.

## 색 채널

`channel`로 선언한 팔레트 역할은 실행 중에 인스턴스마다 다른 색을 받습니다.

```text
palette { shirt = channel(ramp(#c94f2a, ramps.warm)); trim = channel(#c94f2a); }
```

역할 이름이 곧 채널 이름이며, 그 역할을 쓰는 모든 칠이 채널에 속합니다. 기본색이
같은 두 역할도 두 채널로 남고, `channel`이 없는 역할은 고정색입니다. 한 모델에서
같은 이름을 선언한 표면들은 채널을 공유하므로 기본색이 같아야 합니다. 모델 하나에
채널은 최대 51개입니다. 새 색은 저작한 명암 단계를 OKLCH에서 유지하며, 기본색은
저작한 색을 그대로 씁니다.

Three.js에서는 액터와 군중의 각 구성원에 `colors`가 있습니다.
`actor.colors.set({ shirt: '#2a6fc9' })`, `crowd.colors(3).reset()`처럼 씁니다.
Bevy에서는 모델이 준비되면 모델 루트에 `AshfoxColors` 컴포넌트가 생깁니다.
`colors.set(&[("shirt", "#2a6fc9")])?`처럼 씁니다. 모르는 이름이나 `#rrggbb`가 아닌
값이 하나라도 있으면 아무것도 바뀌지 않습니다. 색은 그 이름을 가진 모든 부착
조각에 적용되며 자세, 표정, 단계와 무관합니다. 색이 다른 인스턴스도 지오메트리,
머티리얼, 텍스처를 공유합니다. Bevy 군중 배치는 저작한 색으로 그립니다.

## 표면 효과

재사용할 표면의 재질 블록에 효과를 선언합니다. 아래 순서대로 단위 없는 수를 씁니다. 색은 선형 sRGB입니다. sRGB 성분 c가 0.04045 이하면 c / 12.92, 그보다 크면 ((c + 0.055) / 1.055)의 2.4제곱으로 변환합니다.

첫 튜플은 기본값입니다. 트랙은 절대 시간(초)과 제어값을 담은 튜플을 이어 씁니다. 시간은 0 이상이며 엄격히 증가해야 합니다. 첫 키 전에는 기본값, 마지막 키 이후에는 마지막 값을 유지합니다. 키 사이에서 마스크는 계단식으로, 나머지는 선형으로 보간합니다. 분해 임계값 1은 모든 텍셀을 숨깁니다. 발광은 위상 0에서 가장 밝습니다. 스크롤은 선택된 면 안에서 반복됩니다. 발광 전용 표면에는 효과를 지정할 수 없습니다.

```text
material opaque {
  hit_flash = ((1, 0.4, 0, 0), (0, 1, 0.4, 0, 1), (0.3, 1, 0.4, 0, 0));
  uv_scroll = (0.25, 0);
}
```

<!-- ashfox:effects:start -->

| 슬롯             | 값           | 범위   | 중립값 | 단위                                 |
| ---------------- | ------------ | ------ | ------ | ------------------------------------ |
| `dissolve`       | `threshold`  | 0–1    | 0      | ratio                                |
| `dissolve`       | `edge_width` | 0–1    | 0      | ratio                                |
| `dissolve`       | `red`        | 0–1    | 0      | linear                               |
| `dissolve`       | `green`      | 0–1    | 0      | linear                               |
| `dissolve`       | `blue`       | 0–1    | 0      | linear                               |
| `dissolve`       | `mask`       | 0–2    | 0      | 0 noise, 1 alpha, 2 linear luminance |
| `hit_flash`      | `red`        | 0–1    | 0      | linear                               |
| `hit_flash`      | `green`      | 0–1    | 0      | linear                               |
| `hit_flash`      | `blue`       | 0–1    | 0      | linear                               |
| `hit_flash`      | `mix`        | 0–1    | 0      | ratio                                |
| `outline`        | `width`      | 0–16   | 0      | screen px                            |
| `outline`        | `red`        | 0–1    | 0      | linear                               |
| `outline`        | `green`      | 0–1    | 0      | linear                               |
| `outline`        | `blue`       | 0–1    | 0      | linear                               |
| `fresnel`        | `exponent`   | 0–64   | 0      | power (0 off)                        |
| `fresnel`        | `red`        | 0–1    | 0      | linear                               |
| `fresnel`        | `green`      | 0–1    | 0      | linear                               |
| `fresnel`        | `blue`       | 0–1    | 0      | linear                               |
| `uv_scroll`      | `u`          | -64–64 | 0      | tiles/s                              |
| `uv_scroll`      | `v`          | -64–64 | 0      | tiles/s                              |
| `emissive_pulse` | `intensity`  | 0–64   | 0      | linear gain                          |
| `emissive_pulse` | `frequency`  | 0–64   | 0      | Hz                                   |
| `emissive_pulse` | `phase`      | 0–1    | 0      | cycles                               |

<!-- ashfox:effects:end -->

Three.js에서는 복제한 모델에 `bindAshfoxMaterialEffects(root)`를 호출하고 `surfaces`에서 이름을 골라 `set(surface, slot, controls)`로 제어합니다. Bevy에서는 `MaterialEffectsPlugin`을 추가하고 재질 부가 정보를 `MaterialEffects::read`로 읽어 메시 엔티티에 삽입한 뒤 `set(MaterialControl::...)`로 제어합니다. `seek(seconds)`로 시간을 지정하고 `reset()`으로 초기화합니다. Three.js의 `dispose()` 또는 Bevy 컴포넌트 제거로 바인딩을 해제합니다.
