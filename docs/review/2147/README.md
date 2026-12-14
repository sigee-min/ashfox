# Interior cutaways

Each PNG compares 72a8103da (left) with the furniture migration (right).
The two archive floors have separate views. Both sides use Three.js GLTFLoader,
the same lights and a cut plane 2.35 blocks above the floor with lower LODs hidden.

The table uses buildStructureGlbBytes with all LODs, once before Meshopt
initialization and once after waitForMeshoptEncoder. Each pair is parent → candidate.
inspectGlbPerformance reports two samplers on both sides for every structure.

| Structure           | Bytes before initialization | Bytes with Meshopt | Live calls |
| ------------------- | --------------------------: | -----------------: | ---------: |
| carousel_pavilion   |           6149360 → 5892392 |  4599692 → 4440512 |      8 → 8 |
| cliff_archive       |           8551792 → 8030672 |  6121324 → 5799616 |      6 → 6 |
| hillside_greenhouse |           6421576 → 5833000 |  4902944 → 4458868 |      6 → 5 |
| kiln_hall           |           6841024 → 5456656 |  5624372 → 4368368 |      6 → 5 |
| tidal_observatory   |           6112128 → 5465544 |  5177824 → 4617660 |      6 → 5 |
