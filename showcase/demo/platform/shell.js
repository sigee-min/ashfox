/**
 * Player shell: pointer lock, pause on focus loss, and the window-level Esc/P keys of a
 * game session (moved verbatim from session.js). `session.modal()` (optional) is true
 * while a modal widget owns input: its pointer unlock must not pause the game.
 * `projectTo` maps world positions to HUD pixels for widgets (`ctx.project`).
 */

import * as THREE from 'three';

const hasDom = () => typeof window !== 'undefined' && typeof document !== 'undefined';

/** Pointer lock, pause on focus loss, and the HUD menu actions. */
export const bindPlayerShell = (session, { host, input }) => {
  const offs = [];
  const on = (target, type, fn) => {
    target?.addEventListener?.(type, fn);
    offs.push(() => target?.removeEventListener?.(type, fn));
  };
  if (hasDom()) {
    let wasLocked = false;
    on(document, 'pointerlockchange', () => {
      const locked = Boolean(input.isLocked?.());
      const modal = Boolean(session.modal?.());
      if (wasLocked && !locked && !modal && session.state() === 'running') session.pause();
      wasLocked = locked;
    });
    on(window, 'blur', () => session.state() === 'running' && session.pause());
    on(host, 'pointerdown', () => {
      if (session.state() === 'running' && !session.spectating() && !input.isLocked?.()) {
        input.lock?.();
      }
    });
    // Capture phase on window: the game owns Escape, so the page never sees it (the studio
    // would otherwise leave the workbench). P resumes too; pausing on P is the input's job.
    // Only a key that acts is swallowed, so page fields and other menus keep their Esc.
    const onKey = (e) => {
      const esc = e.code === 'Escape';
      if (!esc && e.code !== 'KeyP') return;
      if (e.target?.closest?.('input, textarea, select, [contenteditable]')) return;
      const menu = session.menu();
      if (menu === null && session.modal?.()) return; // the widget host owns keys under a modal
      const act =
        menu === 'pause'
          ? () => session.canResumeKey() && session.resume()
          : esc && menu === null && session.state() === 'running' && !session.spectating()
            ? session.pause
            : esc && menu === 'start'
              ? session.quit
              : null;
      if (!act) return;
      if (esc) {
        e.preventDefault();
        e.stopPropagation();
      }
      if (!e.repeat) act();
    };
    window.addEventListener('keydown', onKey, true);
    offs.push(() => window.removeEventListener('keydown', onKey, true));
  }
  return () => offs.splice(0).forEach((off) => off());
};

const scratch = new THREE.Vector3();
/** Screen pixels of a world position for `camera` on a `dims` viewport, or null. */
export const projectTo = (camera, dims, pos) => {
  const p = Array.isArray(pos) ? { x: pos[0], y: pos[1], z: pos[2] } : pos;
  if (!camera || !dims || !p || ![p.x, p.y, p.z].every(Number.isFinite)) return null;
  scratch.set(p.x, p.y, p.z).project(camera);
  const visible = scratch.z > -1 && scratch.z < 1 && Math.abs(scratch.x) <= 1.05;
  const x = ((scratch.x + 1) / 2) * dims.w;
  const y = ((1 - scratch.y) / 2) * dims.h;
  return { x, y, visible: visible && Math.abs(scratch.y) <= 1.05 };
};
