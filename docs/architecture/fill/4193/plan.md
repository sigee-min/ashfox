# Room acoustics

The listener owns one state per committed world. Six axis casts measure the floor,
ceiling and walls up to 24 m. Only misses are open. Confidence is the known
fraction (0–1), openness the fraction of known directions escaping (0–1).
Opposing distances give three spans (0.5–48 m). Round trips at 343 m/s give
first reflections (0.002–0.14 s). Surface low, mid and high absorption and
reflection are energy fractions with sum at most one per band. Reflected
energy and dimensions set RT60 (0.06–2 s), damping cutoff (800–16000 Hz)
and wet send (0–0.7). An exposed ceiling and open sides give dry playback.

Zone weights rise from zero at the boundary to one over the declared fade
distance. Apply lower priority first, then ascending stable ID, interpolating
only specified fields. Explicit zero is silence. Smooth room targets over
120 ms, direct obstruction over 30 ms. Hold the last complete measurement for
250 ms of unavailable data, then fade dry. A jump over 8 m or replacement
clears history. Refresh at 10 Hz, with a 0.15 m motion deadband for reuse
within a sample period. Reject stale revisions. Cache only scalar results,
never cells. Door and geometry changes take effect at the next probe.

Each tick spends at most six listener rays and eight source segments (24 m,
rotating through admitted spatial voices) under the shared query allowance.
Per-source obstruction (0–1) reduces direct amplitude to 25% and cutoff to
700 Hz. The engine panner owns distance gain. UI bypasses both paths.
Three.js crossfades two shared stereo convolvers. Bevy sums into one preallocated
stereo feedback network. Limit impulses to 3 s at 48 kHz stereo, two convolution
kernels (2.304 MB at 48 kHz) plus one decoded response (1.152 MB). Serialize
loads. Stop tail processing within 3 s of last input.
Voice retirement leaves the room running independently.

Audio-core owns scoped bank fields and wet-only synthesis. The standard sound
bank owns profiles, impulse programs and surface values. Structure exports
material and opening facts. Use a struck placement’s containing clear volume
for its boundary identity, otherwise the measured surface. An explicit outdoor
volume is dry before zone composition. World compilation resolves the acoustic section
once for regional scene publication and asset-build packages its referenced
sounds. SDK spec owns the probe, state and vectors. Three core and Bevy audio
bind the committed spatial readers and existing mixers. Streaming, contacts,
voice synthesis and default library resolution remain with their current owners.
