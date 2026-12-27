# 에셋 하나 렌더링하고 확인하기

CLI를 통합 에셋 컴파일러·렌더러로 사용하세요. `.ashfox` 원본(모델·스프라이트·사운드·구조물) 하나를 불러와 `check`로 식별자·선언·감사 점수를 확인하고, `ashfox dev`로 실시간 Three.js 뷰어와 클릭 소스 위치 검사를 사용하며, `render [--view <name>]`로 선언된 `preview` 뷰를 렌더링하고 `build`로 선언된 대상을 빌드합니다. 독립 `check`, `render`, `build`도 내장 `"std/..."` import를 자동으로 해석합니다.

쇼케이스 예제를 살펴보려면 [에셋 스튜디오](/ko/assets/)에서 에셋을 선택하고 소스, 스펙 또는 사용법 탭에 초점을 두세요. 왼쪽·오른쪽 방향키로 패널을 전환하고 Home과 End로 첫 탭과 마지막 탭으로 이동할 수 있습니다.

월드를 선택하고 **다운로드**를 누르면 ZIP 파일이 저장됩니다. Three.js에서는 웹 루트에, Bevy 0.20.1에서는 `assets/`에 압축을 푸세요. 사용법 탭의 예제 코드에서 참조하는 매니페스트가 타일, 텍스처 등 필요한 파일을 찾을 수 있도록 `worlds/` 폴더 구조를 그대로 유지하세요.

## 첫 렌더링과 확인

[CLI 설치](install.md) 후 스타터 에셋에서 다음 명령을 실행합니다.

{{source-code:0}}

`render`는 stdout(또는 `--output <file>`)에 PNG 또는 GIF 바이트를, `check`는 원본 요약·선언(`outputs`, `previews`)·노드/텍스처/애니메이션/변형 정보와 정량 품질 `audit` 지표가 담긴 `ashfox-cli-result` JSON을 씁니다. 렌더링에는 Chrome·Chromium이 필요하며 표준 위치가 아니면 `ASHFOX_CHROME_PATH`를 설정합니다. 잘못된 경로를 명시하면 실패합니다. 컴파일·확인·감사·`build`에는 Chrome이 필요 없습니다.

렌더러는 Ashfox 공통 렌더링 라이브러리의 장면 투영, 카메라 프리셋, 재질 규칙, 애니메이션 샘플링을 사용합니다. 임시 프로필을 쓰는 비공개 헤드리스 프로세스를 시작하며 정상 정리 시 프로필을 제거합니다. 단일 에셋 `check`, `render`는 암묵적 워크스페이스나 에셋 디렉터리를 만들지 않습니다.

## 메모리 입력 (stdin 및 JSON)

표준 입력 원문과 JSON 메모리 그래프는 LF, CRLF, CR 줄바꿈을 동일하게 처리합니다. 가져온 모듈의 줄바꿈만 바뀌어도 소스 리비전은 같습니다.

`check`, `render`는 `--stdin` 또는 `--input-json`을 사용하면 디스크에 쓰지 않고 메모리에서 입력을 읽을 수 있습니다.

{{source-code:1}}

`check`와 `render`에서 `--stdin`이나 `libraries`가 없는 JSON 소스는 외부 라이브러리를 사용하지 않습니다. std를 가져오려면 `--input-json`으로 `{"source":"...","libraries":[{"name":"std"}]}`를 전달하세요. 별칭은 워크스페이스와 같은 `as` 필드로 지정합니다. 메모리 소스는 주변 워크스페이스를 탐색하지 않습니다. JSON의 `file`은 해당 파일의 워크스페이스를 사용하며 `libraries`와 함께 지정할 수 없습니다.

상대 import가 포함된 메모리 소스를 파이프할 때는 `{ "name": "main.ashfox", "source": "...", "files": { ... } }` 형태로 `--input-json`을 전달하세요. 기존 `--output` 경로는 덮어쓰지 않고 거부(`wx`)됩니다.

`--name`이나 JSON으로 지정하는 엔트리 경로에는 `.`을 포함할 수 있습니다. 예를 들어 `models/./main.ashfox`와 `models/main.ashfox`는 같은 엔트리를 가리킵니다. JSON의 `files` 키가 이 엔트리를 가리키면 중복 오류가 발생합니다.

각 명령에 파이프로 전달하는 소스와 `--input-json` 데이터는 UTF-8이어야 합니다. 잘못된 바이트가 있으면 `check`와 `render`는 `observe.arguments` 오류와 함께 종료 코드 2를 반환합니다.

입력 경로(`check ""`, `render ""`)나 출력 경로(`--output ""`)에 빈 문자열을 명시하면 stdin을 읽거나 렌더링하기 전에 `observe.arguments` 오류로 거부합니다. 공백을 포함한 경로는 그대로 유지합니다. 입력을 생략하면 파이프로 전달한 stdin을 읽고, `--output`을 생략하면 리다이렉션 또는 파이프된 stdout에 미디어 바이트를 씁니다. stdin 소스에서 `--name ""`는 기본 이름 `main.ashfox`를 유지합니다.

