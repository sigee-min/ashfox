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
    const c = navigator.connection;
    return (
      Boolean(c?.saveData) ||
      /(^|-)2g$/u.test(c?.effectiveType || '') ||
      window.matchMedia('(max-width: 720px)').matches
    );
  };

  // Start each load once scrolling stops and the browser is idle so parses never stall a scroll.
  let lastScroll = 0;
  window.addEventListener('scroll', () => (lastScroll = performance.now()), { passive: true });
  const settle = () =>
    new Promise((resolve) => {
      const check = () => {
        const quiet = performance.now() - lastScroll;
        if (quiet < 220) return void window.setTimeout(check, 220 - quiet);
        if ('requestIdleCallback' in window) window.requestIdleCallback(resolve, { timeout: 800 });
        else window.setTimeout(resolve, 16);
      };
      check();
    });

  let backdropHandle = null;
  const isRectVisible = (el) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    const r = el.getBoundingClientRect();
    return r.bottom > 0 && r.top < (window.innerHeight || document.documentElement.clientHeight);
  };
  const initBackdrop = async () => {
    const host = document.querySelector('[data-hero-world]');
    const src = host?.dataset.worldSrc;
    if (!host || !src || fastLayout || lightweightClient()) return;
    const result = await window.ashfoxWhenViewer();
    if (result.status === 'ready') {
      backdropHandle = await result.viewer.mountBackdrop?.(host, src, {
        structures: readStructures(host),
      });
    }
  };

  const scenes = [...document.querySelectorAll('[data-scene]')];
  const controllers = new Map();
  const visibleHosts = new Set();

  const syncSection = (scene) => {
    const controller = controllers.get(scene?.querySelector('[data-stage-model]'));
    if (!controller) return;
    const pressed = scene.querySelector('[data-stage-section][aria-pressed="true"]');
    controller.setSection?.(pressed?.dataset.stageSection === 'interior' ? 0.2 : null);
  };

  const setLoadStatus = (host, phase, ratio = 0) => {
    host.dataset.phase = phase;
    host.querySelector('[data-scene-progress]')?.style.setProperty('--progress', String(ratio));
    const label = host.querySelector('[data-scene-status]');
    if (label) {
      label.textContent =
        phase === 'loading'
          ? `${label.dataset.loading} ${Math.round(ratio * 100)}%`
          : label.dataset[phase] || label.textContent;
    }
  };

  const failScene = (host, err) => {
    setLoadStatus(host, 'failed');
    if (err) host.dataset.error = err?.message || String(err);
    const poster = host.querySelector('img');
    if (poster) poster.hidden = false;
    const label = host.querySelector('[data-scene-status]');
    if (label) {
      const msg = typeof siteCopy !== 'undefined' ? siteCopy?.viewerUnavailable : '';
      if (msg) label.textContent = msg;
      label.parentElement.removeAttribute('aria-hidden');
      label.setAttribute('role', 'status');
    }
  };

  const vfxTimers = new Map();
  const stopVfxTimer = (host) => {
    const id = vfxTimers.get(host);
    if (id !== undefined) {
      window.clearInterval(id);
      vfxTimers.delete(host);
    }
  };
  const syncVfxTimer = (host) => {
    const controller = controllers.get(host);
    if (!controller || host.dataset.stageDomain !== 'vfx') return;
    if (reducedMotion.matches || !visibleHosts.has(host)) return stopVfxTimer(host);
    if (vfxTimers.has(host)) return;
    vfxTimers.set(
      host,
      window.setInterval(() => {
        if (reducedMotion.matches || !visibleHosts.has(host) || controller.disposed) {
          stopVfxTimer(host);
          return;
        }
        if (!controller.getState().playing) controller.replay?.({ auto: true });
      }, 700),
    );
  };

  const mountScene = async (host, viewer, signal) => {
    let controller = null;
    let mounting = true;
    let mountError = null;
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
        signal,
        structures: readStructures(host),
        onProgress: (r) =>
          mounting &&
          !signal?.aborted &&
          setLoadStatus(host, r >= 1 ? 'building' : 'loading', Math.max(0.02, r)),
      });
      if (signal?.aborted) {
        controller?.dispose();
        return;
      }
      if (!controller) return;
      controllers.set(host, controller);
      syncSection(host.closest('[data-scene]'));
      syncVfxTimer(host);
      host.dataset.phase = 'ready';
      delete host.dataset.error;
    } catch (err) {
      mountError = err;
      controllers.delete(host);
      stopVfxTimer(host);
      try {
        controller?.dispose();
      } catch {
        // Keep independent scenes mounting after a single failure.
      }
    } finally {
      mounting = false;
      if (signal?.aborted) {
        if (host.dataset.phase !== 'ready') {
          setLoadStatus(host, 'queued', 0);
          const poster = host.querySelector('img');
          if (poster) poster.hidden = false;
        }
      } else if (host.dataset.phase !== 'ready') {
        failScene(host, mountError);
      }
    }
  };

  const initLiveViews = () => {
    document.querySelector('main.landing').classList.add('has-live');
    const hosts = [...document.querySelectorAll('[data-scene] [data-stage-model]')];
    const mountQueue = [];
    const inFlightAborts = new Map();
    const heroHost = document.querySelector('[data-hero-world]');
    let heroVisible = isRectVisible(heroHost);
    const sceneViewer = window
      .ashfoxWhenViewer()
      .then((r) =>
        r.status === 'ready' && typeof r.viewer.mountScene === 'function' ? r.viewer : null,
      );
    const releaseHost = (host) => {
      visibleHosts.delete(host);
      stopVfxTimer(host);
      const qIdx = mountQueue.indexOf(host);
      if (qIdx >= 0) mountQueue.splice(qIdx, 1);
      const ac = inFlightAborts.get(host);
      if (ac) {
        inFlightAborts.delete(host);
        ac.abort();
      }
      const ctrl = controllers.get(host);
      if (ctrl) {
        controllers.delete(host);
        ctrl.dispose();
        setLoadStatus(host, 'queued', 0);
        const poster = host.querySelector('img');
        if (poster) poster.hidden = false;
      }
    };
    let running = false;
    const pump = async () => {
      if (running) return;
      running = true;
      try {
        const viewer = await sceneViewer;
        if (!viewer) {
          for (const h of hosts) failScene(h);
          return;
        }
        while (mountQueue.length) {
          const host = mountQueue.shift();
          if (!visibleHosts.has(host) || controllers.has(host) || inFlightAborts.has(host)) {
            continue;
          }
          if (heroVisible) {
            await Promise.race([backdropReady, new Promise((r) => window.setTimeout(r, 4000))]);
          }
          await settle();
          if (!visibleHosts.has(host) || controllers.has(host) || inFlightAborts.has(host)) {
            continue;
          }
          const ac = new AbortController();
          inFlightAborts.set(host, ac);
          try {
            await mountScene(host, viewer, ac.signal);
          } finally {
            if (inFlightAborts.get(host) === ac) inFlightAborts.delete(host);
          }
        }
      } finally {
        running = false;
        if (mountQueue.length) void pump();
      }
    };
    const headerPx =
      Math.max(
        0,
        Math.round(
          parseFloat(
            getComputedStyle(document.documentElement).getPropertyValue('--header-height'),
          ) || 0,
        ),
      ) || 0;
    const visibility = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.target === heroHost) {
            heroVisible = entry.isIntersecting;
            continue;
          }
          const host = entry.target;
          if (!entry.isIntersecting) {
            releaseHost(host);
            continue;
          }
          visibleHosts.add(host);
          syncVfxTimer(host);
          if (
            !controllers.has(host) &&
            !inFlightAborts.has(host) &&
            host.dataset.phase !== 'failed' &&
            !mountQueue.includes(host)
          ) {
            mountQueue.push(host);
            void pump();
          }
        }
      },
      { threshold: 0.15, rootMargin: headerPx > 0 ? `-${headerPx}px 0px 0px 0px` : '0px' },
    );
    if (heroHost) visibility.observe(heroHost);
    for (const host of hosts) visibility.observe(host);
    void sceneViewer.then((viewer) => {
      if (!viewer) for (const h of hosts) failScene(h);
    });
    window.addEventListener(
      'pagehide',
      () => {
        visibility.disconnect();
        for (const host of hosts) releaseHost(host);
        backdropHandle?.dispose();
        backdropHandle = null;
        void sceneViewer.then((viewer) => viewer?.disposeWorldSessions?.());
      },
      { once: true },
    );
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
      if (audio?.button === button && audio.stop) return audio.stop();
      audio?.stop?.();
      if (audio?.button !== button) {
        audio = { button, element: new Audio(button.dataset.stageAudio), stop: null };
      }
      const { element } = audio;
      const stop = () => {
        if (audio.stop !== stop) return;
        audio.stop = null;
        element.removeEventListener('ended', onEnded);
        element.pause();
        button.setAttribute('aria-pressed', 'false');
        button.textContent = button.dataset.playLabel;
      };
      // Ignore an ended event queued before the element was restarted.
      const onEnded = () => element.ended && stop();
      audio.stop = stop;
      element.addEventListener('ended', onEnded);
      element.currentTime = 0;
      button.setAttribute('aria-pressed', 'true');
      button.textContent = button.dataset.pauseLabel;
      element.play().catch(stop);
    });
  }

  const playScene = (scene, target) => {
    const text = target.textContent;
    const mk = (cls, txt) =>
      Object.assign(document.createElement('span'), { className: cls, textContent: txt });
    const [label, typed, cursor, rest] = [
      mk('scene-sr', text),
      mk('', ''),
      mk('scene-cursor', ''),
      mk('scene-ghost', text),
    ];
    for (const part of [typed, cursor, rest]) part.setAttribute('aria-hidden', 'true');
    target.replaceChildren(label, typed, cursor, rest);
    const step = Math.min(28, Math.max(12, 1300 / text.length));
    const started = performance.now();
    const tick = (now) => {
      const count = Math.min(text.length, Math.floor((now - started) / step));
      typed.textContent = text.slice(0, count);
      rest.textContent = text.slice(count);
      if (count < text.length) return void window.requestAnimationFrame(tick);
      scene.classList.add('is-typed');
      window.setTimeout(() => scene.classList.add('is-built'), 280);
      window.setTimeout(() => cursor.remove(), 1600);
    };
    return () => window.requestAnimationFrame(tick);
  };

  const observeOnce = (elements, rootMargin, onEnter) => {
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          observer.unobserve(entry.target);
          entry.target.classList.add('is-in');
          onEnter?.(entry.target);
        }
      },
      { rootMargin },
    );
    for (const el of elements) observer.observe(el);
  };

  const backdropReady = initBackdrop().catch(() => {});
  if (canReveal) {
    const main = document.querySelector('main.landing');
    main.classList.add('has-reveal', 'has-scenes');
    observeOnce(document.querySelectorAll('main.landing .section'), '0px 0px -10% 0px');
    const starters = new Map(
      scenes.map((s) => [s, playScene(s, s.querySelector('[data-scene-typed]'))]),
    );
    observeOnce(scenes, '0px 0px -25% 0px', (s) => starters.get(s)());
  }
  if (!fastLayout && 'IntersectionObserver' in window) initLiveViews();
})();
