# 절차적 효과음

[사운드](sounds.md) 안에 `sfx` 블록 하나를 씁니다. 다음은 타격의 레이어 배치만 보여 주는 구문입니다. 동작이 시작되고 100ms 뒤에 접촉과 재질 반응이 함께 시작됩니다.

```text
sfx {
  material = wood; action = mallet;
  whoosh { duration = 120ms; }
  transient { at = 100ms; duration = 40ms; }
  body { at = 100ms; duration = 300ms; }
}
```

| 필드 | 역할 |
| --- | --- |
| `whoosh` | 접촉 전후의 움직임을 지정합니다. |
| `transient` | 처음 접촉하는 순간을 지정합니다. |
| `body` | 재질의 반응을 지정합니다. `material`이 필요합니다. |
| `material`, `bank`, `action` | 재질과 모달 프로필을 고르고 가진 방식을 따로 지정합니다. |
| `sweetener` | 레이어 안에서 보조음으로 쓸 보이스를 지정합니다. |
| `intensity`, `size`, `hardness`, `damping`, `variation` | 블록 전체에 적용할 조절값을 지정합니다. |

`whoosh`, `transient`, `body` 중 하나 이상을 고르고 각각 한 번만 씁니다. 레이어는 `at`(기본값 `0s`)에 시작하고 소리 길이 안에서 최소 20ms의 `duration`이 필요합니다. 레이어 안에 `sweetener = tick;`을 넣으면 선언한 보이스를 함께 재생합니다. 가져온 보이스는 `sweetener = kit.tick;`처럼 씁니다. 시작점, 길이, 게인 배율, 출력 경로를 공유하며 두 스텝 모두 보이스, 잔향, 비용 한도에 포함됩니다. 블록이 시퀀스를 생성합니다. 직접 합성할 때는 보이스와 시퀀스를 명시하세요.

## 재질과 동작

기본적으로 현재 파일이나 워크스페이스에서 재질과 이름이 같은 모달 뱅크를 찾습니다. 가져온 모듈에서 이름이 다른 프로필을 쓰려면 `material = metal; bank = kit.steel;`로 지정하세요. 표준 뱅크는 `wood`, `stone`, `glass`, `bone`을 바로 제공합니다. `metal`에는 예를 들어 `steel`을 연결하세요. `flesh`, `shell`, `jelly`, `energy_membrane`은 모달 프로필을 직접 제공하세요. 프로필이 없으면 컴파일에 실패합니다. 가진 방식은 `action = mallet;`(기본값), `scrape`, `bounce` 중에서 따로 고릅니다.

## 조절값

다섯 값 모두 0~1 사이의 유한한 수이며 기본값은 0.5입니다. [자동 생성된 범위 표](README.md#sfx)를 참고하세요. intensity는 마스터링 전 스텝 게인을 0.1에서 1까지 높입니다. 목표 음량을 정하면 게인 변화가 보정될 수 있습니다. size는 물리 크기를 0.5에서 2까지, 공기층 두께를 0.1에서 0.4까지 늘립니다. hardness는 부드러움에서 단단함으로 변하며 접촉음과 바람 소리를 밝게 합니다. damping은 울림을 줄입니다. variation은 움직임과 몸체의 음높이 변동 폭을 0에서 ±100센트까지 넓힙니다. 접촉 잡음과 보조음에는 적용하지 않습니다. 시간, 레벨, 필터를 연동하는 변화는 이 음높이 조절과 별도입니다(#5112).

레이어와 스텝 이름으로 난수 흐름을 구분하므로 다른 레이어를 바꾸어도 유지됩니다. 검사 시트에는 시드, 조절값, 활성 레이어가 표시됩니다.

## 한 번 스쳐 가는 바람

```ashfox
ashfox 1
sound gust {
  preview inspect { sheet = inspect; }
  profile = whoosh; duration = 600ms; seed = 42;
  voice wake : noise {
    color = pink; lowpass = 1280hz;
    gain = smooth(0: 0 -> 0.28: 0.08 -> 0.51: 0.34 -> 0.74: 0.16 -> 1: 0);
  }
  sfx {
    size = 0.2; hardness = 0.76; variation = 0.9;
    whoosh { duration = 540ms; sweetener = wake; }
  }
  master { target = -18lufs; peak = -1.5db; limit = true; }
}
```

예제를 `gust.ashfox`로 저장하고 워크스페이스에 사운드 엔트리로 등록하세요. `ashfox check .ashfoxworkspace`와 `ashfox build .ashfoxworkspace`를 실행한 뒤 엔트리 폴더에서 `ashfox render gust.ashfox --view inspect --output gust.png`를 실행하세요.