모델 렌더링은 반복 가능한 `--equip <slot>=<path-or-id>` 바인딩과 `--input-json`의 `equipment` 맵을 지원합니다. `__proto__`를 포함한 슬롯 키는 파일 해석과 소켓 검증까지 보존되며, 선언되지 않은 소켓에 접근할 수 있게 하지는 않습니다. CLI 플래그에서 또는 JSON과 CLI 입력 사이에서 같은 슬롯을 반복하면 거부합니다. 장비 파일이 없거나 소켓을 알 수 없으면 오류를 보고합니다.

## `.ashfox`에 `preview` 뷰 선언하기

3D 월드 미리보기에서 내보낸 카메라와 플래그 없이 실행한 렌더링에는 모두 미리보기의 조명 스타일(`look`)이 적용됩니다. 미리보기에 조명 스타일을 지정하지 않으면 월드의 조명 스타일을 사용합니다. 두 경우 모두 카메라의 노출 보정값을 한 번만 더합니다. 스폰 카메라는 항상 월드의 조명 스타일을 사용합니다. `--look`과 `--camera-set ev=…` 플래그는 요청한 캡처에만 적용되며 내보낸 카메라에는 영향을 주지 않습니다.

3D 월드 뷰를 렌더링하려면 `ashfox render island.ashfox --camera portrait_subject --quality high`를 실행하세요. 개별 필드를 덮어쓰려면 `--camera-set fov=52 --camera-set focus=subject --camera-set ev=-0.5`처럼 `--camera-set`을 여러 번 지정합니다. `ev`는 노출 보정값(`ev_compensation`)을 −126에서 127스톱 사이로 설정합니다. 조명 스타일(`look`)의 노출값과 보정값의 합도 이 범위 안에 있어야 합니다. 각 필드에는 명령줄 플래그, `preview`의 카메라 블록, 월드 카메라 순으로 우선순위가 적용됩니다. 초점은 `auto_center`, `subject`, `distance` 중에서 선택하세요. 배경이 투명한 월드를 원근 투영으로 렌더링할 때도 전경의 노출이 유지됩니다. 모델이나 구조물 시트를 렌더링할 때는 각도마다 초점과 노출을 새로 설정합니다. 위에서 내려다보는 지도에는 렌즈를 사용하지 않습니다.

Studio에서는 월드의 소스 패널을 열고 기본 미리보기 또는 이름이 지정된 뷰를 선택하세요. 프리셋, 초점, 품질 또는 조명 스타일(`look`)을 선택할 수 있습니다. 카메라 디자인 메뉴에서 이름이 지정된 미리보기의 카메라 블록을 현재 선택한 미리보기로 복사할 수 있습니다. 편집한 소스를 로컬 파일에 복사하고 `--view`로 선택한 뷰를 지정해 렌더링하세요. Studio에서 편집한 내용은 현재 세션에서만 유지됩니다.

모델, 구조물, VFX, 월드의 3D 뷰에는 `ashfox render fox.ashfox --look golden_hour --quality high`처럼 프리셋과 품질을 지정할 수 있습니다. 각 플래그가 해당 `preview` 필드보다 우선합니다. `--look` 플래그와 `preview`의 `look` 필드를 모두 생략하면 에셋의 조명을 사용하며 VFX의 기본값은 `moonlit_lantern`입니다. 렌더링 기본 품질은 `high`, 대화형 뷰어의 기본 품질은 `balanced`입니다. `background = transparent`는 하늘을 숨기고 조명은 유지합니다.

에셋 진입점 안에 이름 붙은 `preview` 블록을 선언하고 `--view <name>`(기본 `default`)으로 선택합니다.

{{source-code:2}}

{{source-code:3}}

반복 실행에는 새 파일명을 사용하세요. 사운드 `check`는 변형 메타데이터와 정량 품질 `audit`를 반환하며, `preview inspect { sheet = inspect; }`를 선언하면 Chrome 없이 CPU에서 800×520 4분할 진단 시트를 렌더링합니다(단일 변형 `render`는 피크 포락선 파형). 스프라이트 `check`는 영수증·픽셀 소유권 증거와 정량 `audit`를 반환하며 `preview inspect { sheet = inspect; }`로 512×512 4분할 시트를 CPU에서 렌더링합니다. 재생 가능한 WAV와 최종 PNG/GLB/NBT는 `build`로 생성합니다.

스프라이트 검사 결과의 `audit.diagnostics`에는 사유, 개수, 처음 발견한 셀의 좌표와 출력 차단 여부가 표시됩니다.

