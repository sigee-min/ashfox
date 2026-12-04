# 런타임 SDK (`--sdk three|unity|godot`)

Ashfox는 컴파일된 빌드 산출물과 함께 외부 의존성이 없는 엔진별 런타임 래퍼 코드를 생성할 수 있습니다. 단 한 줄의 임포트로 모델, LOD, `.hooks.json` 앵커, 물리 콜라이더, 가산(Additive) VFX, 끊김 없는 루프 오디오, 애니메이션 큐를 게임에 연결할 수 있습니다.

## SDK 파일 생성

`ashfox build`에 `--sdk` 플래그를 전달합니다(쉼표 구분 또는 반복 지정 가능):

```sh
npx --no-install ashfox build .ashfoxworkspace --sdk three --json
npx --no-install ashfox build .ashfoxworkspace --sdk three,unity,godot --json
```

또는 `.ashfoxworkspace`에 `sdk` 배열을 선언할 수 있습니다(기본값 `[]`):

```json
{
  "sdk": ["three", "godot"]
}
```

생성된 파일은 `<build.directory>/sdk/` 아래에 결정론적으로 출력됩니다:

| 타겟 | 생성 파일 | 런타임 기능 |
| --- | --- | --- |
| `three` | `ashfox-three.ts` | `GLTFLoader` + `MeshoptDecoder`, `MSFT_lod` -> `THREE.LOD`, `KHR_materials_unlit` 및 `ashfoxBlendMode` -> 공유 스트레이트 알파 블렌드 표(`additive` -> `THREE.AdditiveBlending`, `blend`/`premul` -> `THREE.NormalBlending`), `.hooks.json` 앵커/콜라이더, 프레임 정확도 `ashfoxCues` (`vfx` 풀링, `loopStartSample`/`loopEndSample` 기반 풀링 WebAudio 3D `PositionalAudio`와 `stream` 변형의 미디어 요소 스트리밍, `onCue` 월드 좌표 전달), 지오메트리/머티리얼/텍스처를 공유하는 스켈레톤 안전 복제 기반 URL별 glTF 템플릿 캐시, `spawnInstanced()` 및 GPU-BAT `createCrowd()` 군중 렌더링, `getStats()` |
| `unity` | `AshfoxRuntime.cs`, `AshfoxAssetActor.cs` | `MonoBehaviour` 매니페스트/훅/VFX 로더, `RegisterVfxPrefab` 시 `.vfx.json` 블렌드 모드를 VFX 프리팹 머티리얼에 적용(`_SrcBlend`/`_DstBlend`), `CapsuleCollider`/`BoxCollider` 자동 부착, VFX 풀링, `AudioSource` 3D 재생, `AnimationEvent` 큐 브리지, `CreateCrowd()` (`AshfoxCrowdBatch` RGBAHalf BAT 인스턴싱 + `CrowdSkinShaderSource`) |
| `godot` | `ashfox_runtime.gd`, `ashfox_actor.gd` | Godot 4 `Node3D` 래퍼, `AnimationPlayer`, 풀링된 VFX 머티리얼에 `.vfx.json` 블렌드 모드 적용(`BLEND_MODE_ADD`/`MIX`, unshaded), `Marker3D` 앵커, `CollisionShape3D`, `AudioStreamPlayer3D` (`LOOPSTART`/`LOOPLENGTH`), `cue_triggered` 시그널, `create_crowd()` (`MultiMeshInstance3D` + RGBA16F BAT 셰이더) |

## Three.js 빠른 시작

```ts
import * as THREE from 'three';
import { createAshfoxRuntime } from './dist/build/sdk/ashfox-three';

const runtime = createAshfoxRuntime({
  scene,
  audioListener,
  manifestUrl: './dist/game/game-assets/assets.json',
});

const goblin = await runtime.spawn('creature.goblin_raider', { position: [4, 0, -2] });
goblin.onCue('melee_hitbox', (cue) => {
  applyDamageCone(cue.worldPosition, cue.data);
});
goblin.play('flame_cleave');

// 프레임 루프에서 호출:
runtime.update(dt);
```

