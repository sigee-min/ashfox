/**
 * Scoped HUD stylesheet (`.afx-hud`), injected once per document and ref-counted. Shared
 * by the HUD shell, its menu cards, widget slots and the uikit primitives.
 */

export const HUD_CSS = `
.afx-hud{--a:var(--copper,#e69a43);--al:var(--copper-line,rgba(230,154,67,.38));--g:var(--bg-glass,rgba(22,22,24,.72));--t1:var(--text-1,#f5f5f7);--t2:var(--text-2,#d1d1d6);--t3:var(--text-3,#86868b);--ln:var(--line-strong,rgba(255,255,255,.1));--hp:var(--coral,#ff453a);--ok:var(--sage,#30d158);--e:var(--ease-out,cubic-bezier(.22,1,.36,1));position:absolute;inset:0;z-index:6;pointer-events:none;overflow:hidden;color:var(--t1);font-family:inherit;font-size:13px;font-weight:500;line-height:1.3;font-variant-numeric:tabular-nums;-webkit-user-select:none;user-select:none;letter-spacing:.01em}
.afx-hud *{box-sizing:border-box}.afx-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
.afx-glass{background:linear-gradient(180deg,rgba(255,255,255,.05),rgba(255,255,255,0)) ,var(--g);border:1px solid var(--ln);box-shadow:inset 0 1px 0 rgba(255,255,255,.09),0 10px 30px rgba(0,0,0,.35);backdrop-filter:blur(14px) saturate(1.2);-webkit-backdrop-filter:blur(14px) saturate(1.2)}
.afx-play{position:absolute;inset:0;transition:opacity .35s var(--e)}.afx-hud.is-menu .afx-play{opacity:0}.afx-vig,.afx-flash{position:absolute;inset:0;pointer-events:none}
.afx-vig{opacity:0;background:radial-gradient(ellipse at center,transparent 52%,rgba(120,0,0,.55) 100%);transition:opacity .4s linear}
.afx-flash{opacity:0;background:radial-gradient(ellipse at center,transparent 38%,rgba(255,40,30,.6) 100%)}
.afx-top{position:absolute;top:16px;left:50%;transform:translateX(-50%);display:flex;flex-direction:column;align-items:center;gap:8px;min-width:260px}
.afx-banner{display:flex;align-items:stretch;border-radius:14px;overflow:hidden}.afx-wave{display:flex;align-items:baseline;gap:6px;white-space:nowrap;padding:8px 14px;border-right:1px solid var(--ln)}
.afx-wave small,.afx-eyebrow,.afx-lbl{font-size:10px;font-weight:650;letter-spacing:.16em;text-transform:uppercase;color:var(--t3)}
.afx-wave b{font-size:20px;font-weight:700;color:var(--a);line-height:1}.afx-wave span{color:var(--t3);font-weight:600}.afx-counts{display:flex;align-items:center;gap:14px;padding:8px 14px}
.afx-count{display:flex;align-items:center;gap:6px;white-space:nowrap;color:var(--t2);font-weight:600}.afx-count i{width:7px;height:7px;border-radius:50%;background:var(--hp);box-shadow:0 0 8px var(--hp)}
.afx-count.ally i{background:var(--ok);box-shadow:0 0 8px var(--ok)}.afx-count b{color:var(--t1);font-size:15px}
.afx-time{padding:8px 12px;border-left:1px solid var(--ln);color:var(--t3);font-weight:600}
.afx-obj{max-width:min(520px,80vw);text-align:center;color:var(--t1);font-size:13px;font-weight:600;text-shadow:0 1px 8px rgba(0,0,0,.8)}.afx-obj:empty,.afx-time:empty{display:none}
.afx-toasts{display:flex;flex-direction:column;align-items:center;gap:6px;margin-top:4px}
.afx-toast{padding:9px 18px;border-radius:999px;font-weight:650;font-size:14px;border-color:var(--al);animation:afx-in .35s var(--e) both}.afx-toast.is-out{animation:afx-out .3s ease-in both}
.afx-toast[data-tone=danger]{border-color:rgba(255,69,58,.5);color:#ffd2cf}.afx-toast[data-tone=good]{border-color:rgba(48,209,88,.45)}
.afx-tr{position:absolute;top:16px;right:16px;display:flex;flex-direction:column;align-items:flex-end;gap:10px}
.afx-feed{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;align-items:flex-end;gap:5px}
.afx-feed li{display:flex;align-items:center;gap:7px;padding:5px 10px;border-radius:9px;font-size:12px;font-weight:600;color:var(--t2);animation:afx-slide .3s var(--e) both}
.afx-feed li.is-out{animation:afx-out .4s ease-in both}.afx-feed .k-player{color:var(--a)}.afx-feed .k-ally{color:#8fe3a6}.afx-feed .k-enemy{color:#ff9d95}
.afx-feed svg{width:12px;height:12px;opacity:.7}.afx-cross{position:absolute;left:50%;top:50%;width:0;height:0}
.afx-dot{position:absolute;left:-2px;top:-2px;width:4px;height:4px;border-radius:50%;background:var(--t1);box-shadow:0 0 0 1.5px rgba(0,0,0,.55);opacity:.9}
.afx-hit{position:absolute;left:-14px;top:-14px;width:28px;height:28px;opacity:0}
.afx-hit i{position:absolute;left:50%;top:50%;width:8px;height:2px;margin:-1px 0 0 -4px;background:#fff;border-radius:1px;box-shadow:0 0 4px rgba(0,0,0,.7)}
.afx-hit i:nth-child(1){transform:rotate(45deg) translateX(-10px)}.afx-hit i:nth-child(2){transform:rotate(135deg) translateX(-10px)}
.afx-hit i:nth-child(3){transform:rotate(225deg) translateX(-10px)}.afx-hit i:nth-child(4){transform:rotate(315deg) translateX(-10px)}.afx-hit.is-kill i{background:var(--hp);width:11px}
.afx-bl{position:absolute;left:20px;bottom:20px;display:flex;flex-direction:column;align-items:flex-start;gap:10px}
.afx-vitals{width:min(300px,42vw);padding:12px 14px;border-radius:16px;display:grid;gap:9px}
.afx-row{display:flex;justify-content:space-between;align-items:baseline;margin-bottom:5px}.afx-row b{font-size:15px;font-weight:700}.afx-row b small{color:var(--t3);font-size:11px;font-weight:600}
.afx-bar{position:relative;height:9px;border-radius:5px;background:rgba(255,255,255,.07);overflow:hidden;box-shadow:inset 0 1px 2px rgba(0,0,0,.5)}.afx-bar.thin{height:5px}
.afx-bar>i{position:absolute;inset:0;transform-origin:left center;border-radius:inherit}.afx-ghost{background:rgba(255,236,220,.55)}
.afx-fill{background:linear-gradient(90deg,#c9302a,var(--hp) 60%,#ff7a59);box-shadow:0 0 12px rgba(255,69,58,.45)}
.afx-sta .afx-fill{background:linear-gradient(90deg,#b8742c,var(--a));box-shadow:0 0 10px rgba(230,154,67,.35)}.afx-sta.is-low .afx-fill{background:linear-gradient(90deg,#7a5a3a,#9a7650)}
.afx-hpb.is-low .afx-fill{animation:afx-pulse 1s ease-in-out infinite}
.afx-bc{position:absolute;left:50%;bottom:20px;transform:translateX(-50%);display:flex;flex-direction:column;align-items:center;gap:10px}
.afx-ab{display:flex;flex-direction:column;align-items:center;gap:6px}
.afx-orb{position:relative;width:64px;height:64px;border-radius:50%;display:grid;place-items:center}.afx-orb svg.ring{position:absolute;inset:0;transform:rotate(-90deg)}
.afx-orb circle{fill:none;stroke-width:3}.afx-orb .trk{stroke:rgba(255,255,255,.08)}.afx-orb .arc{stroke:var(--a);stroke-linecap:round;transition:stroke .2s}
.afx-orb .ico{width:28px;height:28px;color:var(--t3);transition:color .25s,transform .25s var(--e)}
.afx-orb .cd{position:absolute;font-size:15px;font-weight:700;color:var(--t1);text-shadow:0 1px 4px #000}.afx-ab.is-ready .ico{color:var(--a);transform:scale(1.06)}
.afx-ab.is-ready .afx-orb{box-shadow:0 0 0 1px var(--al),0 0 22px rgba(230,154,67,.35)}.afx-ab:not(.is-ready) .ico{opacity:.45}.afx-ab.is-pop .afx-orb{animation:afx-pop .5s var(--e)}
.afx-key{display:inline-flex;align-items:center;justify-content:center;min-width:20px;height:20px;padding:0 6px;border-radius:6px;border:1px solid var(--ln);border-bottom-width:2px;background:rgba(255,255,255,.06);color:var(--t1);font-size:11px;font-weight:700;letter-spacing:.02em}
.afx-ab .afx-lbl{display:flex;align-items:center;gap:6px}
.afx-combo{position:absolute;right:24px;bottom:24px;font-size:30px;font-weight:800;font-style:italic;color:var(--a);text-shadow:0 2px 14px rgba(0,0,0,.7);opacity:0;transition:opacity .25s}
.afx-combo.is-on{opacity:1}.afx-combo small{font-size:13px;color:var(--t2);margin-left:4px}.afx-combo.is-bump{animation:afx-pop .3s var(--e)}
.afx-spec{position:absolute;left:50%;bottom:110px;transform:translateX(-50%);padding:7px 16px;border-radius:999px;display:none}
.afx-hud.is-spec .afx-spec{display:block}.afx-hud.is-spec .afx-cross,.afx-hud.is-spec .afx-ab{display:none}
.afx-layer{position:absolute;inset:0;display:grid;place-items:center;padding:16px;pointer-events:auto;background:radial-gradient(ellipse at center,rgba(0,0,0,.25),rgba(0,0,0,.68));animation:afx-fade .3s ease both}
.afx-layer[hidden]{display:none}
.afx-card{width:min(440px,100%);max-height:calc(100% - 16px);overflow:auto;padding:28px 28px 24px;border-radius:var(--radius-card,24px);text-align:center;animation:afx-rise .45s var(--e) both}
.afx-card[data-kind=victory]{border-color:var(--al);box-shadow:inset 0 1px 0 rgba(255,255,255,.09),0 0 60px rgba(230,154,67,.18),0 20px 60px rgba(0,0,0,.5)}
.afx-card[data-kind=defeat]{border-color:rgba(255,69,58,.35)}.afx-card .afx-eyebrow{color:var(--a)}.afx-card[data-kind=defeat] .afx-eyebrow{color:#ff8a80}
.afx-card h2{margin:8px 0 6px;font-size:clamp(28px,5vw,38px);font-weight:750;letter-spacing:-.02em;line-height:1.05;background:var(--heading-silver,linear-gradient(180deg,#fff,#a1a1a6));-webkit-background-clip:text;background-clip:text;color:transparent}
.afx-card p{margin:0 auto;max-width:34ch;color:var(--t3);font-size:14px;line-height:1.45}
.afx-ctl{display:grid;grid-template-columns:auto 1fr;gap:7px 12px;margin:20px 0 4px;padding:14px 16px;border-radius:14px;border:1px solid var(--line-soft,rgba(255,255,255,.06));background:rgba(0,0,0,.22);text-align:left;font-size:12.5px;color:var(--t2)}
.afx-ctl dt{justify-self:end;display:flex;gap:4px}.afx-ctl dd{margin:0;align-self:center}.afx-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:8px;margin:20px 0 4px}
.afx-stat{padding:10px 12px;border-radius:12px;border:1px solid var(--line-soft,rgba(255,255,255,.06));background:rgba(0,0,0,.22);text-align:left}
.afx-stat b{display:block;margin-top:3px;font-size:20px;font-weight:700;color:var(--t1)}.afx-prog{height:3px;margin:18px 0 0;border-radius:2px;background:rgba(255,255,255,.08);overflow:hidden}
.afx-prog i{display:block;height:100%;background:var(--a);transform-origin:left;transition:transform .2s}.afx-btns{display:flex;flex-direction:column;gap:8px;margin-top:22px}
.afx-btn{appearance:none;font:inherit;font-size:14px;font-weight:650;letter-spacing:.01em;padding:12px 18px;border-radius:12px;border:1px solid var(--ln);background:rgba(255,255,255,.05);color:var(--t1);cursor:pointer;transition:background-color .15s,border-color .15s,transform .15s var(--e),box-shadow .15s}
.afx-btn:hover{background:rgba(255,255,255,.1);border-color:rgba(255,255,255,.18)}.afx-btn:active{transform:translateY(1px) scale(.99)}
.afx-btn:focus-visible{outline:none;box-shadow:0 0 0 2px var(--bg-canvas,#000),0 0 0 4px var(--a)}
.afx-btn.primary{background:linear-gradient(180deg,#f0a956,var(--a));border-color:transparent;color:#1a1006;box-shadow:0 6px 20px rgba(230,154,67,.28)}
.afx-btn.primary:hover{background:linear-gradient(180deg,#f6b468,#eba24c)}.afx-btn[disabled]{opacity:.55;cursor:progress}
@keyframes afx-in{from{opacity:0;transform:translateY(-6px) scale(.96)}}@keyframes afx-out{to{opacity:0;transform:translateY(-4px)}}@keyframes afx-slide{from{opacity:0;transform:translateX(14px)}}
@keyframes afx-fade{from{opacity:0}}@keyframes afx-rise{from{opacity:0;transform:translateY(14px) scale(.97)}}@keyframes afx-pop{40%{transform:scale(1.14)}}
@keyframes afx-pulse{50%{filter:brightness(1.5)}}
@media (max-width:640px){.afx-bl{left:10px;bottom:10px}.afx-vitals{padding:9px 11px}.afx-bc{bottom:10px}.afx-tr{top:10px;right:10px}.afx-top{top:10px}.afx-time{display:none}.afx-combo{bottom:96px;right:14px}}
.afx-hud.is-rm *,.afx-hud.is-rm{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important}
@media (prefers-reduced-motion:reduce){.afx-hud *{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important}}
.afx-slot{display:flex;flex-direction:column;gap:8px;pointer-events:none}.afx-slot:empty{display:none}.afx-w[hidden]{display:none!important}
.afx-s-top,.afx-s-bottomCenter,.afx-s-center,.afx-s-bottom{align-items:center}.afx-s-topRight,.afx-s-right{align-items:flex-end}.afx-s-topLeft,.afx-s-left,.afx-s-bottomLeft{align-items:flex-start}
.afx-s-topLeft{position:absolute;top:16px;left:16px}.afx-s-left{position:absolute;left:16px;top:50%;transform:translateY(-50%)}.afx-s-right{position:absolute;right:16px;top:50%;transform:translateY(-50%)}
.afx-s-center{position:absolute;left:50%;top:calc(50% + 40px);transform:translateX(-50%)}.afx-s-bottom{position:absolute;left:0;right:0;bottom:128px}
.afx-s-world{position:absolute;inset:0;display:block}.afx-s-world>.afx-w{position:absolute;left:0;top:0}
.afx-s-modal{position:absolute;inset:0;display:grid;place-items:center;padding:16px}.afx-hud.is-modal .afx-s-modal{pointer-events:auto;background:radial-gradient(ellipse at center,rgba(0,0,0,.18),rgba(0,0,0,.58));animation:afx-fade .25s ease both}
.afx-hud.is-menu .afx-s-modal{visibility:hidden}.afx-w.is-modal{pointer-events:auto;width:min(760px,100%);max-height:calc(100% - 16px);overflow:auto;animation:afx-rise .35s var(--e) both}
.afx-ui-panel{padding:16px 18px;border-radius:18px;display:flex;flex-direction:column;gap:12px}.afx-ui-panel>h3{margin:0;font-size:16px;font-weight:700;color:var(--t1)}
.afx-ui-tabs{display:flex;gap:6px}.afx-ui-tab{appearance:none;font:inherit;font-size:12px;font-weight:650;padding:6px 12px;border-radius:999px;border:1px solid var(--ln);background:rgba(255,255,255,.04);color:var(--t2);cursor:pointer}.afx-ui-tab.is-on{border-color:var(--al);color:var(--a)}
.afx-ui-grid{display:grid;grid-template-columns:repeat(var(--cols,3),minmax(0,1fr));gap:8px}.afx-ui-foot{margin-top:8px;color:var(--t3);font-size:12px}
.afx-ui-card{appearance:none;font:inherit;text-align:left;display:flex;flex-direction:column;gap:4px;padding:12px;border-radius:14px;border:1px solid var(--line-soft,rgba(255,255,255,.08));background:rgba(0,0,0,.24);color:var(--t1);cursor:pointer;transition:border-color .15s,background-color .15s}
.afx-ui-card:hover,.afx-ui-card:focus-visible{outline:none;border-color:var(--al);background:rgba(255,255,255,.06)}.afx-ui-card[disabled]{opacity:.45;cursor:not-allowed}
.afx-ui-card b{font-size:14px}.afx-ui-card small{color:var(--t3);font-size:12px}.afx-ui-card .afx-ui-price{color:var(--a);font-weight:700}.afx-ui-card .afx-ui-badge{align-self:flex-start;font-size:10px;letter-spacing:.12em;text-transform:uppercase;color:var(--a)}
.afx-ui-radial{position:relative;width:220px;height:220px;border-radius:50%}.afx-ui-sector{position:absolute;left:50%;top:50%;width:84px;margin:-14px 0 0 -42px;padding:6px 8px;border-radius:10px;text-align:center;font-size:12px;font-weight:650;color:var(--t2);background:rgba(0,0,0,.35);border:1px solid var(--ln)}
.afx-ui-sector.is-on{color:#1a1006;background:var(--a);border-color:transparent}.afx-ui-sector.is-off{opacity:.4}
.afx-ui-prompt{display:flex;align-items:center;gap:8px;padding:7px 14px;border-radius:999px;font-weight:650}
.afx-ui-meter{min-width:160px}.afx-ui-list{display:flex;flex-direction:column;gap:6px;margin:0;padding:0;list-style:none}.afx-ui-row{display:flex;align-items:center;gap:10px;padding:7px 10px;border-radius:10px;background:rgba(0,0,0,.22)}
.afx-ui-row>span{flex:1 1 0;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.afx-ui-row>.afx-btn{padding:5px 10px;font-size:12px}
.afx-ui-wbar{position:absolute;width:56px;transform:translate(-50%,-100%)}.afx-ui-wbar .afx-bar{height:5px}.afx-ui-pips{display:flex;gap:4px}.afx-ui-pips i{width:8px;height:8px;border-radius:50%;background:rgba(255,255,255,.14)}.afx-ui-pips i.is-on{background:var(--a)}
.afx-kit-boss{position:absolute;top:64px;left:50%;transform:translateX(-50%);min-width:280px}
.afx-kit-daybar{display:flex;gap:12px;align-items:baseline;padding:6px 14px;border-radius:999px}.afx-kit-daybar small{color:var(--t3)}
`;

let styleRefs = 0;
let styleEl = null;

export const retainStyle = (doc) => {
  styleRefs += 1;
  if (styleEl?.isConnected) return;
  styleEl = doc.createElement('style');
  styleEl.dataset.afxHud = '';
  styleEl.textContent = HUD_CSS;
  doc.head.appendChild(styleEl);
};

export const releaseStyle = () => {
  styleRefs = Math.max(0, styleRefs - 1);
  if (styleRefs === 0 && styleEl) {
    styleEl.remove();
    styleEl = null;
  }
};