| `preview` 필드                      | 허용값과 호환 에셋                                                                                                                             |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `kind`                              | `still` (기본 PNG) 또는 `gif` (애니메이션 GIF)                                                                                                 |
| `camera`                            | `perspective`, `native`, `front`, `back`, `left`, `right`, `top`, `bottom` (모델·구조물)                                                       |
| `sheet`                             | `turnaround` (`FRONT`, `3/4`, `SIDE`, `BACK`, 모델·구조물) 또는 `inspect` (스프라이트/타일 CPU 4분할, 사운드 CPU 파형·스펙트로그램·6밴드 시트) |
| `azimuth`, `elevation`, `zoom`      | 궤도 각도(`-360..360`, `-89..89`)와 줌(`0.1..10`) (모델·구조물)                                                                                |
| `size = (width, height)`                   | 정수 `16..2048` (모델·구조물·파형 기본 `640x360`)                                                                                              |
| `look`                              | `sunlit_voxel`, `golden_hour`, `modern_daylight`, `moonlit_lantern`, `overcast_moody`                                                          |
| `background`                        | `environment`/`transparent`/`checker`/`light`/`dark`                                                                                           |
| `clip`, `time`                      | 클립 ID·이름과 초 (모델)                                                                                                                       |
| `mode`, `fps`, `duration`           | GIF 모드(`motion`, `turntable`, `build`), `fps` (`1..30`), `duration` (`0.01..30`)                                                             |
| `wireframe`, `skeleton`, `textures` | 모델 검사 오버레이 제어 불리언                                                                                                                 |
| `texture`                           | 모델 텍스처 아틀라스 하나를 PNG로 렌더링                                                                                                       |
| `scale`                             | 스프라이트·아틀라스 정수 `1..32` 최근접 확대                                                                                                   |
| `stage`                             | 스프라이트 단계 `final` 또는 월드 단계 `dawn`, `noon`, `golden_hour`, `night`                                  |
| `variant`                           | 사운드 변형 ID (기본은 첫 컴파일 변형)                                                                                                         |
| `cutaway`                           | 구조물 수평 단면 높이 Y (`1..64`)                                                                                                              |
| `quality`                           | 3D 뷰의 품질 등급은 `ultra`, `high`, `balanced`, `mobile`입니다. 월드 CPU 평면도는 `look`과 `quality`를 거부합니다.                            |
| `weather`, `wetness`, `rain`        | 월드 원근 뷰에서 `clear`, `rain`, `snowstorm`, `ashfall`을 지정할 수 있습니다. 습기와 강우량의 범위는 0~1입니다.                               |

평면도는 CPU 지도를 사용하므로 세 날씨 필드를 모두 거부합니다. 원근 뷰의 기본 날씨는 맑음이며 강우량의 기본값은 비가 올 때는 프리셋 강도, 그 외에는 0입니다. 습기의 기본값은 강우량입니다. 젖은 표면은 어둡고 매끄러워집니다. 불투명 캡처에서는 기본적으로 `high` 등급으로 물과 젖은 노면 등 매끄러운 표면에 화면 공간 반사를 적용합니다. 화면 가장자리에서는 하늘 반사로 부드럽게 전환합니다. 투명 뷰는 안개를 유지하고 후처리를 건너뜁니다.

GIF 하나당 최대 300프레임, 총 1억 픽셀까지 렌더링할 수 있습니다. 빌드 리플레이는 해상도를 `640x360`으로 고정하고 초당 `10`프레임을 목표로 합니다. 대기 모션은 GIF의 10 ms 단위에 맞춰 클립 재생 시간을 유지합니다.

## `outputs` 선언하고 `build` 실행하기

{{source-code:4}}

{{source-code:5}}

원본 `outputs { ... }` 블록에 대상 포맷을 선언하세요(생략 시 기본값: 모델 압축 GLB, 스프라이트 PNG, 사운드 WAV, 구조물 `java_structure` `.nbt` + `.glb`). 모델은 `glb`, `gltf`, `java_block`, `geckolib5`, `bedrock`을 지원합니다. 스프라이트는 `png`, 사운드는 `wav`, 구조물은 `java_structure`와 `glb`를 지원합니다.

모델(`settings.profile` 필수)과 구조물은 품질 감사 게이트(`score >= 75`)를 통과해야 빌드할 수 있습니다. 여러 에셋 게임 번들과 사운드 팩에는 [프로젝트 빌드](workspace.md)를 사용하세요.

각 출력 포맷 문에서 `path`나 `namespace` 같은 속성은 한 번만 지정할 수 있습니다. 중복 진단은 반복된 속성 이름을 가리킵니다.

## 실제 시점 비교하기

`render --view <name>`을 사용하면 빌드된 형상·출력을 바꾸지 않고 서로 다른 카메라 프리셋으로 임시 PNG·GIF를 렌더링해 비교할 수 있습니다. 에셋 변경 시 시점과 동작을 활용하는 방법은 [리뷰와 개선](authoring-and-review.md)을 참고하세요.
