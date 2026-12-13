class ParticleBudget:
	static func reserve(tier: Dictionary, intensity: float, rain: bool) -> Array:
		var capacity := mini(tier.weatherParticlesMax, tier.ambientParticlesMax)
		var used := clampi(roundi(capacity * intensity), 1, capacity) if intensity > 0.0001 else 0
		var splash := mini(2048, floori(used * 0.2)) if rain and tier.weatherSplashes else 0
		var draws := int(used > 0) + int(splash > 0)
		return [used - splash, splash, tier.ambientParticlesMax - used, tier.ambientDrawCallsMax - draws]

	static func allocate(budget: Dictionary, demand: int, new_bucket: bool) -> int:
		if new_bucket and budget.draws <= 0:
			return 0
		var count := mini(budget.particles, demand)
		budget.particles -= count
		if new_bucket and count > 0:
			budget.draws -= 1
		return count