- `actor.anchors`와 `actor.getAnchor(id)`는 `anchor_<id>` 씬 노드 또는 `.hooks.json` 앵커를 반환합니다.
- `actor.colliders`는 `.hooks.json` 또는 `assets.json`의 `capsule` / `box` 콜라이더 세트를 노출합니다.
- `actor.getHitZone(collider)`는 본에 바인딩된 치명타·헤드샷 판정용 `hitzone` 메타데이터(`id`, `bone`, `multiplier`, `tag`)를 반환합니다.
- `actor.setDamageState(state)`(`"intact" | "damaged" | "destroyed"`)는 손상 상태 노드·변형을 전환하고 `"damage_state"` 이벤트 큐를 발생시킵니다.
- `runtime.update(dt, cameraOrPos?)`는 거리 기반 LOD 스로틀링(LOD0 매 프레임, LOD1 2프레임마다, LOD2 4프레임마다, 컬링 거리 이상은 스키닝 생략)으로 믹서를 갱신하면서 큐 타이머는 항상 실제 `dt`로 진행합니다.
- `actor.equip(socket, assetId)`(`null` 지정 시 해제)는 선언된 모델 소켓 앵커에 Three.js, Unity(`Equip`), Godot(`equip`) 런타임에서 장비를 착탈합니다.
- `actor.lod`는 `MSFT_lod` 티어(`*_LOD0`, `*_LOD1`, `*_LOD2`)가 존재할 때 `THREE.LOD` 그룹을 노출합니다.
- `runtime.createCrowd(id, maxCount)`(Three.js), `runtime.CreateCrowd(...)`(Unity), `runtime.create_crowd(...)`(Godot)는 `settings { crowd = true; }`로 베이크된 `<name>.bat.bin`·`<name>.bat.json` 본 애니메이션 텍스처를 사용해 메시당 단일 GPU 인스턴스 배치로 군중을 렌더링하고 인스턴스별 클립·위상·루프·속도(`play(...)`)를 제어합니다.
- `runtime.loadWorld(idOrUrl)`(Three.js), `runtime.LoadWorldFromJson(...)` / `LoadWorldFromStreamingAssets(...)`(Unity), `runtime.load_world(...)`(Godot)는 컴파일된 `world_horizon.glb`와 선택적 `world_canopy.glb`를 마운트하고, `streamAround` / `ChunksInRadius` / `chunks_in_radius`로 카메라 주변 `chunks/c_x_z.glb`와 `.nav.bin` / `.height.bin`을 스트리밍하며, 시간대·날씨 상태(`setTimeStage`, `setWeather`, `getActiveNightLights`), 길찾기(`findPath`, `isWalkableAt`), 인카운터 존(`zonesAt`, `rollEncounter`)을 제어하고 `dispose()` 시 청크를 깔끔하게 해제합니다.

## Unity C# 연동

```csharp
using Ashfox.Runtime;
using UnityEngine;

public class EncounterSpawner : MonoBehaviour
{
    public AshfoxRuntime runtime;
    public GameObject goblinPrefab;

    void Start()
    {
        runtime.LoadManifestFromStreamingAssets("assets.json");
        var actor = runtime.Spawn("creature.goblin_raider", goblinPrefab, new Vector3(4, 0, -2), Quaternion.identity);
        actor.OnCue += cue => Debug.Log($"Cue {cue.name} at {cue.worldPosition}");
        actor.Play("flame_cleave");
    }
}
```

## Godot 4 GDScript 연동

```gdscript
extends Node3D

@onready var runtime := AshfoxRuntime.new()

func _ready() -> void:
	add_child(runtime)
	runtime.load_manifest("res://game-assets/assets.json")
	var goblin := runtime.spawn("creature.goblin_raider", preload("res://goblin.tscn"), Vector3(4, 0, -2))
	goblin.cue_triggered.connect(func(cue_name, world_pos, payload): print(cue_name, world_pos, payload))
	goblin.play("flame_cleave")
```
