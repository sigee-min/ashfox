/**
 * Studio game launcher: lists a world's playable games as prominent Play buttons and
 * mirrors the viewer's `getState().game` into loading / error status. Once a game runs,
 * the viewer owns the stage (its own HUD, menus, pointer lock and keys); this bar hides
 * and the studio suspends its shortcuts.
 */

// Viewer error codes -> message keys.
const ERROR_KEYS = {
  'world-not-loaded': 'gameErrorWorld',
  'unknown-game': 'gameErrorUnknown',
  'start-failed': 'gameErrorStart',
};

const titleOf = (game, lang) => game.title?.[lang] || game.title?.en || game.id;

export const initGameBar = (root, { lang, copy, stage3d, getController, onActiveChange }) => {
  const bar = root.querySelector('[data-game-bar]');
  const picksEl = root.querySelector('[data-game-picks]');
  const summaryEl = root.querySelector('[data-game-summary]');
  const statusEl = root.querySelector('[data-game-status]');
  const fullscreenBtn = root.querySelector('[data-game-fullscreen]');

  let games = [];
  let state = null;
  let wasActive = false;

  const t = (key, fallback) => copy[key] || fallback;
  const playLabel = (game) => t('gamePlay', 'Play {title}').replace('{title}', titleOf(game, lang));
  const isActive = () => Boolean(state && !state.loading && !state.error && state.state);
  const isLoading = () => Boolean(state?.loading);
  const summaryOf = (game) => (game ? game.summary?.[lang] || game.summary?.en || '' : '');
  // A world can carry several games: the summary line follows the hovered or focused one.
  const showSummary = (game) => {
    if (summaryEl) summaryEl.textContent = summaryOf(game);
  };

  const renderPicks = () => {
    if (!picksEl) return;
    picksEl.replaceChildren(
      ...games.map((game) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'game-play';
        btn.dataset.gamePlay = game.id;
        const icon = document.createElement('span');
        icon.className = 'game-play-icon';
        icon.setAttribute('aria-hidden', 'true');
        icon.textContent = '▶';
        const label = document.createElement('span');
        label.textContent = playLabel(game);
        btn.append(icon, label);
        if (summaryOf(game)) btn.title = summaryOf(game);
        btn.addEventListener('pointerenter', () => showSummary(game));
        btn.addEventListener('focus', () => showSummary(game));
        btn.addEventListener('click', () => {
          if (isLoading() || isActive()) return;
          btn.blur();
          void getController()?.startGame?.(game);
        });
        return btn;
      }),
    );
    showSummary(games[0]);
  };

  const statusText = () => {
    if (isLoading()) return t('gameLoading', 'Loading the game...');
    if (state?.error) {
      const detail = t(ERROR_KEYS[state.error], '');
      const head = t('gameFailed', 'The game could not start');
      return detail ? `${head}: ${detail}` : head;
    }
    return '';
  };

  const syncFullscreen = () => {
    if (!fullscreenBtn) return;
    const on = Boolean(document.fullscreenElement);
    fullscreenBtn.setAttribute('aria-pressed', String(on));
  };

  const sync = (next) => {
    state = next || null;
    const active = isActive();
    if (bar) bar.hidden = games.length === 0;
    stage3d?.toggleAttribute('data-game-active', active);
    bar?.toggleAttribute('data-game-busy', isLoading());
    for (const btn of picksEl?.children || []) {
      btn.disabled = isLoading() || active;
      btn.setAttribute('aria-busy', String(isLoading() && state?.id === btn.dataset.gamePlay));
    }
    if (statusEl) {
      const text = statusText();
      if (statusEl.textContent !== text) statusEl.textContent = text;
      statusEl.dataset.tone = state?.error ? 'error' : isLoading() ? 'busy' : '';
    }
    syncFullscreen();
    if (active !== wasActive) {
      wasActive = active;
      onActiveChange?.(active);
    }
  };

  const setGames = (list) => {
    games = Array.isArray(list) ? list : [];
    renderPicks();
    sync(null);
  };

  fullscreenBtn?.addEventListener('click', () => {
    const controller = getController();
    if (typeof controller?.toggleFullscreen === 'function') void controller.toggleFullscreen();
    else if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    else void stage3d?.requestFullscreen?.().catch(() => {});
  });
  document.addEventListener('fullscreenchange', syncFullscreen);

  return { setGames, sync, isActive };
};
