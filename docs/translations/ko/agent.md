# Ashfox 에이전트 시작 가이드

사용자의 프로젝트에서 복셀 게임 에셋을 만드세요. 사용자의 언어로 답하고 프로젝트 지침, 잠금 파일, 소스와 빌드 설정을 확인한 뒤 관련 없는 작업은 그대로 두세요. 설정만 요청받았다면 설치를 확인하고 어떤 에셋을 만들지 물어보세요.

## 로컬 CLI 확인

Node.js 24 이상과 프로젝트의 패키지 관리자를 사용하세요. 고정된 CLI가 동작하면 유지하고, 없다면 [설치 안내](guides/install.md)를 따르세요.
npm에서는 `npm install --save-dev {{stableCli}}`로 {{stableVersion}} 버전을 설치하세요. 매니페스트와 잠금 파일은 보존하세요.

{{source-code:0}}

설치된 CLI에서 지원하는 기능을 확인하세요. PNG와 GIF 렌더링에는 Chrome이나 Chromium이 필요합니다. 진행할 수 없다면 필요한 도구를 알려 주세요.
`ashfox skills show ashfox`로 [Ashfox 스킬](skills/ashfox/SKILL.md)을 읽고 `ashfox skills`로 지원 클라이언트를 확인하세요. 사용자가 요청할 때만 설치하세요.

## 문법 카드와 예제 하나로 시작하기

UTF-8 `.ashfox` 파일은 `ashfox 1`로 시작하고 최상위 단위를 하나만 둡니다. 에셋에는 `model`, `sprite`, `sound`, `vfx`, `structure`, `world`를, 공유 선언에는 `module`을 사용하세요. 삭제된 표기는 오류입니다.

`ashfox docs schema --card <kind>`를 실행하고 [언어 가이드](language/README.md)에서 해당 종류의 완전한 예제를 읽으세요. 예를 들어 `ashfox docs schema --card sprite`와 [슬래브 스프라이트](language/sprites.md)를 함께 보세요. `ashfox docs schema --json`으로 선언을 나열하고 `ashfox docs schema <name> --json`으로 필드, 범위, 예제를 확인하세요. 자세한 설명은 `ashfox docs grammar`나 `ashfox docs <topic>`으로 읽으세요.

`ashfox library std search <query>`와 `ashfox library std show <module>`로 내장 모듈을 찾아 `"std/..."`를 직접 가져오세요. 기존 프로젝트 관례를 따르세요. 새 프로젝트의 소스는 `assets/{models,sprites,sounds,vfx,structures,worlds,module}/`에 두고 `build/`는 제외하세요. 기존 에셋 위에 스타터를 생성하지 마세요.

## 검사와 수정

`ashfox check <input> --json`을 실행하세요. 파일마다 겹치지 않는 `fix.replacement`를 원래 `fix.span` 범위의 끝에서 앞 순으로 적용하세요. 오프셋은 UTF-16 코드 단위이고 끝 위치는 제외합니다. 수정안이 없다면 `expected.fields`, `expected.allowed` 또는 필요한 단위와 비교하세요. 사용자의 의도를 유지하고 매번 다시 검사하세요. 두 번 수정한 후에도 오류가 남으면 해당 선언과 [진단 가이드](guides/troubleshooting.md)를 확인하세요.

## 검토와 전달

[에이전트 작업 흐름](guides/agent-workflow.md)을 따르세요. 식별자와 감사 점수를 확인하고 `ashfox build <input>`을 실행하세요. `ashfox render <source> --view <name>`으로 이미지와 GIF를 검토하고 가능하면 소리도 들어 보세요. 실시간 확인에는 `ashfox dev <input>`을 사용하세요. 전달 설정이 있다면 빌드 전에 워크스페이스를 검사하고 빌드 후에 `ashfox check <build-dir>`을 실행하세요.

소스와 가져온 모듈을 수정하고 생성물을 재현할 수 있게 유지하세요. 출력 경로, 실제 검토한 내용, 남은 게임 통합 검사를 알리세요. 커밋이나 게시는 사용자가 요청한 범위에서만 하세요.
