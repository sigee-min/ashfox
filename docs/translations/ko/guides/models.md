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

피부와 날개에는 `std/core/material/natural`에서 `natural_coat`를 가져오고 `coat` 램프를 지정하세요. 부드러운 질감과 모서리 명암, 아래쪽 그림자에 이 램프를 쓰며 금속성은 0입니다. 도장한 부품에는 `std/core/material/metal`의 `enamel_coat`를 쓰면 기존 색으로 모서리에 명암을 줍니다. 너비나 높이가 3텍셀 미만인 면에는 모서리 패턴을 적용하지 않습니다. 노출된 금속에는 `trim` 램프와 `polished_trim`을 쓰세요.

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
| `model` 조립       | 스켈레톤, 컴포넌트, 할당된 동작 선택 및 `settings.profile` 기반 물리 `colliders` 자동 생성 |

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

## 크리처 아트 디렉션 원칙 (Do / Don't)

`ashfox library std list model` (`std/model/rig/*`, `std/model/anatomy/*`, `std/model/face/*`)을 기준 키트로 삼아 Hytale급 복셀 비례와 실루엣을 유지하세요.

| 구분                    | DO (권장)                                                                                                                                                | DON'T (금지)                                                                                                     |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| **실루엣과 프리미티브** | 유기적 해부학은 `cube` 계층 + `15deg`–`22.5deg` 미세 각도 + 얇은 `plane` 액센트(볼털·꼬리 털·볏·깃털·지느러미)로 조각합니다.                             | 크리처 주둥이·턱·가슴·부츠/신발에 대형 45° `wedge`를 절대 배치하지 마세요.                                       |
| **특수 프리미티브**     | `taper`는 뿔 끝·발톱·검날 끝·부츠 통에, `wedge`는 도끼날·견갑·갑옷 뿔·지붕에, `cylinder`는 물약병·기둥·방패·통·바퀴에만 사용합니다.                      | 동물 털 꼬리나 깃털 꼬리에 단일 `cylinder` 막대를 절대 쓰지 마세요.                                              |
| **눈 위치와 표정**      | 눈 중심을 두개골 높이의 `38%–64%`(권장 `45%–55%`)에 두고, 조류·그리핀·드래곤은 `expression_slot`에 `placement = lateral_pair`를 지정합니다.              | 두개골 상단 `68%` 이상(이마 고글 눈)에 눈을 두거나 조류·그리핀 눈을 정면 사시로 몰지 마세요.                     |
| **리그와 사지 일관성**  | 실제 해부학에 맞는 리그(`winged_quadruped`, `quadruped`, `biped`)를 선택해 사족 접지 발 4개와 다관절 다리·상향 날개를 유지합니다.                        | 잘못된 리그에 맞추려고 다리·날개·관절을 절단하거나 날개를 수평 T-포즈 상자로 축소하지 마세요.                    |
| **PBR 알베도 여유폭**   | 금속(`>= 0.6`) 차트의 베이스 명도 `L >= 0.42`를 유지해 스튜디오 IBL 반사를 살리고, 무광(`metallic < 0.2`) 대형 차트는 `L <= 0.94`로 클리핑을 방지합니다. | 검은 숯처럼 어두운(`L < 0.42`) 고금속 강철검이나 눈부시게 하얗게 날아가는(`L > 0.94`) 무광 가슴을 만들지 마세요. |

## 애니메이션 크리처 만들기

[쇼케이스 프로젝트](/downloads/showcase.zip)를 풀고 `assets/models/climbing_gecko.ashfox`와 `assets/models/`를 참고합니다. 진입점이 import한 모듈 파일도 함께 보관하고, 설정된 프로젝트로 복사할 때 패키지·모듈 항목을 유지하세요. import한 모듈을 재사용하려면 그 소스 파일도 필요합니다. 진입점만으로 완전한 백업이 되지는 않습니다.

[애니메이션](animation.md)을 따라 이름 있는 동작을 할당합니다. 일반 게임 번들은 `assets.json`에 출력 클립 이름과 길이를 기록합니다. 재생 시점은 게임 코드가 결정합니다. CLI는 애니메이션 이름에서 공격 타이밍·이동 상태·사운드 이벤트 바인딩을 추론하지 않습니다.

## 대상 선택하기

일반 엔진에는 `exports`의 `format: glb`를 사용합니다(모든 GLB 빌드에서 런타임 성능 예산이 강제됩니다). 단위 힌트와 런타임 ID는 [게임 에셋](game-assets.md)을 참고하세요.

Minecraft는 지원되는 모델 export에 `namespace`와 `modelPath`를 설정합니다. Java block은 정적이며 GeckoLib와 Bedrock 액터 전달에는 idle 클립이 필요합니다. 대상과 맞지 않는 기능은 조용히 버리지 않고 실패합니다. [출력 포맷](choose-a-format.md)을 참고하세요.

## 배포 전 리뷰하기

선언한 `preview` 블록과 `render --view <name>`으로 정면·측면·회전 시점 및 동작 GIF를 확인합니다. 생성 GLB를 대상 뷰어나 엔진에 가져와 실루엣, 얼굴 방향, 텍스처 이음새, 크기, 부착물을 검사하세요. 애니메이션은 모든 클립의 전체 주기를 확인합니다. 검증이 게임 조명·카메라에서의 외형까지 보장하지는 않습니다.
