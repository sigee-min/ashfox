        public bool TickAnimation(float dt, float distanceSq, int frameIndex)
        {
            if (LifecycleState == "disposed") return false;
            if (LifecycleState == "dead") {
                _deathTimer += dt;
                if (_deathHoldSeconds >= 0f && _deathTimer >= _deathHoldSeconds) { LifecycleState = "despawning"; _deathTimer = 0f; }
                return false;
            }
            if (LifecycleState == "despawning") {
                _deathTimer += dt;
                float u = Mathf.Clamp01(_deathTimer / _deathFadeSeconds);
                var pos = transform.position; pos.y = _deathBaseY - _deathSinkMeters * u; transform.position = pos;
                if (u >= 1f) { gameObject.SetActive(false); if (_deathAutoDispose) Destroy(gameObject); }
                return false;
            }
            TickCues(dt);
            AdvanceClip(dt);
            if (_animator == null) { if (LifecycleState == "dying") EnterDeadState(); return false; }
            if (_animator.enabled) _animator.enabled = false;
            if (LifecycleState == "dying" && (ClipLength() <= 0f || _clipTime >= ClipLength())) { EvaluatePose(); ApplyEquippedOffhandIk(); EnterDeadState(); return true; }
            if (distanceSq >= AshfoxRuntime.AnimCullDistance * AshfoxRuntime.AnimCullDistance) return false;
            int stride = distanceSq >= AshfoxRuntime.Lod2Distance * AshfoxRuntime.Lod2Distance ? 4 : (distanceSq >= AshfoxRuntime.Lod1Distance * AshfoxRuntime.Lod1Distance ? 2 : 1);
            if (stride > 1 && (frameIndex % stride) != 0) return false;
            EvaluatePose(); ApplyEquippedOffhandIk();
            return true;
        }
        private void EnterDeadState() { LifecycleState = "dead"; _deathTimer = 0f; if (_lodGroup != null) _lodGroup.ForceLOD(0); }
        private AnimationClip FindDeathClip(string requested)
        {
            if (!string.IsNullOrEmpty(requested)) { var exact = FindClip(requested); if (exact != null) return exact; }
            if (!string.IsNullOrEmpty(requested) && requested != "death") return null;
            var ctrl = _animator != null ? _animator.runtimeAnimatorController : null;
            if (ctrl == null) return null;
            foreach (var c in ctrl.animationClips) if (c != null && DeathClipRegex.IsMatch(c.name)) return c;
            return null;
        }
        public void Die(string clipName = "death", float holdSeconds = -1f, float fadeSeconds = 1f, float sinkMeters = 0.6f, bool autoDispose = true)
        {
            if (LifecycleState != "alive") return;
            LifecycleState = "dying"; _deathHoldSeconds = holdSeconds; _deathFadeSeconds = Mathf.Max(0.01f, fadeSeconds); _deathSinkMeters = sinkMeters; _deathAutoDispose = autoDispose; _deathTimer = 0f; _deathBaseY = transform.position.y;
            foreach (var col in _hitZones.Keys) if (col != null) col.enabled = false;
            if (_runtime != null) { foreach (var s in _loopSources.Values) _runtime.ReturnAudioSource(s); _loopSources.Clear(); foreach (var v in _ownedLoopVfx) if (v != null) _runtime.StopVfx(v); _ownedLoopVfx.Clear(); }
            var resolved = FindDeathClip(clipName);
            if (resolved != null) { StartClip(resolved.name); if (_lodGroup != null) _lodGroup.ForceLOD(0); return; }
            EnterDeadState();
        }

        private void TickCues(float dt)
        {
            CueClock += dt;
            for (int i = _timedCues.Count - 1; i >= 0; i--)
            {
                var item = _timedCues[i];
                if (CueClock < item.time) continue;
                _timedCues.RemoveAt(i);
                OnCue?.Invoke(new AshfoxCuePayload { name = item.name, anchor = item.anchor, worldPosition = GetAnchor(item.anchor).position });
            }
        }

        private void IndexHierarchy()
        {
            _bones.Clear(); _anchors.Clear(); _damageNodes.Clear(); _renderers.Clear();
            foreach (var tr in GetComponentsInChildren<Transform>(true))
            {
                if (!_bones.ContainsKey(tr.name)) _bones[tr.name] = tr;
                if (tr.name.StartsWith("anchor_", StringComparison.Ordinal)) _anchors[tr.name.Substring(7)] = tr;
                if (IsDamageNode(tr.name)) _damageNodes.Add(tr);
                var r = tr.GetComponent<Renderer>();
                if (r != null) _renderers.Add(r);
            }
        }

        private static bool IsDamageNode(string name) =>
            name.EndsWith("_intact", StringComparison.Ordinal) || name.EndsWith("_damaged", StringComparison.Ordinal) || name.EndsWith("_destroyed", StringComparison.Ordinal);

        private void ValidateAnchors(AshfoxHooksDocument hooks)
        {
            if (hooks?.anchors == null) return;
            foreach (var decl in hooks.anchors) if (!_anchors.ContainsKey(decl.id)) ReportMissingNode("anchor_" + decl.id);
        }

        private void ReportMissingNode(string nodeName)
        {
            if (_reportedMissing.Add(nodeName)) Debug.LogError("ashfox: " + AssetId + " has no GLB node \"" + nodeName + "\"; anchors and hitzones resolve only from the exported GLB nodes", this);
        }

        private Transform FindBoneTransform(string boneName)
        {
            if (string.IsNullOrEmpty(boneName)) return transform;
            string leaf = boneName.Substring(boneName.LastIndexOf('/') + 1);
            return _bones.TryGetValue(leaf, out var tr) ? tr : transform;
        }

        private void AttachColliders(AshfoxColliderSet set)
        {
            _hitZones.Clear();
            if (set?.colliders != null)
            {
                foreach (var item in set.colliders)
                {
                    var center = AshfoxGltfSpace.ToUnity(item.center);
                    if (item.shape == "capsule") { var cap = gameObject.AddComponent<CapsuleCollider>(); cap.direction = 1; cap.center = center; cap.radius = item.radius; cap.height = item.height; }
                    else { var box = gameObject.AddComponent<BoxCollider>(); box.center = center; box.size = item.size != null && item.size.Length == 3 ? new Vector3(item.size[0], item.size[1], item.size[2]) : Vector3.one; }
                }
            }
            if (set?.hitzones == null) return;
            foreach (var hz in set.hitzones) AttachHitZone(hz);
        }

        private void AttachHitZone(AshfoxHitZoneEntry hz)
        {
            if (!_bones.TryGetValue("hitzone_" + hz.id, out var node)) { ReportMissingNode("hitzone_" + hz.id); return; }
            var go = node.gameObject;
            Collider col;
            if (hz.shape == "sphere") { var sp = go.AddComponent<SphereCollider>(); sp.radius = hz.radius > 0 ? hz.radius : 0.25f; col = sp; }
            else if (hz.shape == "capsule") { var cap = go.AddComponent<CapsuleCollider>(); cap.direction = 1; cap.radius = hz.radius > 0 ? hz.radius : 0.25f; cap.height = hz.height > 0 ? hz.height : 1.0f; col = cap; }
            else { var bx = go.AddComponent<BoxCollider>(); bx.size = hz.size != null && hz.size.Length == 3 ? new Vector3(hz.size[0], hz.size[1], hz.size[2]) : Vector3.one; col = bx; }
            col.isTrigger = true;
            _hitZones[col] = hz;
        }

        public void SetDamageState(string state)
        {
            DamageState = state;
            string suffix = "_" + state;
            foreach (var tr in _damageNodes) if (tr != null) tr.gameObject.SetActive(tr.name.EndsWith(suffix, StringComparison.Ordinal));
            if (_damageInstance != null) { Destroy(_damageInstance); _damageInstance = null; }
            if (_damagePrefabs.TryGetValue(state, out var prefab) && prefab != null)
            {
                _damageInstance = Instantiate(prefab, transform);
                _damageInstance.name = "damage_" + state;
            }
            _lodGroup = GetComponentInChildren<LODGroup>(true);
            if (_lodGroup != null) _lodGroup.ForceLOD(LifecycleState == "dying" || LifecycleState == "dead" ? 0 : -1);
            var ds = Hooks?.damageState;
            if (state != "intact" && ds != null && _runtime != null)
            {
                if (!string.IsNullOrEmpty(ds.breakVfx)) _runtime.SpawnVfx(ds.breakVfx, transform);
                if (!string.IsNullOrEmpty(ds.breakSound)) PlaySound(ds.breakSound);
            }
        }

        private void ValidateArmorBinding(string socket, AshfoxArmorMeta childArmor)
        {
            if (childArmor == null) return;
            if (string.IsNullOrEmpty(childArmor.rig) || string.IsNullOrEmpty(childArmor.slot))
                throw new System.ArgumentException($"Malformed armor metadata on socket {socket}: rig and slot must be nonempty strings.", nameof(socket));
            if (Rig == null || string.IsNullOrEmpty(Rig.contract))
                throw new System.InvalidOperationException($"Cannot equip armor for rig {childArmor.rig} onto socket {socket}: host actor declares no rig contract.");
            if (!string.Equals(Rig.contract, childArmor.rig, StringComparison.Ordinal))
                throw new System.ArgumentException($"Armor rig mismatch on socket {socket}: piece targets {childArmor.rig}, but host rig is {Rig.contract}.", nameof(socket));
            if (!string.Equals(socket, childArmor.slot, StringComparison.Ordinal))
                throw new System.ArgumentException($"Armor slot mismatch: piece is authored for {childArmor.slot}, cannot equip onto {socket}.", nameof(socket));
        }

        public AshfoxAssetActor Equip(string socket, GameObject prefab, string assetId = null, string hooksJson = null)
        {
            if (prefab == null) { if (_equipped.TryGetValue(socket, out var prevNull) && prevNull != null) { Destroy(prevNull.gameObject); _equipped.Remove(socket); } ApplyEquippedOffhandIk(); return null; }
            if (!_anchors.TryGetValue(socket, out var mount)) throw new System.ArgumentException($"Unknown socket {socket}: the rig declares no anchor or socket with that id.", nameof(socket));
            var hooks = string.IsNullOrEmpty(hooksJson) ? null : AshfoxRuntime.LoadHooksFromJson(hooksJson);
            ValidateArmorBinding(socket, hooks?.armor ?? _runtime?.GetAssetEntry(assetId)?.armor);
            if (_equipped.TryGetValue(socket, out var prev) && prev != null) { Destroy(prev.gameObject); _equipped.Remove(socket); }
            var go = Instantiate(prefab, mount, false);
            var child = go.GetComponent<AshfoxAssetActor>() ?? go.AddComponent<AshfoxAssetActor>();
            child.Initialize(_runtime, assetId ?? socket, hooks, hooks?.colliders);
            AlignGripToMount(child, go.transform);
            _equipped[socket] = child;
            if (World != null) child.BindOwningWorld(World);
            ApplyEquippedOffhandIk();
            return child;
        }

        private static void AlignGripToMount(AshfoxAssetActor child, Transform rootTr)
        {
            rootTr.localPosition = Vector3.zero;
            rootTr.localRotation = Quaternion.identity;
            rootTr.localScale = Vector3.one;
            Transform anchorTr = null;
            foreach (var key in AshfoxSdkTuning.EquipAlignmentAnchors)
                if (child._anchors.TryGetValue(key, out var found) && found != null) { anchorTr = found; break; }
            if (anchorTr == null) return;
            var inverse = anchorTr.worldToLocalMatrix * rootTr.localToWorldMatrix;
            Vector3 x = inverse.GetColumn(0), y = inverse.GetColumn(1), z = inverse.GetColumn(2);
            rootTr.localPosition = inverse.GetColumn(3);
            rootTr.localRotation = Quaternion.LookRotation(z, y);
            rootTr.localScale = new Vector3(inverse.determinant < 0f ? -x.magnitude : x.magnitude, y.magnitude, z.magnitude);
        }

        private void ApplyEquippedOffhandIk()
        {
            foreach (var chain in AshfoxSdkTuning.OffhandIkChains)
                TrySolveOffhandChain(chain.WeaponSocket, chain.FreeSocket, chain.UpperBone, chain.LowerBone, chain.HandBone, chain.Pole);
        }

        private void TrySolveOffhandChain(string primarySock, string oppositeSock, string upperId, string lowerId, string handId, Vector3 localPole)
        {
            if (_equipped.ContainsKey(oppositeSock)) return;
            if (!_equipped.TryGetValue(primarySock, out var weapon) || weapon == null) return;
            if (!weapon._anchors.TryGetValue(AshfoxSdkTuning.OffhandIkGrip, out var targetTr) || targetTr == null) return;
            if (!_bones.TryGetValue(upperId, out var upper) || !_bones.TryGetValue(lowerId, out var lower)) return;
            var eff = _anchors.TryGetValue(oppositeSock, out var sockTr) ? sockTr : (_bones.TryGetValue(handId, out var hTr) ? hTr : null);
            if (eff == null) return;
            SolveTwoBoneArmIk(upper, lower, eff, targetTr.position, transform.TransformDirection(localPole).normalized);
        }

        public static void SolveTwoBoneArmIk(Transform upper, Transform lower, Transform effector, Vector3 targetPos, Vector3 poleDir)
        {
            Vector3 s = upper.position, e = lower.position, h = effector.position;
            float uLen = Vector3.Distance(e, s), lLen = Vector3.Distance(h, e);
            if (uLen < 1e-4f || lLen < 1e-4f) return;
            float minR = Mathf.Abs(uLen - lLen) + 1e-4f, maxR = (uLen + lLen) * 0.999f;
            float dist = Vector3.Distance(targetPos, s);
            float reach = Mathf.Clamp(dist, minR, Mathf.Max(minR, maxR));
            Vector3 aim = dist > 1e-6f ? (targetPos - s) / dist : (e - s).normalized;
            float cosA = Mathf.Clamp((uLen * uLen + reach * reach - lLen * lLen) / (2f * uLen * reach), -1f, 1f);
            float sinA = Mathf.Sqrt(Mathf.Max(0f, 1f - cosA * cosA));
            Vector3 pole = poleDir - Vector3.Dot(poleDir, aim) * aim;
            if (pole.sqrMagnitude < 1e-6f) pole = Vector3.Cross(aim, Mathf.Abs(aim.z) < 0.9f ? Vector3.forward : Vector3.right);
            pole.Normalize();
            Vector3 mid = s + aim * (uLen * cosA) + pole * (uLen * sinA);
            Vector3 end = s + aim * reach;
            upper.rotation = Quaternion.FromToRotation((e - s).normalized, (mid - s).normalized) * upper.rotation;
            Vector3 e2 = lower.position, h2 = effector.position;
            lower.rotation = Quaternion.FromToRotation((h2 - e2).normalized, (end - e2).normalized) * lower.rotation;
        }

        public void Play(string clipName)
        {
            if (LifecycleState != "alive") return;
            StartClip(clipName);
        }
        private void StartClip(string clipName)
        {
            _activeClip = FindClip(clipName); _activeStateName = clipName ?? ""; _clipTime = 0f; _clipFirstTick = true;
            _clipMeta = _runtime != null ? _runtime.FindClipMeta(AssetId, clipName) : null;
            if (_clipMeta == null) Debug.LogError("ashfox: no clip metadata for " + AssetId + "/" + clipName + "; call AshfoxRuntime.RegisterModelGlb(assetId, glbBytes) so authored cues and loop mode apply", this);
        }

        private AnimationClip FindClip(string clipName)
        {
            var ctrl = _animator != null ? _animator.runtimeAnimatorController : null;
            if (ctrl == null) return null;
            foreach (var c in ctrl.animationClips) if (c != null && c.name == clipName) return c;
            return null;
        }

        private float ClipLength() => _clipMeta != null ? _clipMeta.durationSeconds : (_activeClip != null ? _activeClip.length : 0f);
        private bool ClipLoops() => LifecycleState != "dying" && (_clipMeta != null ? _clipMeta.loop : _activeClip != null && _activeClip.isLooping);

        private void EvaluatePose()
        {
            if (string.IsNullOrEmpty(_activeStateName)) return;
            float len = ClipLength();
            _animator.Play(_activeStateName, 0, len > 0f ? Mathf.Clamp01(_clipTime / len) : 0f);
            _animator.Update(0f);
        }

        private void AdvanceClip(float dt)
        {
            if (string.IsNullOrEmpty(_activeStateName)) return;
            float len = ClipLength();
            float scaled = dt * (_animator != null ? Mathf.Max(0f, _animator.speed) : 1f);
            if (len <= 0f || scaled <= 0f) return;
            float prev = _clipTime; float next = prev + scaled;
            if (ClipLoops())
            {
                while (next >= len) { FireCueWindow(prev, len, _clipFirstTick); prev = 0f; next -= len; _clipFirstTick = true; }
                FireCueWindow(prev, next, _clipFirstTick);
                _clipTime = next;
            }
            else
            {
                float clamped = Mathf.Min(next, len);
                if (clamped >= prev) FireCueWindow(prev, clamped, _clipFirstTick);
                _clipTime = clamped;
            }
            _clipFirstTick = false;
        }

        private void FireCueWindow(float from, float to, bool inclusive)
        {
            if (_clipMeta == null) return;
            foreach (var cue in _clipMeta.cues)
            {
                bool inRange = inclusive ? (cue.time >= from && cue.time <= to) : (cue.time > from && cue.time <= to);
                if (inRange) DispatchCue(cue);
            }
        }

        private void DispatchCue(AshfoxClipCue cue)
        {
            if (cue.kind == "vfx")
            {
                var vfx = _runtime != null ? _runtime.SpawnVfx(cue.name, GetAnchor(cue.anchor)) : null;
                if (vfx != null && _runtime.IsVfxLoop(cue.name)) _ownedLoopVfx.Add(vfx);
                return;
            }
            if (cue.kind == "sound") { PlaySound(cue.name); return; }
            var payload = new AshfoxCuePayload { kind = cue.kind, name = cue.name, anchor = cue.anchor, dataJson = cue.payloadJson, worldPosition = GetAnchor(cue.anchor).position };
            OnCue?.Invoke(payload); onCueTriggered.Invoke(payload);
        }

        public bool PlaySound(string soundId)
        {
            if (_runtime == null || string.IsNullOrEmpty(soundId)) return false;
            if (!_runtime.IsLoop(soundId))
            {
                if (_oneShotSource == null) _oneShotSource = _runtime.RentAudioSource();
                SyncSource(_oneShotSource);
                return _runtime.TryPlaySound(soundId, _oneShotSource);
            }
            if (_loopSources.TryGetValue(soundId, out var active) && active != null) return true;
            var loop = _runtime.RentAudioSource();
            SyncSource(loop);
            if (!_runtime.TryPlaySound(soundId, loop)) { _runtime.ReturnAudioSource(loop); return false; }
            _loopSources[soundId] = loop;
            return true;
        }

        public void StopSound(string soundId)
        {
            if (!_loopSources.TryGetValue(soundId, out var source)) return;
            _loopSources.Remove(soundId);
            if (_runtime != null) _runtime.ReturnAudioSource(source);
        }

        private void SyncSource(AudioSource source) { if (source != null) source.transform.position = transform.position; }

        private void LateUpdate()
        {
            if (_oneShotSource != null) SyncSource(_oneShotSource);
            foreach (var source in _loopSources.Values) SyncSource(source);
        }

        private void OnDestroy()
        {
            LifecycleState = "disposed";
            foreach (var material in _ownedWetMats)
            {
                World?.ForgetReceiver(material);
                if (material != null) Destroy(material);
            }
            _ownedWetMats.Clear();
            _wetMatMap.Clear();
            _wetSources.Clear();
            if (_runtime == null) return;
            _runtime.ReturnAudioSource(_oneShotSource); _oneShotSource = null;
            foreach (var source in _loopSources.Values) _runtime.ReturnAudioSource(source);
            _loopSources.Clear();
            foreach (var vfx in _ownedLoopVfx) if (vfx != null) _runtime.StopVfx(vfx);
            _ownedLoopVfx.Clear();
        }
    }
}
// @ashfox:actor-end
