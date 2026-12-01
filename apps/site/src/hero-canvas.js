(() => {
  const MAX_DPR = 1.5;
  const COLS = 24;
  const ROWS = 14;
  const STEP_LEVELS = 6;
  const CREST_LEVEL = 0.62;
  const SILVER_STROKE = 'rgba(208, 211, 218, 0.72)';
  const COPPER_STROKE = 'rgba(230, 154, 67, 0.96)';

  /** Quantizes terrain height into subtle stepped voxel contour levels. */
  const voxelElevation = (col, row, phase) => {
    const nx = col * 0.28 + phase * 0.55;
    const nz = row * 0.34 - phase * 0.38;
    const raw =
      Math.sin(nx) * 0.42 + Math.cos(nz * 1.15) * 0.34 + Math.sin((nx + nz) * 0.65) * 0.24;
    const normalized = Math.max(0, Math.min(1, (raw + 1) * 0.5));
    return Math.round(normalized * STEP_LEVELS) / STEP_LEVELS;
  };

  /** Projects a grid vertex (col, row, elevation) into 2D canvas coordinates. */
  const projectPoint = (col, row, elev, width, height, parallax) => {
    const u = col / (COLS - 1) - 0.5;
    const v = row / (ROWS - 1);
    const depth = 0.45 + v * 0.95;
    const spreadX = Math.max(width, 640) * (0.78 + v * 0.72);
    const x = width * 0.5 + (u + parallax.x * 0.025 * (1 - v * 0.4)) * spreadX;
    const baseY = height * (0.16 + v * 0.82) + parallax.y * 14 * depth;
    const y = baseY - elev * height * 0.085 * depth;
    return { x, y, elev };
  };

  /** Builds the projected contour vertex grid for one frame. */
  const buildMesh = (width, height, phase, parallax) => {
    const rows = [];
    for (let r = 0; r < ROWS; r += 1) {
      const row = [];
      for (let c = 0; c < COLS; c += 1) {
        const elev = voxelElevation(c, r, phase);
        row.push(projectPoint(c, r, elev, width, height, parallax));
      }
      rows.push(row);
    }
    return rows;
  };

  /** Strokes wireframe segments, highlighting elevated crests in copper. */
  const drawSegments = (ctx, mesh, isCopper) => {
    ctx.beginPath();
    ctx.strokeStyle = isCopper ? COPPER_STROKE : SILVER_STROKE;
    ctx.lineWidth = isCopper ? 1.2 : 1;
    for (let r = 0; r < ROWS; r += 1) {
      for (let c = 0; c < COLS; c += 1) {
        const pt = mesh[r][c];
        const ptCrest = pt.elev >= CREST_LEVEL;
        if (c + 1 < COLS) {
          const right = mesh[r][c + 1];
          if ((ptCrest || right.elev >= CREST_LEVEL) === isCopper) {
            ctx.moveTo(pt.x, pt.y);
            ctx.lineTo(right.x, right.y);
          }
        }
        if (r + 1 < ROWS) {
          const down = mesh[r + 1][c];
          if ((ptCrest || down.elev >= CREST_LEVEL) === isCopper) {
            ctx.moveTo(pt.x, pt.y);
            ctx.lineTo(down.x, down.y);
          }
        }
      }
    }
    ctx.stroke();
  };

  /** Creates a viewport-aware RAF controller for the hero voxel canvas. */
  const createCanvasLoop = (hero, canvas, ctx, reducedMotion) => {
    const state = {
      width: 0,
      height: 0,
      phase: 0.4,
      rafId: 0,
      lastTime: 0,
      inView: true,
      targetX: 0,
      targetY: 0,
      curX: 0,
      curY: 0,
    };

    const resize = () => {
      const rect = hero.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
      state.width = Math.max(1, Math.round(rect.width));
      state.height = Math.max(1, Math.round(rect.height));
      canvas.width = Math.round(state.width * dpr);
      canvas.height = Math.round(state.height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    const drawFrame = () => {
      if (!state.width || !state.height) return;
      ctx.clearRect(0, 0, state.width, state.height);
      const mesh = buildMesh(state.width, state.height, state.phase, {
        x: state.curX,
        y: state.curY,
      });
      drawSegments(ctx, mesh, false);
      drawSegments(ctx, mesh, true);
    };

    const stopLoop = () => {
      if (state.rafId) {
        window.cancelAnimationFrame(state.rafId);
        state.rafId = 0;
      }
      state.lastTime = 0;
    };

    const tick = (now) => {
      state.rafId = 0;
      if (reducedMotion.matches || document.hidden || !state.inView) return;
      const dt = state.lastTime ? Math.min(0.05, (now - state.lastTime) / 1000) : 0.016;
      state.lastTime = now;
      state.phase += dt * 0.24;
      state.curX += (state.targetX - state.curX) * 0.06;
      state.curY += (state.targetY - state.curY) * 0.06;
      drawFrame();
      state.rafId = window.requestAnimationFrame(tick);
    };

    const syncPlayback = () => {
      if (reducedMotion.matches || document.hidden || !state.inView) {
        stopLoop();
        drawFrame();
        return;
      }
      if (!state.rafId) state.rafId = window.requestAnimationFrame(tick);
    };

    return { state, resize, drawFrame, stopLoop, syncPlayback };
  };

  /** Binds resize, intersection, visibility, pointer parallax, and teardown hooks. */
  const bindCanvasLifecycle = (hero, loop, reducedMotion, finePointer) => {
    const onPointerMove = (event) => {
      if (reducedMotion.matches || !finePointer.matches) return;
      const rect = hero.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      loop.state.targetX = (event.clientX - rect.left) / rect.width - 0.5;
      loop.state.targetY = (event.clientY - rect.top) / rect.height - 0.5;
    };
    const onPointerLeave = () => {
      loop.state.targetX = 0;
      loop.state.targetY = 0;
    };
    const onResize = () => {
      loop.resize();
      loop.drawFrame();
    };
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(onResize) : null;
    ro?.observe(hero);
    if (!ro) window.addEventListener('resize', onResize, { passive: true });

    const io =
      typeof IntersectionObserver !== 'undefined'
        ? new IntersectionObserver(
            (entries) => {
              const entry = entries[0];
              if (!entry) return;
              loop.state.inView = entry.isIntersecting;
              loop.syncPlayback();
            },
            { threshold: 0.01 },
          )
        : null;
    io?.observe(hero);

    document.addEventListener('visibilitychange', loop.syncPlayback);
    hero.addEventListener('pointermove', onPointerMove, { passive: true });
    hero.addEventListener('pointerleave', onPointerLeave, { passive: true });
    reducedMotion.addEventListener?.('change', loop.syncPlayback);

    window.addEventListener(
      'pagehide',
      () => {
        loop.stopLoop();
        ro?.disconnect();
        io?.disconnect();
        if (!ro) window.removeEventListener('resize', onResize);
        document.removeEventListener('visibilitychange', loop.syncPlayback);
        hero.removeEventListener('pointermove', onPointerMove);
        hero.removeEventListener('pointerleave', onPointerLeave);
        reducedMotion.removeEventListener?.('change', loop.syncPlayback);
      },
      { once: true },
    );
  };

  const initHeroVoxelCanvas = () => {
    const hero = document.querySelector('.world-hero');
    const canvas = hero?.querySelector('.hero-voxel-canvas');
    if (!(canvas instanceof HTMLCanvasElement) || !hero) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const finePointer = window.matchMedia('(pointer: fine)');
    const loop = createCanvasLoop(hero, canvas, ctx, reducedMotion);
    bindCanvasLifecycle(hero, loop, reducedMotion, finePointer);
    loop.resize();
    loop.syncPlayback();
  };

  initHeroVoxelCanvas();
})();
