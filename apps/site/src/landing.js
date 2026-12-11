// Landing: live world backdrop, scroll-revealed request/source/output scenes, and scene audio.
(() => {
  if (!document.querySelector('main.landing')) return;
  const fastLayout = new URLSearchParams(window.location.search).get('fastLayout') === '1';
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const canReveal = !reducedMotion.matches && 'IntersectionObserver' in window;

  const readStructures = (el) => {
    try {
      return el.dataset.worldStructures ? JSON.parse(el.dataset.worldStructures) : undefined;
    } catch {
      return undefined;
    }
  };

  const lightweightClient = () => {
    const connection = navigator.connection;
    if (connection?.saveData) return true;
    if (/(^|-)2g$/u.test(connection?.effectiveType || '')) return true;
    return window.matchMedia('(max-width: 720px)').matches;
  };

  // Loading a model parses it on the main thread. Start each load only once the reader has stopped
  // scrolling for a moment and the browser is idle, so loads never land in the middle of a scroll.
  let lastScroll = 0;
  window.addEventListener(
    'scroll',
    () => {
      lastScroll = performance.now();
    },
    { passive: true },
  );
  const SCROLL_QUIET_MS = 220;
  const settle = () =>
    new Promise((resolve) => {
      const check = () => {
        const quiet = performance.now() - lastScroll;
        if (quiet < SCROLL_QUIET_MS) {
          window.setTimeout(check, SCROLL_QUIET_MS - quiet);
          return;
        }
        if ('requestIdleCallback' in window) window.requestIdleCallback(resolve, { timeout: 800 });
        else window.setTimeout(resolve, 16);
      };
      check();
    });

  const initBackdrop = async () => {
    const host = document.querySelector('[data-hero-world]');
    const src = host?.dataset.worldSrc;
    if (!host || !src || fastLayout || lightweightClient()) return;
    const result = await window.ashfoxWhenViewer();
    if (result.status === 'ready') {
      await result.viewer.mountBackdrop?.(host, src, { structures: readStructures(host) });
    }
  };

  const scenes = [...document.querySelectorAll('[data-scene]')];

  // Live 3D scenes load one at a time, in page order, starting well before the stage is reached;
  // the scene the reader is looking at jumps the queue. Once mounted a scene stays: the viewer
  // stops drawing while its host is off screen, so scrolling back resumes it without a reload.
  const INTERIOR_CUT = 0.2;
  const VFX_REST_MS = 700;
  const controllers = new Map();
  const visibleHosts = new Set();

  const syncSection = (scene) => {
    const host = scene?.querySelector('[data-stage-model]');
    const controller = controllers.get(host);
    if (!controller) return;
    const pressed = scene.querySelector('[data-stage-section][aria-pressed="true"]');
    controller.setSection?.(pressed?.dataset.stageSection === 'interior' ? INTERIOR_CUT : null);
  };

  const setLoadStatus = (host, phase, ratio = 0) => {
    host.dataset.phase = phase;
    const label = host.querySelector('[data-scene-status]');
    const bar = host.querySelector('[data-scene-progress]');
    bar?.style.setProperty('--progress', String(ratio));
    if (!label) return;
    const percent = Math.round(ratio * 100);
    label.textContent =
      phase === 'loading'
        ? `${label.dataset.loading} ${percent}%`
        : label.dataset[phase] || label.textContent;
  };

  // One-shot effects hold their last frame; replay them after a short rest while they are on screen.
  const loopOneShot = (host, controller) => {
    window.setInterval(() => {
      if (reducedMotion.matches || !visibleHosts.has(host) || controller.getState().playing) return;
      controller.replay?.({ auto: true });
    }, VFX_REST_MS);
  };

  const failScene = (host) => {
    setLoadStatus(host, 'failed');
    const poster = host.querySelector('img');
    if (poster) poster.hidden = false;
    const label = host.querySelector('[data-scene-status]');
    if (label) {
      label.textContent = siteCopy.viewerUnavailable;
      label.parentElement.removeAttribute('aria-hidden');
      label.setAttribute('role', 'status');
    }
  };

  const mountScene = async (host, viewer) => {
    let controller = null;
    let mounting = true;
    try {
      setLoadStatus(host, 'loading', 0.02);
      controller = await viewer.mountScene(host, host.dataset.stageModel, {
        domain: host.dataset.stageDomain,
        autoRotate: true,
        previewClip: host.dataset.stageMotion || undefined,
        maxFps: 30,
        maxPixelRatio: 1.5,
        cameraMode: 'orbit',
        grid: false,
        controlsRoot: null,
        statusEl: null,
        structures: readStructures(host),
        onProgress: (ratio) => {
          if (mounting) {
            setLoadStatus(host, ratio >= 1 ? 'building' : 'loading', Math.max(0.02, ratio));
          }
        },
      });
      if (!controller) return;
      controllers.set(host, controller);
      syncSection(host.closest('[data-scene]'));
      if (host.dataset.stageDomain === 'vfx') loopOneShot(host, controller);
      host.dataset.phase = 'ready';
    } catch {
      controllers.delete(host);
      try {
        controller?.dispose();
      } catch {
        // A failed controller's cleanup must not block the next independent scene.
      }
    } finally {
      mounting = false;
      if (host.dataset.phase !== 'ready') failScene(host);
    }
  };

  const initLiveViews = () => {
    document.querySelector('main.landing').classList.add('has-live');
    const hosts = [...document.querySelectorAll('[data-scene] [data-stage-model]')];
    const queue = [...hosts];
    const sceneViewer = window
      .ashfoxWhenViewer()
      .then((result) =>
        result.status === 'ready' && typeof result.viewer.mountScene === 'function'
          ? result.viewer
          : null,
      );
    let running = false;
    const pump = async () => {
      if (running) return;
      running = true;
      try {
        const viewer = await sceneViewer;
        if (!viewer) {
          while (queue.length) failScene(queue.shift());
          return;
        }
        await Promise.race([backdropReady, new Promise((r) => window.setTimeout(r, 4000))]);
        while (queue.length) {
          await settle();
          await mountScene(queue.shift(), viewer);
        }
      } finally {
        running = false;
      }
    };
    const prioritize = (host) => {
      const index = queue.indexOf(host);
      if (index > 0) queue.unshift(...queue.splice(index, 1));
    };
    const visibility = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          visibleHosts.add(entry.target);
          prioritize(entry.target);
        } else visibleHosts.delete(entry.target);
      }
    });
    for (const host of hosts) visibility.observe(host);
    const stage = document.querySelector('[data-stage]');
    const approach = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        approach.disconnect();
        void pump();
      },
      { rootMargin: '1600px 0px' },
    );
    if (stage) approach.observe(stage);
    void sceneViewer.then((viewer) => {
      if (viewer) return;
      approach.disconnect();
      void pump();
    });
  };

  for (const button of document.querySelectorAll('[data-stage-section]')) {
    button.addEventListener('click', () => {
      for (const peer of button.parentElement.querySelectorAll('[data-stage-section]')) {
        peer.setAttribute('aria-pressed', String(peer === button));
      }
      syncSection(button.closest('[data-scene]'));
    });
  }

  let audio = null;
  for (const button of document.querySelectorAll('[data-stage-audio]')) {
    button.addEventListener('click', () => {
      if (audio?.button === button && audio.stop) {
        audio.stop();
        return;
      }
      audio?.stop?.();
      if (audio?.button !== button) {
        audio = { button, element: new Audio(button.dataset.stageAudio), stop: null };
      }
      const { element } = audio;
      // Each play owns its cleanup, even when the same element is restarted.
      const stop = () => {
        if (audio.stop !== stop) return;
        audio.stop = null;
        element.removeEventListener('ended', onEnded);
        element.pause();
        button.setAttribute('aria-pressed', 'false');
        button.textContent = button.dataset.playLabel;
      };
      const onEnded = () => {
        // Ignore an ended event queued before the element was restarted.
        if (element.ended) stop();
      };
      audio.stop = stop;
      element.addEventListener('ended', onEnded);
      element.currentTime = 0;
      button.setAttribute('aria-pressed', 'true');
      button.textContent = button.dataset.pauseLabel;
      element.play().catch(stop);
    });
  }

  // Scene reveal: the request types itself out, then its source settles in, then the output lands.
  const prepareTyping = (scene) => {
    const target = scene.querySelector('[data-scene-typed]');
    const text = target.textContent;
    const label = document.createElement('span');
    const typed = document.createElement('span');
    const cursor = document.createElement('span');
    const rest = document.createElement('span');
    label.className = 'scene-sr';
    label.textContent = text;
    cursor.className = 'scene-cursor';
    rest.className = 'scene-ghost';
    rest.textContent = text;
    for (const part of [typed, cursor, rest]) part.setAttribute('aria-hidden', 'true');
    target.replaceChildren(label, typed, cursor, rest);
    return { text, typed, rest, cursor };
  };

  const playScene = (scene, typing) => {
    const { text, typed, rest, cursor } = typing;
    const step = Math.min(28, Math.max(12, 1300 / text.length));
    const started = performance.now();
    const tick = (now) => {
      const count = Math.min(text.length, Math.floor((now - started) / step));
      typed.textContent = text.slice(0, count);
      rest.textContent = text.slice(count);
      if (count < text.length) {
        window.requestAnimationFrame(tick);
        return;
      }
      scene.classList.add('is-typed');
      window.setTimeout(() => scene.classList.add('is-built'), 280);
      window.setTimeout(() => cursor.remove(), 1600);
    };
    window.requestAnimationFrame(tick);
  };

  const initSceneReveal = () => {
    if (!canReveal) return;
    document.querySelector('main.landing').classList.add('has-scenes');
    const typings = new Map(scenes.map((scene) => [scene, prepareTyping(scene)]));
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          observer.unobserve(entry.target);
          entry.target.classList.add('is-in');
          playScene(entry.target, typings.get(entry.target));
        }
      },
      { rootMargin: '0px 0px -25% 0px' },
    );
    for (const scene of scenes) observer.observe(scene);
  };

  const initReveal = () => {
    if (!canReveal) return;
    document.querySelector('main.landing').classList.add('has-reveal');
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          entry.target.classList.add('is-in');
          observer.unobserve(entry.target);
        }
      },
      { rootMargin: '0px 0px -10% 0px' },
    );
    for (const section of document.querySelectorAll('main.landing .section')) {
      observer.observe(section);
    }
  };

  // The hero backdrop goes first; scene loads queue behind it instead of competing for the thread.
  const backdropReady = initBackdrop().catch(() => {});
  initReveal();
  initSceneReveal();
  if (!fastLayout && 'IntersectionObserver' in window) initLiveViews();
})();
