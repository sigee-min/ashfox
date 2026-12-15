# 스타일라이즈드 VFX 제작과 검토

네이티브 `.ashfox` 원본(`ashfox 1`, `vfx <id>`)으로 스타일라이즈드 게임용 이펙트를 작성하고 CLI로 컴파일합니다. 각 이펙트는 3종 런타임 산출물(`KHR_materials_unlit`·`extras.ashfoxBlendMode`를 포함한 `.glb`, 셰이더·타이밍 레시피 `.vfx.json`, `<target>.bedrock/` 아래의 Bedrock 리소스 팩 조각: `particles/*.particle.json`과 이들이 참조하는 `textures/particle/*.png` 스프라이트)을 출력하며 필요 시 2D 플립북 시트(`sheet = flipbook`)를 생성합니다.

## 스타일라이즈드 VFX 작성하기

{{source-code:0}}

{{source-code:1}}

`loop = loop`이면 클립의 시작과 끝에서 각 요소의 크기 배율과 알파를 곱한 값을 비교합니다. 요소가 `time` 구간 밖에 있으면 이 값은 0입니다. 따라서 클립 중간에 나타났다가 사라지는 섬광은 불투명하게 시작해 완전히 투명해져도 반복 경계 검사를 통과합니다.

## 구성, 블렌드 및 런타임 예산

1. **층위 가독성**: 선명한 지오메트리 요소(`slash_arc`, `ribbon`, `ring`, `beam`, `dome`)와 결정적 `emitter` 입자 방출, 단계화된 팔레트(`core` -> `mid` -> `edge` -> `smoke`), 날카로운 디졸브 실루엣(`voronoi`, `simplex`, `directional_wipe`, `radial_noise`)을 조합하세요.
2. **블렌드 모드와 소프트 알파**: 발광 코어에는 `blend = additive`, 부드러운 연기·먼지에는 `blend = premul` 또는 `blend = blend`를 사용합니다. 내보내기 시 8비트 소프트 스트레이트 알파 텍스처(모든 모드에서 glTF 규약, `additive`는 알파로 발광을 성형하므로 런타임은 알파를 정확히 한 번만 적용하고 `premul`은 `blend`처럼 합성됨)와 `KHR_materials_unlit`, `extras.ashfoxBlendMode`를 기록합니다.
3. **플립북 및 피크 프레임 점검**: `preview flipbook { sheet = flipbook; }`로 스프라이트 시트와 `.flipbook.json` 메타데이터를 렌더링하고 `time = ...` 및 `background = dark` 뷰로 프레임별 실루엣과 타이밍을 확인하세요. 시트는 최대 36칸이므로 `.flipbook.json`의 `fps`는 시트 자체의 재생 속도(`frameCount / durationSeconds`, 레시피 `fps`와 다를 수 있음)이며, 칸 `i`는 자기 구간의 중간 시점을 보여 줍니다. 리플레이 GIF는 실제 시간으로 재생되고 클립 반복 방식을 따릅니다. `once` 효과는 처음으로 돌아가지 않고 마지막 프레임을 유지합니다.
4. **예산 제한 및 표준 레시피**: 빌드된 `.glb` 산출물은 게임용 예산(`<= 4` 드로우, `<= 2,500` 삼각형, `<= 150 KB`)을 준수합니다. `std/vfx/*`(`element/*`, `magic/*`, `melee/*`, `ambient/*`, `impact/*`)의 파라메트릭 `export recipe`를 `use`로 재사용할 수 있습니다. 직접 작성한 효과는 `docs/showcase/assets/vfx/prismatic_ripple.ashfox`를 참고하세요.
5. **런타임 GLB 레이아웃**: 각 파티클 버스트는 리지드 스키닝 메시로 변환됩니다. 버스트는 입자당 1개의 조인트와 색상 단계당 1개의 STEP 전환 자식 조인트를 가지며, 단계별 색조는 `COLOR_0`에 저장됩니다. 각 청크는 최대 64개의 조인트를 바인딩하며 1회의 드로우 콜로 렌더링됩니다. 모든 청크는 하나의 언릿(unlit) 머티리얼을 공유하며 `extras.ashfoxKind = "vfx_burst_skin"` 태그가 붙습니다. 스키닝된 청크 노드는 로컬 변환이 없는 씬 루트입니다. 모든 입자 조인트는 스케일 `0`에서 시작하므로 런타임은 이러한 청크의 오브젝트별 절두체 컬링(frustum culling)을 꺼야 합니다(생성된 런타임 SDK가 이를 처리합니다). 디졸브·알파 페이드 요소는 드로우 콜 1회입니다. 프레임은 `extras.ashfoxKind = "vfx_frame_skin"` 태그가 붙은 하나의 스키닝 프리미티브 안의 요소 메시 복사본이며, 각 복사본은 요소 노드 아래의 STEP 전환 프레임 조인트에 바인딩되고 모두 하나의 머티리얼을 공유합니다. 디졸브 프레임은 불투명도를 아틀라스 셀에 베이크하고, 알파 전용 프레임은 프레임별 정점 알파를 전달합니다.
6. **Bedrock 파티클 변환**: 각 `emitter`는 시작 시간, 방출 구간, 속도·수명 범위, 형태, 중력, 항력, 회전, 수명별 크기 곡선, 팔레트 그라디언트를 블록 단위(작성 16 px = 1 블록, GLB와 같은 척도)로 담은 `.particle.json` 하나가 됩니다. `<target>.bedrock/`을 리소스 팩 루트에 복사하세요. Bedrock이 표현할 수 없는 동작(메시 요소, `turbulence`, `vortex`, `ground`, 속도 늘이기 길이, `arc` 호 범위)은 `vfx.bedrock.unsupported` 빌드 경고로 보고되며 GLB와 플립북에는 그대로 남습니다.
   하나의 이펙트에서 여러 이미터 이름이 같은 Bedrock 이름으로 정규화되면, 첫 이미터 이후부터 선언 순서대로 숫자 접미사를 붙입니다. 다른 이미터의 정규화된 이름과 겹치는 접미사는 건너뛰며, 같은 접미사를 파티클 파일 이름과 식별자에 사용합니다.

전체 `ashfox 1` VFX 문법과 블록 옵션은 [VFX 문법 레퍼런스](../language/vfx.md)를 참고하세요.
