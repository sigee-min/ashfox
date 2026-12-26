# 모델 만들기

모델 원본은 형상, 표면, 리그·스켈레톤, 최종 에셋 조립을 정의합니다. 애니메이션 에셋에는 motion 선언을 추가합니다. 같은 원본으로 일반 GLB 또는 적절한 Minecraft 출력을 만들 수 있습니다.

## 정적 소품으로 시작하기

`docs/showcase/assets/models/tideline_heron.ashfox`, `docs/showcase/assets/models/climbing_gecko.ashfox`, 또는 [스타터 다운로드](/downloads/starter.zip)에서 시작하세요. 내장 표준 라이브러리 모듈은 `ashfox library std list model` 및 `ashfox library std list core`로 조회할 수 있습니다. 에셋 폴더에서 실행하세요.

{{source-code:0}}

GLB는 엔진용 모델이고 PNG는 그 모델의 관찰 이미지입니다. 정적 소품에는 idle 애니메이션이 필요 없으며 워크스페이스도 필요 없습니다.

## 차트 스타일 재사용하기

모델이나 모듈에서 `import "std/core/material/metal" { worn_steel, brass };`를 쓰면 두 이름을 바로 사용할 수 있습니다. `import "std/core/material/metal" as metal;`로 가져오면 `metal.worn_steel`로 참조합니다. 각 스타일은 부모 하나를 상속하며 한 계보에 스타일을 세 개까지 연결할 수 있습니다.

{{source-code:1}}

텍스처에서 `chart rim : bright { roughness = 0.3; }`으로 필드 하나를 덮어씁니다. 기본 레이아웃은 box입니다. 평면에는 `chart badge : bright { layout = flat;}`를 쓰세요. 같은 종류의 패턴을 선언하면 기존 위치에서 교체하고 `pattern ao = none;`은 상속한 AO를 제거합니다. 색상 필드에서 `fill.shadow`, `fill.base`, `fill.light`로 최종 램프의 세 색을 참조하세요.

피부·깃털·털 같은 유기적 외피에는 `std/core/material/natural`에서 `natural_coat`를 가져오고 `coat` 램프를 지정하세요. 방향성 조명을 굽지 않고 부드러운 질감, 무광 거칠기(`0.82`), 금속성 0, ORM 접촉 AO를 적용합니다. 도장한 부품에는 `std/core/material/metal`의 `enamel_coat`를, 브러시 처리된 노출 금속에는 `trim` 램프와 `polished_trim`을 쓰세요.

표면이 하나라면 `surface paint { ... }`로 정의하고 `requires surface skin: paint;`로 요구하세요. 컴파일러가 차트 레이아웃과 커버리지를 추론합니다. 마스크가 있으면 `binary`, 없으면 `opaque`입니다. 여러 표면을 교체해서 쓸 때는 공유 `surface contract`를 선언하고 각 표면 이름 뒤에 콜론과 계약 이름을 붙이세요.

## 편집할 선언 이해하기

| 선언               | 바꿀 수 있는 내용                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------ |
| `rig contract`     | 부착 관절과 허용 동작 채널                                                                 |
| `skeleton`         | 정지 포즈의 관절 위치                                                                      |
| `surface contract` | 텍스처 차트와 필수 커버리지                                                                |
| `surface`          | 팔레트, PBR `roughness`/`metallic`, 래스터 상세, 재질 동작                                 |
| `component`        | `cube`, `plane`, `taper`, `wedge`, `cylinder`, `expression_slot` 생성과 본·표면 바인딩     |
| `motion`           | 지원되는 관절 채널 및 표정 `expression` 타임라인 애니메이션                                |
| `model` 조립       | 스켈레톤, 컴포넌트, 할당된 동작 선택 및 보이는 형상에서 충돌 부품 생성 |

모든 원본은 `ashfox 1`로 시작하고 확장자는 `.ashfox`입니다. 모델 길이는 `u`, 픽셀 크기는 `px`, 시간은 `s`, 각도는 `deg`를 씁니다. 완전한 원본과 유효값은 [모델 언어 문법](../language/model.md), 공용 설계 변수와 정확한 크기 관계는 [치수와 픽셀 상세](precision-modeling.md)를 참고하세요.

## 프로파일별 레퍼런스 예제

