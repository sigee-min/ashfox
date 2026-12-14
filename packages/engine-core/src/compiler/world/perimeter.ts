export const visitPerimeter = (width: number, visit: (index: number) => void): void => {
  for (let z = 0; z < width; z++) {
    const row = z * width;
    if (z === 0 || z === width - 1) {
      for (let x = 0; x < width; x++) visit(row + x);
    } else {
      visit(row);
      visit(row + width - 1);
    }
  }
};
