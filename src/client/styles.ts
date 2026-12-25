/**
 * Card styling, delivered as one scoped stylesheet string.
 *
 * A string (not a CSS import) because the browser bundle is injected into the
 * host page at runtime: a `import './x.css'` would need a bundler plugin the
 * client build deliberately does not use, and a `<style>` element inserted on
 * mount keeps the card self-contained.
 *
 * Every selector is namespaced under `dbq-` so nothing here can reach a host
 * element, and every rule uses explicit colours rather than host tokens — a
 * card that inherited the host's theme variables would render unreadable the
 * moment the host renames one.
 *
 * The card is a transparent liquid-glass surface: translucent layers with
 * backdrop blur/saturation let the host surface show through, with a fine
 * refractive highlight on the top edge and hairline borders between sections.
 * Text keeps explicit high-contrast colours so it stays legible over any
 * dark host backdrop (WCAG AA >= 4.5:1).
 *
 * Visual hierarchy: one soft surface for the card, one raised panel per quota
 * window, a hairline between sections, and exactly one loud element per row
 * (the "what is left" figure). Numbers use tabular figures so a countdown
 * ticking every second does not make the line jitter.
 *
 * @module dsh-connect-doubao-plus/client-styles
 */
export const DOUBAO_CARD_CSS = `
.dbq-card { display: flex; flex-direction: column; gap: 16px; padding: 16px 18px;
  border: 1px solid rgba(255, 255, 255, .14); border-radius: 16px; color: #e8eaed;
  /* Transparent liquid glass: the host surface shows through a blurred,
     saturated translucent layer with a refractive top-edge highlight. */
  background:
    radial-gradient(120% 150% at 0% 0%, rgba(74, 158, 255, .14), transparent 58%),
    radial-gradient(90% 80% at 100% 0%, rgba(255, 255, 255, .08), transparent 55%),
    linear-gradient(160deg, rgba(255, 255, 255, .075) 0%, rgba(255, 255, 255, .025) 45%, rgba(10, 14, 22, .22) 100%);
  -webkit-backdrop-filter: blur(26px) saturate(170%);
  backdrop-filter: blur(26px) saturate(170%);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .16),
    inset 0 -1px 0 rgba(255, 255, 255, .04),
    0 18px 42px -18px rgba(0, 0, 0, .72);
  font-size: 13px; line-height: 1.55; font-variant-numeric: tabular-nums; }

.dbq-head { display: flex; align-items: baseline; justify-content: space-between;
  gap: 12px; padding-bottom: 2px; }
.dbq-title { font-weight: 600; font-size: 15px; letter-spacing: .01em; }
.dbq-sub { color: #9aa0a6; font-size: 12px; }

.dbq-section { display: flex; flex-direction: column; gap: 10px; }
/* The overview page keeps the card's own rhythm; it is a panel, not a box. */
.dbq-overview { display: flex; flex-direction: column; gap: 16px; }
/* Hairline instead of a box per section: five bordered boxes read as a form,
   one card with dividers reads as a panel. */
.dbq-section + .dbq-section { padding-top: 16px; border-top: 1px solid rgba(255, 255, 255, .09); }
.dbq-section-title { font-weight: 600; font-size: 12px; letter-spacing: .05em;
  color: #b6bdc7; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
/* Counts and the plan name double as a pill, so they stop competing with the
   section label for the same visual weight. */
.dbq-count { color: #c2d6ee; font-size: 11px; font-weight: 500; letter-spacing: 0;
  background: rgba(255, 255, 255, .07); border: 1px solid rgba(255, 255, 255, .13);
  border-radius: 999px; padding: 1px 8px;
  -webkit-backdrop-filter: blur(12px); backdrop-filter: blur(12px); }
.dbq-note { color: #9aa0a6; font-size: 12px; }

/* One raised panel per window: the row is the unit of the quota area, so it
   carries the surface instead of sitting bare on the card. */
.dbq-row { display: flex; flex-direction: column; gap: 8px; padding: 10px 12px;
  background: rgba(255, 255, 255, .045); border: 1px solid rgba(255, 255, 255, .10);
  border-radius: 11px; box-shadow: inset 0 1px 0 rgba(255, 255, 255, .07);
  -webkit-backdrop-filter: blur(18px) saturate(150%);
  backdrop-filter: blur(18px) saturate(150%);
  transition: border-color .15s ease, background .15s ease; }
.dbq-row:hover { border-color: rgba(255, 255, 255, .18); background: rgba(255, 255, 255, .075); }
.dbq-row-head { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; }
.dbq-label { font-weight: 500; font-size: 12.5px; color: #dfe3e8; }
/* The loud element of the row: what is left, at a size the eye lands on first. */
.dbq-figure { font-size: 14px; font-weight: 600; color: #eef2f7; white-space: nowrap; }
.dbq-figure-sub { color: #9aa0a6; font-size: 12px; font-weight: 400; }
.dbq-row-foot { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.dbq-meta { color: #9aa0a6; font-size: 11.5px; white-space: nowrap; }
.dbq-bar { height: 8px; border-radius: 999px; background: rgba(0, 0, 0, .28); overflow: hidden;
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .08); }
.dbq-fill { height: 100%; border-radius: 999px; background: linear-gradient(90deg, #3b82f6, #60a5fa);
  box-shadow: 0 0 10px rgba(74, 158, 255, .4);
  transition: width .5s cubic-bezier(.22, .61, .36, 1), background .2s ease; }
.dbq-fill.dbq-warn { background: linear-gradient(90deg, #d97706, #fbbf24);
  box-shadow: 0 0 10px rgba(245, 166, 35, .38); }
.dbq-fill.dbq-full { background: linear-gradient(90deg, #dc2626, #ef4444);
  box-shadow: 0 0 10px rgba(229, 83, 75, .42); }

.dbq-state { display: flex; align-items: center; gap: 8px; }
.dbq-dot { width: 8px; height: 8px; border-radius: 999px; flex: none; background: #4a9eff;
  box-shadow: 0 0 0 3px rgba(74, 158, 255, .18); }
.dbq-dot.dbq-warn { background: #f5a623; box-shadow: 0 0 0 3px rgba(245, 166, 35, .18); }
.dbq-dot.dbq-bad { background: #e5534b; box-shadow: 0 0 0 3px rgba(229, 83, 75, .2); }
.dbq-state-text { color: #e8eaed; }
.dbq-profile { color: #8b929b; font-size: 11.5px; word-break: break-all; }

.dbq-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.dbq-btn { appearance: none; border: 1px solid rgba(255, 255, 255, .15);
  background: rgba(255, 255, 255, .07); color: #eef2f7;
  border-radius: 8px; padding: 6px 11px; font-size: 12px; font-weight: 500; cursor: pointer;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .09);
  -webkit-backdrop-filter: blur(14px); backdrop-filter: blur(14px);
  transition: background .15s ease, border-color .15s ease, transform .06s ease; }
.dbq-btn:hover:not(:disabled) { background: rgba(255, 255, 255, .13); border-color: rgba(255, 255, 255, .24); }
.dbq-btn:active:not(:disabled) { transform: translateY(1px); }
.dbq-btn:focus-visible { outline: 2px solid #60a5fa; outline-offset: 2px; }
.dbq-btn:disabled { opacity: .45; cursor: not-allowed; }
.dbq-btn.dbq-primary { border-color: #3b82f6; background: #2563eb; color: #fff; }
.dbq-btn.dbq-primary:hover:not(:disabled) { background: #2f6ff0; border-color: #60a5fa; }
.dbq-btn.dbq-dirty { border-color: #f5a623; background: #3a2c15; color: #ffd79a; }
.dbq-dirty-flag { color: #f5a623; font-size: 12px; }

.dbq-models { display: flex; flex-direction: column; gap: 6px; }
.dbq-model { display: flex; align-items: flex-start; gap: 9px; padding: 7px 10px; cursor: pointer;
  border: 1px solid rgba(255, 255, 255, .09); border-radius: 9px;
  background: rgba(255, 255, 255, .04);
  -webkit-backdrop-filter: blur(14px); backdrop-filter: blur(14px);
  transition: background .15s ease, border-color .15s ease; }
.dbq-model:hover { background: rgba(255, 255, 255, .08); border-color: rgba(255, 255, 255, .17); }
.dbq-model input[type=checkbox] { margin: 2px 0 0; flex: none; accent-color: #4a9eff; }
.dbq-model-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dbq-model-name { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.dbq-badge { font-size: 11px; color: #b6cae0; background: rgba(255, 255, 255, .07);
  border: 1px solid rgba(255, 255, 255, .13);
  border-radius: 999px; padding: 0 7px; }
/* The multiplier the client menu prints next to a model. Monospace-ish and
   narrow so a column of them lines up; a campaign tag is outlined instead of
   filled so a temporary promo cannot read as the standing price. */
.dbq-rate { font-size: 11px; color: #ffcf7a; background: #2a2418; border: 1px solid #4a3c22;
  border-radius: 999px; padding: 0 7px; font-variant-numeric: tabular-nums; }
.dbq-rate-promo { color: #ffb4a8; background: transparent; border-style: dashed; }
/* The thinking ladder a model offers. A level the client declares but no real
   request has exercised yet is dimmed and dotted, never silently dropped. */
.dbq-levels { display: inline-flex; gap: 4px; flex-wrap: wrap; }
.dbq-level { font-size: 11px; color: #a7bed6; border: 1px solid rgba(255, 255, 255, .13);
  border-radius: 6px; padding: 0 5px; }
.dbq-level-unverified { color: #7b8a99; border-style: dotted; }
.dbq-model-desc { color: #9aa0a6; font-size: 11px; }
.dbq-saved { color: #7fd18a; font-size: 12px; }
.dbq-error { color: #ff9d99; font-size: 12px; }
.dbq-install-hint { display: flex; flex-direction: column; gap: 4px; }
.dbq-install-cmd { margin: 0; padding: 8px 10px; background: rgba(0, 0, 0, .22);
  border: 1px solid rgba(255, 255, 255, .10); border-radius: 7px; color: #d6dfea;
  font-size: 11.5px; line-height: 1.5; white-space: pre-wrap; word-break: break-word; }
.dbq-qr { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; }
.dbq-progress { display: flex; flex-direction: column; gap: 2px; padding: 8px 10px;
  background: rgba(255, 255, 255, .05); border: 1px solid rgba(255, 255, 255, .10);
  border-radius: 7px; color: #b6cbe1; font-size: 11.5px; font-variant-numeric: tabular-nums; }
.dbq-agent-doc { color: #8ab4f8; word-break: break-all; font-size: 11px; }

@media (prefers-reduced-motion: reduce) {
  .dbq-fill, .dbq-btn, .dbq-row, .dbq-model, .dbq-rate-trigger { transition: none; }
}

/* ---- dialog composer model-selector & toolbar multiplier control ---- */
.dbq-host-badged {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  vertical-align: baseline;
  white-space: nowrap;
}
.dbq-host-badged-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dbq-host-badge {
  flex: none;
  display: inline-flex;
  align-items: center;
  border-radius: 999px;
  padding: 1px 8px;
  font-size: 11px;
  line-height: 17px;
  font-weight: 500;
  white-space: nowrap;
}
.dbq-host-badge[data-tone="outline"] {
  border: 0.5px solid var(--dsw-alias-border-l4, #3a404a);
  color: var(--dsw-alias-label-tertiary, #9aa0a6);
}
.dbq-host-badge[data-tone="solid"] {
  background: var(--dsw-alias-label-primary, #e6e8eb);
  color: var(--dsw-alias-bg-layer-3, #181a1f);
}
.dbq-host-badge[data-tone="neutral"] {
  background: var(--dsw-alias-bg-module-platform, rgba(128, 128, 128, 0.14));
  color: var(--dsw-alias-label-secondary, #9aa0a6);
}
.dbq-host-badge[data-tone="quiet"] {
  color: var(--dsw-alias-label-tertiary, #9aa0a6);
}
.dbq-host-badge[data-tone="success"] {
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #3fb950) 10%, transparent);
  color: var(--dsw-alias-state-success-primary, #3fb950);
}
.dbq-host-badge[data-tone="info"] {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4a9eff) 10%, transparent);
  color: var(--dsw-alias-state-business-primary, #4a9eff);
}
.dbq-host-badge[data-tone="warning"] {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d29922) 12%, transparent);
  color: var(--dsw-alias-state-warn-primary, #d29922);
}
.dbq-host-badge[data-tone="danger"] {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #f85149) 10%, transparent);
  color: var(--dsw-alias-state-error-primary, #f85149);
}

.dbq-picker-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
  vertical-align: middle;
}
.dbq-picker-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dbq-picker-rate {
  flex: none;
  display: inline-flex;
  align-items: center;
  border-radius: 999px;
  padding: 0 6px;
  font-size: 11px;
  line-height: 16px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  color: var(--dsw-alias-state-warn-primary, #e0a838);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #e0a838) 12%, transparent);
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary, #e0a838) 32%, transparent);
}
.dbq-picker-rate-promo {
  color: var(--dsw-alias-state-error-primary, #ff7b72);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ff7b72) 10%, transparent);
  border-style: dashed;
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ff7b72) 45%, transparent);
}

.dbq-rate-control {
  position: relative;
  display: inline-flex;
  align-items: center;
  flex: none;
}
.dbq-rate-trigger {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 8px;
  border-radius: var(--dsw-radius-sm, 6px);
  border: 0.5px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.25));
  background: transparent;
  color: var(--dsw-alias-label-secondary, #9aa0a6);
  font-size: 12px;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  cursor: pointer;
  outline: none;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}
@media (hover: hover) {
  .dbq-rate-trigger:hover {
    background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.12));
    color: var(--dsw-alias-label-primary, #e6e8eb);
  }
}
.dbq-rate-trigger-open {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.14));
  color: var(--dsw-alias-label-primary, #e6e8eb);
}
.dbq-rate-trigger-promo {
  color: var(--dsw-alias-state-error-primary, #ff7b72);
  border-style: dashed;
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ff7b72) 45%, transparent);
}
.dbq-rate-trigger-caret {
  font-size: 10px;
  opacity: 0.75;
}

.dbq-rate-popover {
  position: fixed;
  z-index: 9999;
  width: min(340px, calc(100vw - 24px));
  max-height: min(380px, calc(100vh - 96px));
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border-radius: var(--dsw-radius-md, 10px);
  background: var(--dsw-alias-bg-layer-3, #1e2127);
  color: var(--dsw-alias-label-primary, #e6e8eb);
  border: 0.5px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.3));
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.28);
  font-size: 12px;
}
.dbq-rate-popover-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dbq-rate-popover-title {
  font-weight: 600;
  font-size: 13px;
}
.dbq-rate-popover-refresh {
  padding: 2px 8px;
  border-radius: var(--dsw-radius-sm, 6px);
  border: 0.5px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.3));
  background: transparent;
  color: var(--dsw-alias-label-secondary, #9aa0a6);
  font-size: 11px;
  cursor: pointer;
}
.dbq-rate-popover-refresh:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.14));
  color: var(--dsw-alias-label-primary, #e6e8eb);
}
.dbq-rate-popover-search {
  width: 100%;
  box-sizing: border-box;
  margin-bottom: 6px;
  padding: 5px 8px;
  font-size: 12px;
  color: inherit;
  background: var(--dsw-alias-bg-l2, rgba(128, 128, 128, 0.12));
  border: 0.5px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.24));
  border-radius: 6px;
  outline: none;
}
.dbq-rate-popover-search:focus {
  border-color: var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.5));
}
.dbq-rate-popover-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  overflow-y: auto;
  max-height: 250px;
}
.dbq-rate-popover-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 8px;
  border-radius: var(--dsw-radius-sm, 6px);
}
.dbq-rate-popover-row-active {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.16));
}
.dbq-rate-popover-model {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.dbq-rate-popover-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dbq-rate-current-tag {
  flex: none;
  font-size: 10px;
  padding: 0 5px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4a9eff) 14%, transparent);
  color: var(--dsw-alias-state-business-primary, #4a9eff);
}
.dbq-rate-popover-missing,
.dbq-rate-popover-empty {
  color: var(--dsw-alias-label-tertiary, #9aa0a6);
}
.dbq-rate-popover-note {
  font-size: 11px;
  line-height: 1.4;
  color: var(--dsw-alias-label-tertiary, #9aa0a6);
  border-top: 0.5px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.2));
  padding-top: 6px;
}

/* ---- accounts & activity ---- */
.dbq-account-list { display: flex; flex-direction: column; gap: 8px; margin: 8px 0; }
.dbq-account-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 6px 10px;
  padding: 8px;
  border: 1px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, .2));
  border-radius: var(--dsw-radius-sm, 6px);
}
.dbq-account-row-active {
  border-color: var(--dsw-alias-state-business-primary, #4a9eff);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4a9eff) 6%, transparent);
}
.dbq-account-main { min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.dbq-account-name { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; min-width: 0; }
.dbq-account-label { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dbq-account-nick { font-size: 11px; color: var(--dsw-alias-label-tertiary, #9aa0a6); }
.dbq-account-meta { display: flex; flex-wrap: wrap; gap: 10px; font-size: 12px; color: var(--dsw-alias-label-secondary, #b6bec8); }
.dbq-account-actions { display: flex; align-items: flex-start; gap: 4px; flex-wrap: wrap; justify-content: flex-end; }
.dbq-account-pool { grid-column: 1 / -1; display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--dsw-alias-label-secondary, #b6bec8); }
.dbq-account-auto { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; }
.dbq-account-toolbar { flex-wrap: wrap; }
.dbq-account-rename { width: 150px; }
.dbq-input {
  padding: 3px 6px;
  border-radius: var(--dsw-radius-sm, 6px);
  border: 1px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, .3));
  background: var(--dsw-alias-bg-l1, transparent);
  color: inherit;
  font: inherit;
}
.dbq-file-input { display: none; }
.dbq-btn-small { padding: 2px 8px; font-size: 12px; }
.dbq-badge-warn { color: #f5a623; border-color: rgba(245, 166, 35, .35); }
.dbq-dot-ok { background: #3fb950; box-shadow: 0 0 0 3px rgba(63, 185, 80, .16); }
.dbq-dot-bad { background: #e5534b; box-shadow: 0 0 0 3px rgba(229, 83, 75, .2); }
.dbq-dot-warn { background: #f5a623; box-shadow: 0 0 0 3px rgba(245, 166, 35, .18); }
.dbq-activity-toolbar { flex-wrap: wrap; }
.dbq-activity-list { display: flex; flex-direction: column; gap: 2px; margin: 8px 0; max-height: 320px; overflow: auto; }
.dbq-activity-row {
  display: grid;
  grid-template-columns: 8px 44px minmax(0, 1fr) auto;
  align-items: start;
  gap: 8px;
  padding: 6px 2px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, .16));
}
.dbq-activity-time { font-size: 11px; color: var(--dsw-alias-label-tertiary, #9aa0a6); font-variant-numeric: tabular-nums; }
.dbq-activity-body { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.dbq-activity-title { display: flex; align-items: center; gap: 6px; font-size: 13px; }
.dbq-activity-detail { font-size: 12px; color: var(--dsw-alias-label-secondary, #b6bec8); overflow-wrap: anywhere; }
.dbq-activity-suggestion { font-size: 11px; color: #f5a623; overflow-wrap: anywhere; }
.dbq-activity-account { font-size: 11px; color: var(--dsw-alias-label-tertiary, #9aa0a6); max-width: 110px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* ---- composer credits chip ---- */
.dbq-account-chip-wrap { position: relative; display: inline-flex; align-items: center; flex: none; }
.dbq-account-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border-radius: 999px;
  border: 0.5px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, .3));
  background: transparent;
  color: var(--dsw-alias-label-secondary, #b6bec8);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
}
.dbq-account-chip:hover,
.dbq-account-chip-open {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, .16));
  color: var(--dsw-alias-label-primary, #e6e8eb);
}
.dbq-account-popover {
  position: fixed;
  z-index: 9999;
  width: min(300px, calc(100vw - 24px));
  max-height: min(360px, calc(100vh - 96px));
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border-radius: var(--dsw-radius-md, 10px);
  background: var(--dsw-alias-bg-layer-3, #1e2127);
  color: var(--dsw-alias-label-primary, #e6e8eb);
  border: 0.5px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, .3));
  box-shadow: 0 8px 28px rgba(0, 0, 0, .28);
  font-size: 12px;
  overflow: auto;
}
.dbq-account-popover-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-weight: 600; }
.dbq-account-popover-total { display: flex; align-items: center; gap: 6px; font-size: 13px; }
.dbq-account-popover-list { display: flex; flex-direction: column; gap: 2px; }
.dbq-account-popover-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto;
  align-items: center;
  gap: 6px;
  padding: 5px 4px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, .16));
}
.dbq-account-popover-name { display: inline-flex; align-items: center; gap: 5px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dbq-account-popover-value { font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-secondary, #b6bec8); }

/* ---- tabs: one page at a time, so the panel stops being a 5-screen scroll ---- */
/* Underlined tabs, not a segmented control: two words do not need equal halves,
   and a full-width pill row made the single unselected word float in the middle
   of an empty track. The underline is also the strongest "you are here" cue on a
   dark surface, where a filled pill only differs from the track by a few points. */
.dbq-tabs { display: flex; gap: 18px; padding: 0; border: 0;
  border-bottom: 1px solid rgba(255, 255, 255, .09); background: transparent; }
.dbq-tab { position: relative; flex: 0 0 auto; padding: 0 2px 9px; border: 0;
  background: transparent; color: #8f969e; font: inherit; font-size: 12.5px;
  font-weight: 500; letter-spacing: .01em; cursor: pointer; white-space: nowrap;
  transition: color .15s ease; }
.dbq-tab:hover { color: #dfe3e8; }
.dbq-tab[aria-selected='true'] { color: #f3f6fa; font-weight: 600; }
/* The 2px bar sits ON the hairline, so the selected tab looks connected to the
   panel below it rather than merely highlighted. */
.dbq-tab[aria-selected='true']::after { content: ''; position: absolute;
  left: 0; right: 0; bottom: -1px; height: 2px; border-radius: 2px 2px 0 0;
  background: linear-gradient(90deg, #4a9eff, #6fb6ff); }
.dbq-tab:focus-visible { outline: 2px solid #4a9eff; outline-offset: 3px; }

/* ---- About ---- */
.dbq-about { display: flex; flex-direction: column; gap: 16px; }
.dbq-about-hero { display: flex; align-items: center; gap: 12px; }
.dbq-about-mark { display: grid; place-items: center; width: 44px; height: 44px;
  flex: 0 0 auto; border-radius: 12px; font-size: 20px; font-weight: 600;
  color: #f4f8ff; background: linear-gradient(150deg, #3f8cff 0%, #2a5fd0 100%);
  box-shadow: 0 6px 16px -8px rgba(63, 140, 255, .9); }
.dbq-about-lead { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dbq-about-name { font-size: 15px; font-weight: 600; }
.dbq-about-tagline { color: #9aa0a6; font-size: 12px; }
.dbq-about-intro { margin: 0; color: #c6ccd4; font-size: 12.5px; line-height: 1.65; }
.dbq-about-features { display: flex; flex-direction: column; gap: 7px; margin: 0;
  padding: 0; list-style: none; }
.dbq-about-feature { display: flex; align-items: flex-start; gap: 8px;
  color: #c6ccd4; font-size: 12.5px; line-height: 1.55; }
.dbq-about-dot { flex: 0 0 auto; width: 5px; height: 5px; margin-top: 7px;
  border-radius: 50%; background: #4a9eff; }

.dbq-about-star { display: flex; align-items: center; justify-content: space-between;
  gap: 12px; padding: 12px 14px; border-radius: 11px;
  border: 1px solid rgba(74, 158, 255, .28);
  background: linear-gradient(140deg, rgba(74, 158, 255, .14), rgba(74, 158, 255, .04)); }
.dbq-about-star-copy { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.dbq-about-star-title { font-size: 13px; font-weight: 600; color: #eef4ff; }
.dbq-about-star-body { color: #a8b4c4; font-size: 12px; line-height: 1.5; }
.dbq-about-star-button { flex: 0 0 auto; display: inline-flex; align-items: center; gap: 6px;
  padding: 7px 13px; border-radius: 8px; font-size: 12.5px; font-weight: 600;
  color: #0d1117; background: linear-gradient(180deg, #f5d778 0%, #e6bd4f 100%);
  text-decoration: none; white-space: nowrap;
  box-shadow: 0 4px 12px -6px rgba(230, 189, 79, .8); }
.dbq-about-star-button:hover { filter: brightness(1.06); }

.dbq-about-links { display: flex; flex-wrap: wrap; gap: 8px; }
.dbq-about-link { padding: 5px 11px; border-radius: 999px; font-size: 12px;
  color: #c6d4e4; text-decoration: none; background: rgba(255, 255, 255, .06);
  border: 1px solid rgba(255, 255, 255, .12);
  -webkit-backdrop-filter: blur(12px); backdrop-filter: blur(12px);
  transition: border-color .15s ease, color .15s ease; }
.dbq-about-link:hover { color: #eef2f7; border-color: rgba(255, 255, 255, .22); }

/* Stretch plus space-between around a fixed-size QR: the copy column fills the
   row instead of ending in a band of empty card below the shorter side. */
.dbq-about-group { display: flex; align-items: stretch; justify-content: space-between;
  gap: 18px; padding: 15px 16px; border-radius: 12px;
  background: rgba(255, 255, 255, .05); border: 1px solid rgba(255, 255, 255, .11);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .08);
  -webkit-backdrop-filter: blur(18px); backdrop-filter: blur(18px); }
/* Centred, not spread: space-between pushed the title and the number to the
   row's edges, which read as three unrelated blocks instead of one paragraph. */
.dbq-about-group-copy { display: flex; flex-direction: column; gap: 9px;
  min-width: 0; flex: 1 1 auto; justify-content: center; }
.dbq-about-group-title { font-size: 13px; font-weight: 600; }
.dbq-about-group-body { margin: 0; color: #9aa0a6; font-size: 12px; line-height: 1.6; }
.dbq-about-group-number { display: flex; align-items: center; flex-wrap: wrap; gap: 7px; }
.dbq-about-group-label { color: #8d949c; font-size: 11.5px; }
.dbq-about-group-value { padding: 1px 7px; border-radius: 6px; font-size: 12.5px;
  font-weight: 600; letter-spacing: .02em; color: #e4eefb; background: rgba(255, 255, 255, .08);
  border: 1px solid rgba(255, 255, 255, .14); text-decoration: none;
  transition: color .15s ease, border-color .15s ease; }
.dbq-about-group-value:hover { color: #fff; border-color: #3a6ea5; }
/* The primary way in: the QR needs a phone, this works with one click. */
.dbq-about-group-join { align-self: flex-start; margin-top: 2px; padding: 5px 13px; border-radius: 7px;
  font-size: 12px; font-weight: 600; color: #0d1117; text-decoration: none;
  background: linear-gradient(180deg, #6fb6ff 0%, #4a9eff 100%);
  transition: filter .15s ease; }
.dbq-about-group-join:hover { filter: brightness(1.08); }
.dbq-about-copy { padding: 3px 9px; border-radius: 6px; cursor: pointer;
  font: inherit; font-size: 11.5px; color: #b6c8dc; background: rgba(255, 255, 255, .07);
  border: 1px solid rgba(255, 255, 255, .13); transition: color .15s ease, border-color .15s ease; }
.dbq-about-copy:hover { color: #e8eaed; border-color: #33404f; }
/* align-self: flex-start keeps the QR square while the copy column stretches;
   a stretched QR would render at the row's height and stop being square. */
.dbq-about-qr { flex: 0 0 auto; align-self: flex-start; display: grid; place-items: center;
  padding: 7px; border-radius: 10px; background: #fff;
  box-shadow: 0 2px 10px -4px rgba(0, 0, 0, .6); }
/* The QR itself is a link, so a desktop user (who cannot scan with the same
   screen) can click it instead of typing the number. */
.dbq-about-qr-link { display: block; line-height: 0; border-radius: 5px; }
.dbq-about-qr-link:hover .dbq-about-qr-image { opacity: .88; }
.dbq-about-qr-image { display: block; width: 142px; height: 142px; border-radius: 5px;
  transition: opacity .15s ease; }
.dbq-about-qr-fallback { width: 142px; min-height: 142px; display: grid; place-items: center;
  padding: 10px; text-align: center; color: #2f6bb0; font-size: 11.5px; line-height: 1.5;
  text-decoration: underline; }

.dbq-about-footer { display: flex; align-items: center; gap: 10px;
  color: #7d848c; font-size: 11.5px; }
.dbq-about-version, .dbq-about-license { padding: 1px 7px; border-radius: 999px;
  background: rgba(255, 255, 255, .06); border: 1px solid rgba(255, 255, 255, .11); }
.dbq-about-credit { color: #6f767e; font-size: 11.5px; }

@media (max-width: 520px) {
  .dbq-about-star { flex-direction: column; align-items: stretch; }
  .dbq-about-star-button { justify-content: center; }
  .dbq-about-group { flex-direction: column; align-items: center; }
  .dbq-about-group-copy { order: 2; }
  .dbq-about-qr { order: 1; }
}
`
