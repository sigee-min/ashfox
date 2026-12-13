class ParticleBudget:
	static func reserve(tier: Dictionary, intensity: float, rain: bool) -> Array:
		var capacity := mini(tier.weatherParticlesMax, tier.ambientParticlesMax)
		var used := clampi(roundi(capacity * intensity), 1, capacity) if intensity > 0.0001 else 0
		var splash := mini(2048, floori(used * 0.2)) if rain and tier.weatherSplashes else 0
		var draws := int(used > 0) + int(splash > 0)
		return [used - splash, splash, tier.ambientParticlesMax - used, tier.ambientDrawCallsMax - draws]

	static func allocate(demand: Array, remaining: int, draws: int) -> Array:
		var result := []
		for i in range(demand.size()):
			var count := mini(remaining, demand[i]) if draws > 0 else 0
			result.append(count)
			remaining = remaining - count
			draws = draws - int(count > 0)
		return result
