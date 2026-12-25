// Landing: the time of day of the harbor, the workbench, and one 3D view at a time on request.
(() => {
  const main = document.querySelector('main.landing');
  if (!main) return;
  const all = (selector, root = main) => [...root.querySelectorAll(selector)];

  // --- 3D views. Only one is open; leaving it by any way frees the viewer, its world and its data.
  const REPLAY_PAUSE_MS = 600;
  let open = null;

  const setPhase = (stage, phase) => {
    stage.dataset.phase = phase;
    const find = (selector) => stage.querySelector(selector);
    const toggle = find('[data-stage-toggle]');
    toggle.textContent = toggle.dataset[phase];
    find('[data-stage-note]').textContent = find('[data-stage-note]').dataset[phase] ?? '';
    const progress = find('[data-stage-progress]');
    progress.hidden = phase !== 'loading';
    progress.value = 0;
    for (const play of all('[data-stage-play]', stage)) play.hidden = phase !== 'ready';
  };

  const closeStage = (phase = 'idle') => {
    if (!open) return;
    const { stage, abort, controller, viewer, replay } = open;
    open = null;
    window.clearTimeout(replay);
    openStoreys(stage)?.remove();
    abort.abort();
    controller?.dispose();
    viewer?.disposeWorldSessions();
    setPhase(stage, phase);
  };

  const openStoreys = (stage) => stage.querySelector('[data-storeys]');
  const applySection = (stage) => {
    if (open?.stage !== stage || !open.controller) return;
    const interior = stage.querySelector('[data-stage-section="interior"][aria-pressed="true"]');
    const menu = openStoreys(stage);
    if (menu) menu.hidden = !interior;
    const id = menu ? Number(menu.value) : open.controller.getState().storeys[0]?.id;
    open.controller.setStorey(interior ? (id ?? null) : null);
  };

  const syncPlayback = (view, { playing, progress }) => {
    const button = view.stage.querySelector('[data-stage-play]');
    if (!button) return;
    // A finished one-shot effect leaves an empty stage, so it starts again until it is paused.
    if (view.playing && !playing && progress >= 1) {
      window.clearTimeout(view.replay);
      view.replay = window.setTimeout(() => view.controller.replay(), REPLAY_PAUSE_MS);
      return;
    }
    view.playing = playing;
    button.textContent = playing ? button.dataset.pauseLabel : button.dataset.playLabel;
  };

  const openStage = async (stage) => {
    closeStage();
    const view = {
      stage,
      abort: new AbortController(),
      controller: null,
      viewer: null,
    };
    open = view;
    setPhase(stage, 'loading');
    const { signal } = view.abort;
    const host = stage.querySelector('[data-stage-model]');
    const { stageModel, stageDomain, stageMotion } = host.dataset;
    const { viewer } = await window.ashfoxWhenViewer(signal);
    if (open !== view) return;
    if (!viewer) return void closeStage('failed');
    view.viewer = viewer;
    const controller = await viewer
      .mountScene(host, stageModel, {
        domain: stageDomain,
        cameraMode: 'orbit',
        previewClip: stageMotion,
        grid: false,
        statusEl: null,
        signal,
        onProgress: (ratio) => {
          if (open === view) stage.querySelector('[data-stage-progress]').value = ratio;
        },
        onState: (state) => {
          if (open === view && view.controller) syncPlayback(view, state);
        },
      })
      .catch(() => null);
    if (open !== view) return void controller?.dispose();
    if (!controller) return void closeStage('failed');
    view.controller = controller;
    // A world opens where its picture was taken.
    const { stagePose, stagePhonePose = stagePose } = host.dataset;
    const pose = window.matchMedia('(max-width: 720px)').matches ? stagePhonePose : stagePose;
    if (pose) controller.setPose(...JSON.parse(pose));
    setPhase(stage, 'ready');
    const interior = stage.querySelector('[data-stage-section="interior"]');
    const { storeys } = controller.getState();
    if (interior && storeys.length > 1) {
      const menu = document.createElement('select');
      menu.dataset.storeys = '';
      menu.setAttribute('aria-label', interior.textContent);
      for (const { id, label } of storeys) menu.add(new Option(label, id));
      menu.addEventListener('change', () => applySection(stage));
      interior.after(menu);
    }
    applySection(stage);
    syncPlayback(view, controller.getState());
  };

  for (const stage of all('[data-stage]')) {
    stage.querySelector('[data-stage-toggle]').addEventListener('click', () => {
      if (open?.stage === stage) closeStage();
      else void openStage(stage);
    });
    for (const play of all('[data-stage-play]', stage)) {
      play.addEventListener('click', () => {
        window.clearTimeout(open.replay);
        const playing = !open.playing;
        open.playing = false;
        open.controller.setPlaying(playing);
      });
    }
    for (const button of all('[data-stage-section]', stage)) {
      button.addEventListener('click', () => {
        for (const peer of all('[data-stage-section]', stage))
          peer.setAttribute('aria-pressed', String(peer === button));
        stage.querySelector('[data-stage-model] img').src = button.dataset.still;
        for (const mark of all('[data-view]', stage))
          mark.hidden = mark.dataset.view !== button.dataset.stageSection;
        applySection(stage);
      });
    }
  }
  window.addEventListener('pagehide', () => closeStage());

  // --- Time of day: another photo from the same place, loaded when it is chosen.
  for (const time of all('[data-times] input')) {
    time.addEventListener('change', () => {
      closeStage();
      const picture = main.querySelector('[data-harbor]').parentElement;
      picture.querySelector('source').srcset = time.dataset.phone;
      picture.querySelector('img').srcset = time.dataset.wide;
    });
  }
  // A reload may restore the choice of the visitor without an event.
  main
    .querySelector('[data-times] input:checked:not([value="day"])')
    ?.dispatchEvent(new Event('change'));

  // --- Sound of the workbench.
  const stopSound = [];
  for (const button of all('[data-stage-audio]')) {
    let audio = null;
    const playhead = button.closest('[data-scene]').querySelector('[data-playhead]');
    let frame = 0;
    // A failed load rejects play() but leaves the element unpaused.
    const isPlaying = () => Boolean(audio && !audio.paused && !audio.error);
    // Sole owner of the playhead: each call replaces the pending frame from the present state.
    const show = () => {
      window.cancelAnimationFrame(frame);
      const playing = isPlaying();
      button.setAttribute('aria-pressed', String(playing));
      button.textContent = playing ? button.dataset.pauseLabel : button.dataset.playLabel;
      playhead.hidden = !playing;
      if (!playing) return;
      playhead.style.left = `${(audio.currentTime / (audio.duration || 1)) * 100}%`;
      frame = window.requestAnimationFrame(show);
    };
    stopSound.push(() => {
      audio?.pause();
      show();
    });
    button.addEventListener('click', () => {
      const wasPlaying = isPlaying();
      for (const stop of stopSound) stop();
      if (wasPlaying) return;
      if (!audio) {
        audio = Object.assign(new Audio(button.dataset.stageAudio), {
          loop: true,
        });
        for (const type of ['play', 'pause']) audio.addEventListener(type, show);
      }
      void audio.play().catch(show);
      show();
    });
  }

  window.addEventListener('pagehide', () => stopSound.forEach((stop) => stop()));

  // --- Workbench: tabs with an address, and marks that tie a source line to its place in the picture.
  const tabs = all('[data-workbench] [role="tab"]');
  const panelOf = (tab) => document.getElementById(tab.getAttribute('aria-controls'));
  const select = (tab) => {
    if (tab.getAttribute('aria-selected') === 'true') return;
    if (open?.stage.closest('[data-workbench]')) closeStage();
    for (const stop of stopSound) stop();
    for (const peer of tabs) {
      const selected = peer === tab;
      peer.setAttribute('aria-selected', String(selected));
      peer.tabIndex = selected ? 0 : -1;
      panelOf(peer).hidden = !selected;
    }
  };
  const visit = (tab) => {
    select(tab);
    window.history.replaceState(null, '', tab.hash);
  };
  const keyTarget = (key, index) =>
    ({
      ' ': tabs[index],
      ArrowRight: tabs[(index + 1) % tabs.length],
      ArrowLeft: tabs.at(index - 1),
      Home: tabs[0],
      End: tabs.at(-1),
    })[key];
  tabs.forEach((tab, index) => {
    tab.addEventListener('click', (event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey) return;
      event.preventDefault();
      visit(tab);
    });
    tab.addEventListener('keydown', (event) => {
      const next = keyTarget(event.key, index);
      if (!next) return;
      event.preventDefault();
      next.focus();
      visit(next);
    });
  });
  const followHash = () => {
    const tab = tabs.find(({ hash }) => hash === window.location.hash);
    if (!tab) return;
    select(tab);
    document.getElementById('stage').scrollIntoView();
  };
  window.addEventListener('hashchange', followHash);
  followHash();

  for (const scene of all('[data-scene]')) {
    const point = (number) => {
      for (const el of all('[data-mark], [data-line-mark]', scene))
        el.classList.toggle('is-active', (el.dataset.mark ?? el.dataset.lineMark) === number);
    };
    for (const line of all('[data-line-mark]', scene))
      line.addEventListener('pointerenter', () => point(line.dataset.lineMark));
    for (const mark of all('[data-mark]', scene)) {
      const show = () => point(mark.dataset.mark);
      mark.addEventListener('pointerenter', show);
      mark.addEventListener('focus', show);
      mark.addEventListener('click', () => {
        show();
        scene
          .querySelector(`[data-line-mark="${mark.dataset.mark}"]`)
          .scrollIntoView({ block: 'nearest' });
      });
    }
  }
})();
