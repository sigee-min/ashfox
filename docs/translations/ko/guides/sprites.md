# 아이템 스프라이트와 타일 만들기

스프라이트 원본은 아이템, 심리스 타일, 아이콘, UI 9-슬라이스 패널(`ui_9slice`), 크로스헤어(`crosshair`), HUD 바(`hud_bar`), 소프트 알파 데칼(`decal`)용 정사각형 PNG(`64×64`, `128×128`, 또는 `256×256`, 기본 `128×128`)를 4×4 슈퍼샘플링 해석적 SDF와 OKLCH 재질 셰이더로 결정론적으로 생성하며, CPU 품질 오딧과 4분할 `preview inspect { sheet = inspect; }` 시트를 제공합니다.

## 완전한 스프라이트 빌드하기

상위 워크스페이스가 없는 폴더에 다음 완전한 원본을 `gem.ashfox`로 저장하세요:

{{source-code:0}}

{{source-code:1}}

응답의 실제 export 디렉터리 안에 `gem.png`가 생성됩니다. `build` 전달 게이트는 `audit.passed === true` (`score >= 75`, 권장 `>= 85`)를 검증합니다.

## OKLCH 램프, 도형, 패턴, 아웃라인

- **직접 SDF 도형과 `part`**: 4×4 슈퍼샘플링 `rect`(선택 `radius` 또는 `chamfer`), `ellipse`, `circle`, `capsule`, `polygon`, `line`, `blade`, `arc`, `ring`, `star`, `bezier`, `badge` 도형 블록이나 재사용 합성 `part` 마스크로 실루엣을 구성하고 `flat`, `round`, `bevel`, `cylinder`, `facet` 명암과 물리 기반 `model` 셰이더(`metal`, `blade`, `glass`, `gem`, `emboss`, `gold`, `ui_9slice`)를 적용합니다.
- **내부 클리핑 (`clip_to`)**: 앞서 그린 레이어의 실루엣 안에 액체, 문장 무늬, 미니맵 경로 등을 그릴 수 있습니다. 필요하면 `inset`으로 클리핑 경계를 조절하세요.
- **OKLCH 램프**: `ramp { mode = auto; base = #...; preset = ...; }`는 10개 프리셋(`warm`, `cool`, `metal`, `gem`, `wood`, `stone`, `organic`, `cloth`, `emissive`, `vivid`)을 사용해 기본색은 그대로 유지하면서 하이라이트는 따뜻하게, 그림자는 차갑게 색조가 연속적으로 변하는 램프를 자동으로 만듭니다.
- **`sel_out` & `inner_rim`**: `outline` 레이어가 검은 단색 테두리 대신 거리장에 기반한 부드러운 선택적 외곽선(`strength = 1..3`)과 왼쪽 위 안쪽 가장자리의 은은한 하이라이트를 그립니다.
- **심리스 타일 (`profile = tile`)**: `fill`·`pattern` 레이어(`brick`, `plank`, `voronoi`, `blotch`, `stripe`, `gradient`, `dither`, `crack`)는 캔버스 경계를 토로이달 래핑하여 이음새 없이 타일링됩니다. 줄무늬 축을 따라 잰 캔버스 길이는 줄무늬 주기의 배수여야 합니다(대각선은 두 축 모두). 캔버스 너비는 벽돌 너비의 배수여야 하며 캔버스 높이는 벽돌이나 판자 높이의 배수여야 합니다. 벽돌을 엇갈려 배치할 때는 행 수가 짝수여야 합니다. 선형 타일 그라디언트는 중앙까지 증가한 뒤 반대쪽 가장자리에서 시작값으로 돌아옵니다.

`docs/showcase/assets/sprites/wayfinder_dial.ashfox`, `seed_pouch.ashfox`, `reed_mat.ashfox`, `stitched_panel.ashfox`(`ui_9slice` + `slice = (18px, 18px, 18px, 18px)`), `shell_badge.ashfox`(`icon`)와 내장 표준 라이브러리(`ashfox library std list sprite`: `std/sprite/ui/*`, `std/sprite/decal/*` 포함)에서 전체 예제를 확인할 수 있습니다. 워크스페이스에서 여러 스프라이트가 공유하는 프로젝트 모듈은 `assets/module/` 아래에 둡니다.

