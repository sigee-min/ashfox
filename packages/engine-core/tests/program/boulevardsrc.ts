/** Minimal one-region landlocked world wrapping a single `boulevard main_ave` body for tests. */
export const makeWorldSource = (boulevardBody: string, size = 256): string => `ashfox 1
world boulevard_test {
  outputs = [glb];
  terrain {
    size = ${size}u;
    chunk_size = 64u;
    sea_level = 0;
    ocean_floor = -16;
    edge = landlocked;
    seed = 501;
    erosion { hydraulic = 0.2; thermal = 0.2; }
    hydrology { rivers = 0; lakes = false; }
  }
  region flat_cbd {
    landform = continent;
    at = (0, 0);
    radius = ${Math.round(size * 0.45)};
    elevation = 20;
    climate = temperate;
    blend = 16;
    coastal_plain = 0.98;
    ruggedness = 0.02;
  }
  boulevard main_ave {
${boulevardBody}
  }
}
`;