| 프로파일   | 예제                                                   | 보여주는 구성                          |
| ---------- | ------------------------------------------------------ | -------------------------------------- |
| `creature` | `docs/showcase/assets/models/tideline_heron.ashfox`    | 한 골격에 대기 동작과 사냥 동작 연결   |
| `creature` | `docs/showcase/assets/models/climbing_gecko.ashfox`    | 마감 모듈 분리와 팔다리 대칭           |
| `creature` | `docs/showcase/assets/models/gliding_ray.ashfox`       | 로컬 피벗을 중심으로 움직이는 지느러미 |
| `prop`     | `docs/showcase/assets/models/orchard_automaton.ashfox` | 관절로 움직이는 수확 장치              |
| `prop`     | `docs/showcase/assets/models/clockwork_tram.ashfox`    | 고정된 전차 위에서 움직이는 집전기     |

`std/model/` 아래 표준 키트(`rig/{biped,quadruped,winged,winged_quadruped,slime,mushroom}`, `motion/{humanoid/*,quadruped,winged,monster_cute,nature}`, `armor/{helm,cuirass,shield}`, `weapon/{sword,axe,bow,staff,shield,polearm,dagger}`, `nature/{foliage,rock}`)도 함께 제공되며 `ashfox library std list model`로 전체를 조회할 수 있습니다.

## 큐빅 모델 계약

모든 모델은 정수 큐브 전개도, 단일 본 리지드 스키닝, 최근접(nearest) 픽셀 알베도, 런타임 PBR 셰이딩을 유지합니다.

- **프리미티브와 연결성**: 형상에 맞게 `cube`, `plane`, `taper`, `wedge`, `cylinder`를 자유롭게 조합하세요. 보이는 모든 부품은 `0.15u` 이내로 연결하고 지면에 안정적으로 맞추며, 동일 평면 겹침이나 완전히 파묻힌 큐브가 없도록 합니다.
- **선택적 표정**: 눈과 `expression_slot` 형상은 선택 사항입니다. `expression_slot`을 작성할 때는 모든 모서리가 소유 고체 형상에서 `0.5u` 이내에 지지되고 앞쪽 큐브에 가려지지 않도록 배치하세요.
- **명시적 PBR 표면**: 조명 대상 알베도에 방향성 명암을 굽지 말고 기본 알베도와 물리적 `roughness`/`metallic` 값을 직접 지정해 런타임 PBR이 조명을 담당하게 하세요.

## 애니메이션 크리처 만들기

[쇼케이스 프로젝트](/downloads/showcase.zip)를 풀고 `assets/models/climbing_gecko.ashfox`와 `assets/models/`를 참고합니다. 진입점이 import한 모듈 파일도 함께 보관하고, 설정된 프로젝트로 복사할 때 패키지·모듈 항목을 유지하세요. import한 모듈을 재사용하려면 그 소스 파일도 필요합니다. 진입점만으로 완전한 백업이 되지는 않습니다.

[애니메이션](animation.md)을 따라 이름 있는 동작을 할당합니다. 일반 게임 번들은 `manifest.json`에 각 동작 이름, GLB `clipId`와 길이를 기록합니다. 재생 시점은 게임 코드가 결정합니다. CLI는 애니메이션 이름에서 공격 타이밍·이동 상태·사운드 이벤트 바인딩을 추론하지 않습니다.

## 대상 선택하기

일반 엔진에는 `exports`의 `format: glb`를 사용합니다(모든 GLB 빌드에서 런타임 성능 예산이 강제됩니다). 단위 힌트와 런타임 ID는 [게임 에셋](game-assets.md)을 참고하세요.

Minecraft는 지원되는 모델 export에 `namespace`와 `modelPath`를 설정합니다. Java block은 정적이며 GeckoLib와 Bedrock 액터 전달에는 `purpose = rest;` 또는 `purpose = aim_rest;`를 선언한 반복 동작이 필요합니다. 대상과 맞지 않는 기능은 조용히 버리지 않고 실패합니다. [출력 포맷](choose-a-format.md)을 참고하세요.

## 배포 전 리뷰하기

선언한 `preview` 블록과 `render --view <name>`으로 정면·측면·회전 시점 및 동작 GIF를 확인합니다. 생성 GLB를 대상 뷰어나 엔진에 가져와 실루엣, 얼굴 방향, 텍스처 이음새, 크기, 부착물을 검사하세요. 애니메이션은 모든 클립의 전체 주기를 확인합니다. 검증이 게임 조명·카메라에서의 외형까지 보장하지는 않습니다.
