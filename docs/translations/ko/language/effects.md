# 절차적 효과음

[사운드](sounds.md) 안에 `sfx` 블록 하나를 씁니다. `std` 라이브러리를 선언한 워크스페이스에서 다음 예제를 `hit.ashfox`로 저장하세요. 공기가 움직이고 분홍 잡음이 접촉 순간을 표현한 뒤 나무가 울립니다.

```ashfox
ashfox 1
sound hit {
  preview inspect { sheet = inspect; }
  profile = foley; duration = 780ms; seed = 4;
  space { preset = timber_room; mix = 24%; }
  modal plank {
    ratios = [3.5, 6.1, 8.8, 10.2, 12, 14, 16, 19];
    q = 38; high_damping = 0; inharmonicity = 0.02;
    strike_noise = 0.38; scrape_noise = 0.48; compression = 0; mode_spacing = 3;
  }
  voice tick : particles {
    texture = wood; pitch = 690hz; density = 1350; burst = 6;
    impulse_ms = 3.2ms; spread = 1.15; lowpass = 1900hz;
    gain = smooth(0: 0 -> 0.02: 2 -> 0.18: 1.26 -> 0.38: 0.56 -> 0.7: 0.18 -> 1: 0);
  }
  voice scuff : noise {
    color = pink; highpass = 55hz; lowpass = 1350hz;
    gain = smooth(0: 0 -> 0.01: 2 -> 0.04: 0.16 -> 0.08: 0.024 -> 0.11: 0.03 -> 0.24: 0.16 -> 0.55: 0 -> 1: 0);
  }
  sfx {
    material = wood; bank = plank; action = mallet;
    intensity = 0.7; size = 0.5; hardness = 0.88; damping = 0.48; variation = 1;
    whoosh { duration = 128ms; }
    transient { at = 108ms; duration = 165ms; sweetener = tick; }
    body { at = 112ms; duration = 560ms; sweetener = scuff; }
  }
  master { target = -18lufs; peak = -1.5db; limit = true; }
}
```

`whoosh`, `transient`, `body` 중 하나 이상을 고르고 각각 한 번만 씁니다. 레이어는 `at`(기본값 `0s`)에 시작하고 소리 길이 안에서 최소 20ms의 `duration`이 필요합니다. 레이어 안에 `sweetener = tick;`을 넣으면 선언한 보이스를 함께 재생합니다. 가져온 보이스는 `sweetener = kit.tick;`처럼 씁니다. 시작점, 길이, 게인 배율, 출력 경로를 공유하며 두 스텝 모두 보이스, 잔향, 비용 한도에 포함됩니다. 블록이 시퀀스를 생성합니다. 직접 합성할 때는 보이스와 시퀀스를 명시하세요.

## 재질과 동작

몸체에는 물리 재질이 필요합니다. 기본적으로 현재 파일이나 워크스페이스에서 재질과 이름이 같은 모달 뱅크를 찾습니다. 가져온 모듈에서 이름이 다른 프로필을 쓰려면 `material = metal; bank = kit.steel;`로 지정하세요. 표준 뱅크는 `wood`, `stone`, `glass`, `bone`을 바로 제공합니다. `metal`에는 예를 들어 `steel`을 연결하세요. `flesh`, `shell`, `jelly`, `energy_membrane`은 모달 프로필을 직접 제공하세요. 프로필이 없으면 컴파일에 실패합니다. 가진 방식은 `action = mallet;`(기본값), `scrape`, `bounce` 중에서 따로 고릅니다.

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

예제들을 사운드 엔트리로 등록하고 `ashfox check .ashfoxworkspace`와 `ashfox build .ashfoxworkspace`를 실행하세요. 엔트리 폴더에서 `ashfox render hit.ashfox --view inspect --output hit.png`를 실행하세요.
