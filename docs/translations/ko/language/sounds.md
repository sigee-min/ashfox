# 사운드 문법 레퍼런스

네이티브 사운드 파일은 `ashfox 1` 다음에 `sound name { … }` 또는 `module name { … }`을 작성합니다. 선언적 `snake_case` 블록, 따옴표 없는 열거형, 단위 기반 구문을 사용하며 샘플이나 런타임 표현식을 허용하지 않습니다.

## 루트 계약

모든 ID는 `[a-z][a-z0-9_]{0,31}` 형식을 따르며 소유 범위 내에서 고유합니다. 알 수 없거나 `camelCase`이거나 중복된 필드는 실패하며, 이전 `ashfox-model 1` 헤더, JSON 배열 구문(`voices = [...]`, `sequences = [...]`, 중괄호 `{ domain = ...; }`), `timeline`, `resonator`는 거부됩니다.

| 선언 / 필드                   | 계약                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `profile`                     | `impact`, `foley`, `creature`, `magic`, `ui`, `ambient`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `duration`                    | 원본 합성 길이 `0.05s..30s`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `sample_rate`                 | 선택; 고정 `48000hz` (기본값 `48000hz`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `channels`                    | 선택 `1` (모노) 또는 `2` (스테레오, 기본값 `2`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `seed`                        | 정수 `1..4294967295`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `variants`                    | 선택 `{ id = seed; ... }`; 생략 시 2개 변형 자동 생성 (`base` = `seed`, `alternate` = `seed ^ 0x9e3779b9`)                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `space`                       | 선택 FDN-8 트루 스테레오 잔향: `space { [preset = <preset>;] [mix = ...;] [decay = ...;] [damping = ...;] [size = ...;] [pre_delay_ms = ...;] [width = ...;] }`                                                                                                                                                                                                                                                                                                                                                                           |
| `voice <id> : <type> { ... }` | 1–16개 보이스(최소 1개 `seq` 스텝 또는 `duck`에서 참조)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `seq <id> { ... }`            | 1–32개 시퀀스 (`start = ...;`, `repeat { count = ...; period = ...; }`, `step <id> { ... }`)                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `loop`                        | 선택 `loop { at = <start>..<end>; [xfade = <dur>;] }` (또는 `playback = oneshot;`, 기본값 `oneshot`). 모든 원샷은 `duration`에 잘리는 리버브나 FX 꼬리가 클릭을 일으키지 않도록 끝에 20 ms 페이드 아웃이 적용됩니다.                                                                                                                                                                                                                                                                                                                      |
| `master`                      | `master { [gain = <db>; \| target = <lufs>;] peak = <db>; [punch = ...;] [warmth = ...;] [air = ...;] [glue = ...;] [width = ...;] [limit = true;] }`. `gain`과 `target`은 함께 사용할 수 없습니다. `target`이 유일한 라우드니스 기준이며, 모든 변형에 공유되는 단일 트림이 에너지 평균을 목표치로 이동시켜(리미터와 원샷 릴리스 페이드를 적용한 최종 PCM16에서 측정) 변형 간 `vary_gain` 차이가 유지됩니다. 트림이 -12..+18 dB를 벗어나거나 오차가 1 LU를 초과하면 빌드가 실패합니다. `target`이 없으면 `gain`이 출력 레벨을 결정합니다. |

## 단위, 곡선, 엔벨로프, 모듈

- **단위**: `ms`(밀리초), `s`(초), `hz` / `khz`(주파수), `db`(데시벨), `lufs`(라우드니스), `cents` / `st`(피치 오프셋), `%`(`0.01` 배율 백분율).
- **전이 및 곡선**: `log(0: 1800hz -> 1: 950hz)`, `lin(0: 0 -> 0.5: 1 -> 1: 0)`, `smooth(0: 200hz -> 1: 800hz)`, 또는 인라인 `a -> b [ease_out -> c]` 전이(`linear`/`smooth`/`ease_in`/`ease_out`/`ease_in_out`/`snap`). 제어점 간격은 `>= 96`프레임(`2..16`점)이어야 합니다. 제어점 위치를 명시할 때는 리터럴이나 매개변수를 사용할 수 있습니다. 첫 위치는 정확히 0, 마지막 위치는 정확히 1이어야 하며 각 위치는 이전 위치보다 커야 합니다.
- **엔벨로프**: `gain { env = ad; attack = 0ms; peak = 0.95; curve = exp; }` (`0ms..10s` 어택) 및 `gain { env = adsr; attack = 20ms; decay = 120ms; sustain = 0.7; release = 150ms; peak = 0.9; curve = exp; }`. ADSR에서 어택, 디케이, 릴리스 시간의 합은 `vary_duration`이 허용하는 가장 짧은 스텝의 길이를 넘을 수 없습니다. 이 합이 스텝 길이와 정확히 같으면 서스테인 레벨을 유지할 시간이 남지 않습니다.
- **모듈 및 `params`**: 모듈은 `params { key = val; }`과 `export voice <id> : <type> { ... }` (또는 `export seq <id> { ... }`)를 선언합니다. 사운드는 블록 상단에서 상대 모듈(`import "../module/kit.ashfox" as kit;`) 또는 내장 표준 라이브러리(`import "std/sound/combat/blade" as blade;`)를 가져오며 필요 시 매개변수를 재정의(`{ pitch = 440hz; }`)해 `alias.voice_id`로 참조합니다. 여러 `params` 블록을 사용해도 각 매개변수 이름은 파일당 한 번만 선언하세요. 가져올 때 재정의한 값은 해당 별칭에만 적용됩니다. 사운드 스칼라 값에는 지수부의 숫자까지 합쳐 최대 1,024자리의 숫자를 사용할 수 있습니다.

## 보이스, 트루 스테레오 음원, FX, 변조

`voice <id> : <type> { ... }` 내부에 음원 속성, `gain` 블록/곡선, 선택 프로세서를 선언합니다:

- **음원 타입 (`:<type>`)**:
  - `: noise` — `color = white|pink|brown;` (2채널에서 비상관 스테레오 노이즈).
  - `: material` — `material = <preset>; pitch = <ctrl>; [size] [hardness] [damping] [brightness] [modes] [strike = mallet|scrape|bounce] [bounces] [twin_beat] [splash] [stereo_spread]` (`steel`, `iron`, `bronze`, `bell`, `wood`, `stone`, `glass`, `ceramic`, `bone`, `leather`; `pitch` `20..4000` Hz).
  - `: granular` — `texture = <preset>; density = <ctrl>; [grain_ms] [pitch] [spread] [burstiness] [turbulence] [stereo_width] [itd_ms]` (`ember`, `gravel`, `water`, `foliage`, `wind`, `spark`, `bubble`; `itd_ms` `0..0.6` ms).
  - `: osc` — `waveform = sine|triangle|saw|square|pulse; pitch = <ctrl>; [pulse_width] [unison = 1..4] [detune_cents]` (PolyBLEP + 스테레오 유니슨 확산).
  - `: fm` — `pitch = <ctrl>; ratio = <0.25..8>; index = <ctrl>; [vibrato_hz] [vibrato_cents]`.
  - `: vocal` — `pitch = <ctrl>; [vowels = oo -> aa -> uh;] [formants = [...];] [bandwidths = [...];] [breath] [jitter] [roughness] [growl] [chest] [nasal] [rattle] [bite]` (LF 성문 파형 + 직렬 4포먼트 필터 + `bite` 비선형 중고역 존재감).
  - `: chirp` — `pitch = <ctrl>; brightness = <ctrl>; [trill_hz] [trill_cents] [trill_depth] [breath] [jitter_cents]`.
  - `: whoosh` — `velocity = <ctrl>; [thickness] [doppler] [sweep_pan] [noise_tone]` (속도 세제곱 음압, 스트루할 와류 휘슬, 도플러 변이, 스테레오 패닝; `velocity`는 필수입니다).
  - `: waveguide` — `model = string|blade|creak|pipe; pitch = <ctrl>; [damping] [stiffness] [bow_pressure] [brightness]` (분산형 소수 지연 물리 도파관).
  - `: shockwave` — `pitch = <ctrl>; [rise_ms = 0.1..2ms] [duration_ms = 1..30ms] [punch = 0..1] [crack = 0..1] [tail = 0..1] [drive = 0..4] [stereo_spread = 0..1]` (1ms 미만 초음속 프리들랜더 N-파 크랙 + 빠른 피치 하강 포화 서브펀치 + 난류 공기 테일).
  - `: particles` — `texture = gravel|wood|bone|metal|ember|fizz; density = <10..4000>; [impulse_ms = 0.2..3.5ms] [pitch] [spread] [burstiness] [crispness] [stereo_width]` (샘플 0 즉시 접촉 스냅을 포함한 확률적 푸아송 0.2–3.5 ms 공명 마이크로 임펄스).
- **필터 및 EQ**: `highpass = <ctrl>;`, `lowpass = <ctrl>;`, `filter : <lowpass|highpass|bandpass|notch> { cutoff = <ctrl>; [q = <ctrl>;] }`, `eq { [low = (hz, db);] [mid = (hz, db, q);] [high = (hz, db);] }`.
- **물체 응답** — `body { rate = 24000hz; left = [1, -0.3, 0.1]; wet = 0.4; attack = 0.5; sustain = -0.2; }`에 정수 8000–48000 Hz, 채널당 −1..1 범위의 샘플 1–64개를 넣습니다. 모노 응답은 양쪽에 적용합니다. 선택 항목인 `right`는 스테레오에서만 같은 길이로 지정하며 각 채널을 독립적으로 처리합니다. 공통 선행 무음을 제거하고 48 kHz로 선형 보간한 뒤(최대 64프레임) 채널 평균 에너지를 1로 정규화합니다. 무음 응답은 허용하지 않습니다. 각 이벤트는 여기, 드라이브와 익사이터, 물체 응답(원음과 처리음의 선형 혼합 0..1), 스테레오 연동 1/25 ms 엔벌로프 추종기(선택 항목 attack과 sustain −1..1, 기본값 0, 게인 0..2), 출력 게인, 보이스 FX, 공용 공간 순으로 처리합니다. wet이 양수이면 사운드 길이 안에서 변환 후 프레임 수에서 1을 뺀 만큼 게인 엔벌로프를 연장합니다. 루프는 꼬리를 처음으로 넘기지 않고 결과를 한 번만 굽습니다.
- **드라이브, 익사이터 및 FX**: `drive : <tape|tube|grit|fold> { amount = <0..10>; }` (또는 `drive = <0..10>;`), `exciter { amount = <0..2>; [freq = <1200..8000hz>;] [air = <0..1>;] }` (4배 오버샘플링 2.5–12 kHz 배음 존재감 익사이터), 반복 가능한 `fx : <chorus|phaser|delay|shimmer> { ... }` (`time_ms`, `ping_pong`, `shift_semitones`, `damping = <hz>`), `pan = <ctrl>;` (`-1..1`), `duck { by = <voice>; amount = <0..1>; release_ms = <5..2000ms>; }`, `drift { target = <gain|cutoff|pitch|pan>; depth = <0..1>; [rate = <0.05..20hz>;] [seed = <int>;] }`.

보이스 FX 범위에는 양 끝값이 포함됩니다. 코러스와 페이저의 `rate`는 `0.05..8hz`입니다.
페이저의 `stages`는 `2..8` 범위의 정수입니다. 딜레이의 `feedback`은 `0..0.92`,
`damping`은 `300..18000hz`입니다. 시머의 `feedback`은 `0..0.85`입니다.

## 시퀀스, 공간, 루프, 오딧

각 `seq <id> { ... }`는 선택 `start = <dur>;`, `repeat { count = <N>; period = <dur>; }`, `step <id> { voice = <voiceRef>; at = <dur>; duration = <dur>; [gain = ...;] [pitch = <cents>;] [vary_timing = a..b;] [vary_pitch = a..b;] [vary_gain = a..b;] [vary_duration = a..b;] }`를 포함합니다.

`space`는 `preset`(`dry_close`, `timber_room`, `stone_hall`, `small_chamber`, `courtyard`, `cavern`, `ethereal`) 또는 맞춤 트루 스테레오 FDN-8 파라미터(`mix` `0..0.7`, `decay` `0.03..3s`, `damping` `800..16000hz`, `size` `0.2..3`, `pre_delay_ms` `0..80ms`, `width` `0..1.5`)를 지원합니다.

루프는 `[start, end)`를 잘라 smooth cosine/Hermite 겹침 `xfade` (`96..min(48000, floor(L/4))` 프레임)를 굽습니다. `ashfox check`는 음향 프로필(날카로운 타격은 `impact`, 둔탁한 타격은 `dull_impact`, 그 외 `body_fall`, `scrape`, `whoosh`, `tone` 등)에 따라 크레스트 팩터, 3 kHz 이상 에너지 비율, 스펙트럼 평탄도(잡음), 원샷의 온셋과 감쇠 시간을 평가하고 헤드룸, DC 오프셋, 무음, 스펙트럼 균형, 스테레오 위상과 IACC, 루프 연속성과 주기성, 변형 간 차이도 검사합니다(`build` 통과 기준은 모든 게이트 통과 및 75점 이상). 드라이 게임 원샷에는 `dry_close`(`< 6%` 믹스) 또는 공간 효과 생략을 권장하며, 잔향 리버브는 앰비언트/원거리 루프에 사용합니다.

## 전체 예제

{{source-code:0}}

{{source-code:1}}

제작 절차와 청취·전달 기준은 [사운드 만들고 검토하기](../guides/sounds.md)를 참고하세요.
