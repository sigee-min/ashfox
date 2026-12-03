export const yieldCaptureFrame = (): Promise<void> =>
  new Promise((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      window.cancelAnimationFrame(frameId);
      window.clearTimeout(timeoutId);
      resolve();
    };
    const frameId = window.requestAnimationFrame(finish);
    const timeoutId = window.setTimeout(finish, 50);
  });