기본 `standard` 모델은 `form = flat`일 때 조명 없이 중간색을 렌더링하며(조명 없는 평면 셰이딩에서는 `light`, `contrast`, `specular`를 생략해야 하고 지정하면 거부됩니다), `contrast = 0`일 때도 중간색을 렌더링합니다. 조명이 적용되는 표면(`flat`이 아닌 `standard` 또는 다른 재질 모델의 모든 `form`)에서는 `light`로 조명 방향을, `contrast`(0–3)로 명암 차이를, 선택 `specular`(0–2, 기본값 0)로 하이라이트 강도를 조절합니다. 재질 셰이더는 가장 낮은 설정에서도 재질 고유의 반사를 유지하며, `form`이 재질 조명에 굴곡을 더하고 `flat`은 재질 조명만 적용합니다.

`bevel`과 `cylinder`는 서로 다른 두 `axis` 점으로 굴곡 방향을 정하며 캡슐, 선, 칼날은 양 끝점에서 축을 얻을 수 있습니다. `metal`과 `blade`는 비축 폼(`flat`, `round`, `facet`)에서도 선택 `axis`로 능선의 위치와 방향을 정할 수 있으며, 다른 모델은 `bevel`과 `cylinder` 외의 폼에서 `axis`를 거부합니다. 선택 필드 `bevel_width`는 `metal`, `blade`, `emboss`, `gold`, `ui_9slice`의 테두리나 능선 폭을 픽셀 단위로 조절합니다. `standard`, `glass`, `gem`, `crystal` 모델에서는 사용할 수 없습니다.

## 픽셀 리뷰하기

{{source-code:2}}

`preview inspect { sheet = inspect; }`는 브라우저 없이 CPU에서 512×512 4분할 리뷰 시트를 렌더링합니다:

- **아이템 / 아이콘 / 데칼**: `1x + 확대 미리보기`, `실루엣`, `명도(휘도)`, `팔레트 + 오딧 점수`
- **타일**: `1x 원본`, `3×3 심리스 타일링`, `명도(휘도)`, `팔레트 + 오딧 점수`

`stage` (`final`, `silhouette`, `shade`, `grain`)와 `scale` 미리보기 필드는 [관찰 제어](observe.md), 게임 엔진 및 Minecraft 연결은 [게임 에셋](game-assets.md)과 [Minecraft 팩](minecraft-packs.md)을 참고하세요.

## 월드 식물 셀 등록하기

다음 64×64 스프라이트를 `assets/sprites/flora/frond.ashfox`로 저장합니다.

```ashfox
ashfox 1
sprite frond {
  profile = item;
  canvas = (64px, 64px);
  export resource jade : material { ramp { mode = auto; base = #509a44; preset = organic; } }
  capsule leaf {
    from = (32px, 54px); to = (22px, 12px); radius = 8px;
    material = jade;
    shade { form = round; light = top_left; contrast = 2; }
  }
}
```

같은 폴더에 `catalog.ashfox`를 만들고 첫 줄에 `ashfox 1`, 둘째 줄에 `module catalog { import "./frond.ashfox" as quartz_sedge; }`를 작성합니다.

각 별칭은 월드 식물 아틀라스의 새 셀 이름입니다. 표준 슬롯 뒤에 import 순서대로 셀을 배치하며 표준 셀을 포함해 최대 36개까지 지원합니다. 표준 스프라이트를 교체하려면 `assets/sprites/flora/<standard_id>.ashfox`를 직접 제공합니다. 그 외 스프라이트는 등록해야 아틀라스에 포함됩니다. 셀을 등록하면 텍스처 슬롯이 할당되며 생물군계별 배치는 그대로 유지됩니다.
