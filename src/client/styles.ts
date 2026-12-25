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
 *
 * Text colour adapts to the panel behind it: `theme.ts` measures the effective
 * background luminance and tags the root `data-dbq-theme`, and the light
 * override layer at the bottom of this file repaints every text, surface and
 * border role for a light host. The dark palette below is the shipped default
 * and the fallback when no host theme is detected (WCAG AA >= 4.5:1 both ways).
 *
 * Visual hierarchy: one soft surface for the card, one raised panel per quota
 * window, a hairline between sections, and exactly one loud element per row
 * (the "what is left" figure). Numbers use tabular figures so a countdown
 * ticking every second does not make the line jitter.
 *
 * @module dsh-connect-doubao-plus/client-styles
 */
export const DOUBAO_CARD_CSS = `
.dbq-card {
  /* Host design tokens. The settings panel and the marketplace card are styled
     with these, so reading them keeps this card visually identical to its
     surroundings and makes it follow the host theme (light or dark) for free.
     Every fallback is the shipped dark value, so a host without the tokens
     renders exactly as before. */
  --dbq-text: var(--dsw-alias-label-primary, #e8eaed);
  --dbq-text-2: var(--dsw-alias-label-secondary, #9aa0a6);
  --dbq-text-3: var(--dsw-alias-label-tertiary, #8b929b);
  --dbq-surface: var(--dsw-alias-bg-layer-2, #161a20);
  --dbq-surface-2: var(--dsw-alias-bg-layer-3, #13161b);
  --dbq-surface-tile: var(--dsw-alias-bg-module-platform, rgba(255, 255, 255, .05));
  --dbq-line: var(--dsw-alias-border-l2, rgba(255, 255, 255, .10));
  --dbq-line-soft: var(--dsw-alias-border-l1, rgba(255, 255, 255, .07));
  --dbq-line-strong: var(--dsw-alias-border-l4, rgba(255, 255, 255, .20));
  --dbq-hover: var(--dsw-alias-interactive-bg-hover, rgba(255, 255, 255, .08));
  --dbq-accent: var(--dsw-alias-state-business-primary, #4a9eff);
  --dbq-ok: var(--dsw-alias-state-success-primary, #3fb950);
  --dbq-warn: var(--dsw-alias-state-warn-primary, #f5a623);
  --dbq-bad: var(--dsw-alias-state-error-primary, #e5534b);
  --dbq-radius: var(--dsw-radius-md, 12px);
  --dbq-radius-sm: var(--dsw-radius-sm, 8px);
  --dbq-radius-lg: var(--dsw-radius-lg, 16px);
  display: flex; flex-direction: column; gap: 16px; padding: 16px 18px;
  border: 1px solid var(--dbq-line); border-radius: var(--dbq-radius-lg); color: var(--dbq-text);
  /* Transparent liquid glass whose tint comes from the host tokens, so the
     same rule reads as glass on a dark host and on a light one. */
  background:
    radial-gradient(120% 150% at 0% 0%, color-mix(in srgb, var(--dbq-accent) 12%, transparent), transparent 58%),
    radial-gradient(90% 80% at 100% 0%, color-mix(in srgb, var(--dbq-text) 6%, transparent), transparent 55%),
    linear-gradient(160deg, color-mix(in srgb, var(--dbq-surface) 82%, transparent) 0%, color-mix(in srgb, var(--dbq-surface) 62%, transparent) 45%, color-mix(in srgb, var(--dbq-surface-2) 78%, transparent) 100%);
  -webkit-backdrop-filter: blur(26px) saturate(170%);
  backdrop-filter: blur(26px) saturate(170%);
  box-shadow: inset 0 1px 0 color-mix(in srgb, var(--dbq-text) 14%, transparent),
    inset 0 -1px 0 color-mix(in srgb, var(--dbq-text) 4%, transparent),
    0 18px 42px -18px color-mix(in srgb, var(--dbq-text) 45%, transparent);
  font-size: 13px; line-height: 1.55; font-variant-numeric: tabular-nums; }

.dbq-head { display: flex; align-items: baseline; justify-content: space-between;
  gap: 12px; padding-bottom: 2px; }
.dbq-title { font-weight: 600; font-size: 15px; letter-spacing: .01em; }
.dbq-sub { color: var(--dbq-text-2); font-size: 12px; }

.dbq-section { display: flex; flex-direction: column; gap: 10px; }
/* The overview page keeps the card's own rhythm; it is a panel, not a box. */
.dbq-overview { display: flex; flex-direction: column; gap: 16px; }
/* Hairline instead of a box per section: five bordered boxes read as a form,
   one card with dividers reads as a panel. */
.dbq-section + .dbq-section { padding-top: 16px; border-top: 1px solid rgba(255, 255, 255, .09); }
.dbq-section-title { font-weight: 600; font-size: 12px; letter-spacing: .05em;
  color: var(--dbq-text-2); display: flex; align-items: center; justify-content: space-between; gap: 8px; }
/* Counts and the plan name double as a pill, so they stop competing with the
   section label for the same visual weight. */
.dbq-count { color: var(--dbq-text-2); font-size: 11px; font-weight: 500; letter-spacing: 0;
  background: rgba(255, 255, 255, .07); border: 1px solid rgba(255, 255, 255, .13);
  border-radius: 999px; padding: 1px 8px;
  -webkit-backdrop-filter: blur(12px); backdrop-filter: blur(12px); }
.dbq-note { color: var(--dbq-text-2); font-size: 12px; }

/* One raised panel per window: the row is the unit of the quota area, so it
   carries the surface instead of sitting bare on the card. */
.dbq-row { display: flex; flex-direction: column; gap: 8px; padding: 10px 12px;
  background: rgba(255, 255, 255, .045); border: 1px solid rgba(255, 255, 255, .10);
  border-radius: var(--dbq-radius); box-shadow: inset 0 1px 0 rgba(255, 255, 255, .07);
  -webkit-backdrop-filter: blur(18px) saturate(150%);
  backdrop-filter: blur(18px) saturate(150%);
  transition: border-color .15s ease, background .15s ease; }
.dbq-row:hover { border-color: rgba(255, 255, 255, .18); background: rgba(255, 255, 255, .075); }
.dbq-row-head { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; }
.dbq-label { font-weight: 500; font-size: 12.5px; color: var(--dbq-text); }
/* The loud element of the row: what is left, at a size the eye lands on first. */
.dbq-figure { font-size: 14px; font-weight: 600; color: var(--dbq-text); white-space: nowrap; }
.dbq-figure-sub { color: var(--dbq-text-2); font-size: 12px; font-weight: 400; }
.dbq-row-foot { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.dbq-meta { color: var(--dbq-text-2); font-size: 11.5px; white-space: nowrap; }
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
.dbq-dot { width: 8px; height: 8px; border-radius: 999px; flex: none; background: var(--dbq-accent);
  box-shadow: 0 0 0 3px rgba(74, 158, 255, .18); }
.dbq-dot.dbq-warn { background: var(--dbq-warn); box-shadow: 0 0 0 3px rgba(245, 166, 35, .18); }
.dbq-dot.dbq-bad { background: var(--dbq-bad); box-shadow: 0 0 0 3px rgba(229, 83, 75, .2); }
.dbq-state-text { color: var(--dbq-text); }
.dbq-profile { color: var(--dbq-text-3); font-size: 11.5px; word-break: break-all; }

.dbq-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.dbq-btn { appearance: none; border: 1px solid rgba(255, 255, 255, .15);
  background: rgba(255, 255, 255, .07); color: var(--dbq-text);
  border-radius: var(--dbq-radius-sm); padding: 6px 11px; font-size: 12px; font-weight: 500; cursor: pointer;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .09);
  -webkit-backdrop-filter: blur(14px); backdrop-filter: blur(14px);
  transition: background .15s ease, border-color .15s ease, transform .06s ease; }
.dbq-btn:hover:not(:disabled) { background: rgba(255, 255, 255, .13); border-color: rgba(255, 255, 255, .24); }
.dbq-btn:active:not(:disabled) { transform: translateY(1px); }
.dbq-btn:focus-visible { outline: 2px solid #60a5fa; outline-offset: 2px; }
.dbq-btn:disabled { opacity: .45; cursor: not-allowed; }
.dbq-btn.dbq-primary { border-color: #3b82f6; background: #2563eb; color: #fff; }
.dbq-btn.dbq-primary:hover:not(:disabled) { background: #2f6ff0; border-color: #60a5fa; }
.dbq-btn.dbq-dirty { border-color: var(--dbq-warn); background: #3a2c15; color: #ffd79a; }
.dbq-dirty-flag { color: var(--dbq-warn); font-size: 12px; }

.dbq-models { display: flex; flex-direction: column; gap: 6px; }
.dbq-model { display: flex; align-items: flex-start; gap: 9px; padding: 7px 10px; cursor: pointer;
  border: 1px solid rgba(255, 255, 255, .09); border-radius: 9px;
  background: rgba(255, 255, 255, .04);
  -webkit-backdrop-filter: blur(14px); backdrop-filter: blur(14px);
  transition: background .15s ease, border-color .15s ease; }
.dbq-model:hover { background: rgba(255, 255, 255, .08); border-color: rgba(255, 255, 255, .17); }
.dbq-model input[type=checkbox] { margin: 2px 0 0; flex: none; accent-color: var(--dbq-accent); }
.dbq-model-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dbq-model-name { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.dbq-badge { font-size: 11px; color: var(--dbq-text-2); background: rgba(255, 255, 255, .07);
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
.dbq-level { font-size: 11px; color: var(--dbq-text-2); border: 1px solid rgba(255, 255, 255, .13);
  border-radius: 6px; padding: 0 5px; }
.dbq-level-unverified { color: var(--dbq-text-3); border-style: dotted; }
.dbq-model-desc { color: var(--dbq-text-2); font-size: 11px; }
.dbq-saved { color: #7fd18a; font-size: 12px; }
.dbq-error { color: #ff9d99; font-size: 12px; }
.dbq-install-hint { display: flex; flex-direction: column; gap: 4px; }
.dbq-install-cmd { margin: 0; padding: 8px 10px; background: rgba(0, 0, 0, .22);
  border: 1px solid rgba(255, 255, 255, .10); border-radius: 7px; color: var(--dbq-text);
  font-size: 11.5px; line-height: 1.5; white-space: pre-wrap; word-break: break-word; }
.dbq-qr { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; }
.dbq-progress { display: flex; flex-direction: column; gap: 2px; padding: 8px 10px;
  background: rgba(255, 255, 255, .05); border: 1px solid rgba(255, 255, 255, .10);
  border-radius: 7px; color: var(--dbq-text-2); font-size: 11.5px; font-variant-numeric: tabular-nums; }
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
  color: var(--dsw-alias-label-tertiary, var(--dbq-text-2));
}
.dbq-host-badge[data-tone="solid"] {
  background: var(--dsw-alias-label-primary, var(--dbq-text));
  color: var(--dsw-alias-bg-layer-3, #181a1f);
}
.dbq-host-badge[data-tone="neutral"] {
  background: var(--dsw-alias-bg-module-platform, rgba(128, 128, 128, 0.14));
  color: var(--dsw-alias-label-secondary, var(--dbq-text-2));
}
.dbq-host-badge[data-tone="quiet"] {
  color: var(--dsw-alias-label-tertiary, var(--dbq-text-2));
}
.dbq-host-badge[data-tone="success"] {
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, var(--dbq-ok)) 10%, transparent);
  color: var(--dsw-alias-state-success-primary, var(--dbq-ok));
}
.dbq-host-badge[data-tone="info"] {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--dbq-accent)) 10%, transparent);
  color: var(--dsw-alias-state-business-primary, var(--dbq-accent));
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
  color: var(--dsw-alias-label-secondary, var(--dbq-text-2));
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
    color: var(--dsw-alias-label-primary, var(--dbq-text));
  }
}
.dbq-rate-trigger-open {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.14));
  color: var(--dsw-alias-label-primary, var(--dbq-text));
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
  background: var(--dsw-alias-bg-layer-3, var(--dbq-surface));
  color: var(--dsw-alias-label-primary, var(--dbq-text));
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
  color: var(--dsw-alias-label-secondary, var(--dbq-text-2));
  font-size: 11px;
  cursor: pointer;
}
.dbq-rate-popover-refresh:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.14));
  color: var(--dsw-alias-label-primary, var(--dbq-text));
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
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--dbq-accent)) 14%, transparent);
  color: var(--dsw-alias-state-business-primary, var(--dbq-accent));
}
.dbq-rate-popover-missing,
.dbq-rate-popover-empty {
  color: var(--dsw-alias-label-tertiary, var(--dbq-text-2));
}
.dbq-rate-popover-note {
  font-size: 11px;
  line-height: 1.4;
  color: var(--dsw-alias-label-tertiary, var(--dbq-text-2));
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
  border-color: var(--dsw-alias-state-business-primary, var(--dbq-accent));
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--dbq-accent)) 6%, transparent);
}
.dbq-account-main { min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.dbq-account-name { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; min-width: 0; }
.dbq-account-label { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dbq-account-nick { font-size: 11px; color: var(--dsw-alias-label-tertiary, var(--dbq-text-2)); }
.dbq-account-meta { display: flex; flex-wrap: wrap; gap: 10px; font-size: 12px; color: var(--dsw-alias-label-secondary, var(--dbq-text-2)); }
.dbq-account-actions { display: flex; align-items: flex-start; gap: 4px; flex-wrap: wrap; justify-content: flex-end; }
.dbq-account-pool { grid-column: 1 / -1; display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--dsw-alias-label-secondary, var(--dbq-text-2)); }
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
.dbq-badge-warn { color: var(--dbq-warn); border-color: rgba(245, 166, 35, .35); }
.dbq-dot-ok { background: var(--dbq-ok); box-shadow: 0 0 0 3px rgba(63, 185, 80, .16); }
.dbq-dot-bad { background: var(--dbq-bad); box-shadow: 0 0 0 3px rgba(229, 83, 75, .2); }
.dbq-dot-warn { background: var(--dbq-warn); box-shadow: 0 0 0 3px rgba(245, 166, 35, .18); }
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
.dbq-activity-time { font-size: 11px; color: var(--dsw-alias-label-tertiary, var(--dbq-text-2)); font-variant-numeric: tabular-nums; }
.dbq-activity-body { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.dbq-activity-title { display: flex; align-items: center; gap: 6px; font-size: 13px; }
.dbq-activity-detail { font-size: 12px; color: var(--dsw-alias-label-secondary, var(--dbq-text-2)); overflow-wrap: anywhere; }
.dbq-activity-suggestion { font-size: 11px; color: var(--dbq-warn); overflow-wrap: anywhere; }
.dbq-activity-account { font-size: 11px; color: var(--dsw-alias-label-tertiary, var(--dbq-text-2)); max-width: 110px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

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
  color: var(--dsw-alias-label-secondary, var(--dbq-text-2));
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
}
.dbq-account-chip:hover,
.dbq-account-chip-open {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, .16));
  color: var(--dsw-alias-label-primary, var(--dbq-text));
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
  background: var(--dsw-alias-bg-layer-3, var(--dbq-surface));
  color: var(--dsw-alias-label-primary, var(--dbq-text));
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
.dbq-account-popover-value { font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-secondary, var(--dbq-text-2)); }

/* ---- tabs: one page at a time, so the panel stops being a 5-screen scroll ---- */
/* Underlined tabs, not a segmented control: two words do not need equal halves,
   and a full-width pill row made the single unselected word float in the middle
   of an empty track. The underline is also the strongest "you are here" cue on a
   dark surface, where a filled pill only differs from the track by a few points. */
.dbq-tabs { display: flex; gap: 18px; padding: 0; border: 0;
  border-bottom: 1px solid rgba(255, 255, 255, .09); background: transparent; }
.dbq-tab { position: relative; flex: 0 0 auto; padding: 0 2px 9px; border: 0;
  background: transparent; color: var(--dbq-text-3); font: inherit; font-size: 12.5px;
  font-weight: 500; letter-spacing: .01em; cursor: pointer; white-space: nowrap;
  transition: color .15s ease; }
.dbq-tab:hover { color: var(--dbq-text); }
.dbq-tab[aria-selected='true'] { color: var(--dbq-text); font-weight: 600; }
/* The 2px bar sits ON the hairline, so the selected tab looks connected to the
   panel below it rather than merely highlighted. */
.dbq-tab[aria-selected='true']::after { content: ''; position: absolute;
  left: 0; right: 0; bottom: -1px; height: 2px; border-radius: 2px 2px 0 0;
  background: linear-gradient(90deg, var(--dbq-accent), #6fb6ff); }
.dbq-tab:focus-visible { outline: 2px solid var(--dbq-accent); outline-offset: 3px; }

/* ---- About ---- */
.dbq-about { display: flex; flex-direction: column; gap: 16px; }
.dbq-about-hero { display: flex; align-items: center; gap: 12px; }
.dbq-about-mark { display: grid; place-items: center; width: 44px; height: 44px;
  flex: 0 0 auto; border-radius: var(--dbq-radius); font-size: 20px; font-weight: 600;
  color: #f4f8ff; background: linear-gradient(150deg, #3f8cff 0%, #2a5fd0 100%);
  box-shadow: 0 6px 16px -8px rgba(63, 140, 255, .9); }
.dbq-about-lead { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dbq-about-name { font-size: 15px; font-weight: 600; }
.dbq-about-tagline { color: var(--dbq-text-2); font-size: 12px; }
.dbq-about-intro { margin: 0; color: var(--dbq-text-2); font-size: 12.5px; line-height: 1.65; }
.dbq-about-features { display: flex; flex-direction: column; gap: 7px; margin: 0;
  padding: 0; list-style: none; }
.dbq-about-feature { display: flex; align-items: flex-start; gap: 8px;
  color: var(--dbq-text-2); font-size: 12.5px; line-height: 1.55; }
.dbq-about-dot { flex: 0 0 auto; width: 5px; height: 5px; margin-top: 7px;
  border-radius: 50%; background: var(--dbq-accent); }

.dbq-about-star { display: flex; align-items: center; justify-content: space-between;
  gap: 12px; padding: 12px 14px; border-radius: var(--dbq-radius);
  border: 1px solid rgba(74, 158, 255, .28);
  background: linear-gradient(140deg, rgba(74, 158, 255, .14), rgba(74, 158, 255, .04)); }
.dbq-about-star-copy { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.dbq-about-star-title { font-size: 13px; font-weight: 600; color: var(--dbq-text); }
.dbq-about-star-body { color: var(--dbq-text-2); font-size: 12px; line-height: 1.5; }
.dbq-about-star-button { flex: 0 0 auto; display: inline-flex; align-items: center; gap: 6px;
  padding: 7px 13px; border-radius: var(--dbq-radius-sm); font-size: 12.5px; font-weight: 600;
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
.dbq-about-link:hover { color: var(--dbq-text); border-color: rgba(255, 255, 255, .22); }

/* Stretch plus space-between around a fixed-size QR: the copy column fills the
   row instead of ending in a band of empty card below the shorter side. */
.dbq-about-group { display: flex; align-items: stretch; justify-content: space-between;
  gap: 18px; padding: 15px 16px; border-radius: var(--dbq-radius);
  background: rgba(255, 255, 255, .05); border: 1px solid rgba(255, 255, 255, .11);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .08);
  -webkit-backdrop-filter: blur(18px); backdrop-filter: blur(18px); }
/* Centred, not spread: space-between pushed the title and the number to the
   row's edges, which read as three unrelated blocks instead of one paragraph. */
.dbq-about-group-copy { display: flex; flex-direction: column; gap: 9px;
  min-width: 0; flex: 1 1 auto; justify-content: center; }
.dbq-about-group-title { font-size: 13px; font-weight: 600; }
.dbq-about-group-body { margin: 0; color: var(--dbq-text-2); font-size: 12px; line-height: 1.6; }
.dbq-about-group-number { display: flex; align-items: center; flex-wrap: wrap; gap: 7px; }
.dbq-about-group-label { color: var(--dbq-text-3); font-size: 11.5px; }
.dbq-about-group-value { padding: 1px 7px; border-radius: 6px; font-size: 12.5px;
  font-weight: 600; letter-spacing: .02em; color: var(--dbq-text); background: rgba(255, 255, 255, .08);
  border: 1px solid rgba(255, 255, 255, .14); text-decoration: none;
  transition: color .15s ease, border-color .15s ease; }
.dbq-about-group-value:hover { color: #fff; border-color: #3a6ea5; }
/* The primary way in: the QR needs a phone, this works with one click. */
.dbq-about-group-join { align-self: flex-start; margin-top: 2px; padding: 5px 13px; border-radius: 7px;
  font-size: 12px; font-weight: 600; color: #0d1117; text-decoration: none;
  background: linear-gradient(180deg, #6fb6ff 0%, var(--dbq-accent) 100%);
  transition: filter .15s ease; }
.dbq-about-group-join:hover { filter: brightness(1.08); }
.dbq-about-copy { padding: 3px 9px; border-radius: 6px; cursor: pointer;
  font: inherit; font-size: 11.5px; color: #b6c8dc; background: rgba(255, 255, 255, .07);
  border: 1px solid rgba(255, 255, 255, .13); transition: color .15s ease, border-color .15s ease; }
.dbq-about-copy:hover { color: var(--dbq-text); border-color: #33404f; }
/* align-self: flex-start keeps the QR square while the copy column stretches;
   a stretched QR would render at the row's height and stop being square. */
.dbq-about-qr { flex: 0 0 auto; align-self: flex-start; display: grid; place-items: center;
  padding: 7px; border-radius: var(--dbq-radius); background: #fff;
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
  color: var(--dbq-text-3); font-size: 11.5px; }
.dbq-about-version, .dbq-about-license { padding: 1px 7px; border-radius: 999px;
  background: rgba(255, 255, 255, .06); border: 1px solid rgba(255, 255, 255, .11); }
.dbq-about-credit { color: var(--dbq-text-3); font-size: 11.5px; }

@media (max-width: 520px) {
  .dbq-about-star { flex-direction: column; align-items: stretch; }
  .dbq-about-star-button { justify-content: center; }
  .dbq-about-group { flex-direction: column; align-items: center; }
  .dbq-about-group-copy { order: 2; }
  .dbq-about-qr { order: 1; }
}

/* ---- light-host adaptation ----
   theme.ts measures the panel background behind the card and tags the root
   with data-dbq-theme. Everything below repaints the text, surface and border
   roles for a light panel; the dark values above stay as the shipped default.
   Contrast is kept at WCAG AA (>= 4.5:1) against the light glass. */
.dbq-card[data-dbq-theme='light'] {
  color: #14181f;
  background:
    radial-gradient(120% 150% at 0% 0%, rgba(37, 99, 235, .10), transparent 58%),
    radial-gradient(90% 80% at 100% 0%, rgba(255, 255, 255, .55), transparent 55%),
    linear-gradient(160deg, rgba(255, 255, 255, .72) 0%, rgba(255, 255, 255, .48) 45%, rgba(148, 163, 184, .18) 100%);
  border-color: rgba(15, 23, 42, .16);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .85),
    inset 0 -1px 0 rgba(15, 23, 42, .05),
    0 18px 42px -20px rgba(15, 23, 42, .35);
}
.dbq-card[data-dbq-theme='light'] .dbq-title { color: #0b1220; }
.dbq-card[data-dbq-theme='light'] .dbq-sub,
.dbq-card[data-dbq-theme='light'] .dbq-note,
.dbq-card[data-dbq-theme='light'] .dbq-meta,
.dbq-card[data-dbq-theme='light'] .dbq-figure-sub,
.dbq-card[data-dbq-theme='light'] .dbq-model-desc,
.dbq-card[data-dbq-theme='light'] .dbq-profile,
.dbq-card[data-dbq-theme='light'] .dbq-about-tagline,
.dbq-card[data-dbq-theme='light'] .dbq-about-intro,
.dbq-card[data-dbq-theme='light'] .dbq-about-feature,
.dbq-card[data-dbq-theme='light'] .dbq-about-group-body,
.dbq-card[data-dbq-theme='light'] .dbq-about-credit,
.dbq-card[data-dbq-theme='light'] .dbq-about-footer,
.dbq-card[data-dbq-theme='light'] .dbq-progress { color: #46536b; }
.dbq-card[data-dbq-theme='light'] .dbq-label,
.dbq-card[data-dbq-theme='light'] .dbq-state-text,
.dbq-card[data-dbq-theme='light'] .dbq-figure,
.dbq-card[data-dbq-theme='light'] .dbq-model-name,
.dbq-card[data-dbq-theme='light'] .dbq-tab:hover,
.dbq-card[data-dbq-theme='light'] .dbq-about-name,
.dbq-card[data-dbq-theme='light'] .dbq-about-group-title,
.dbq-card[data-dbq-theme='light'] .dbq-account-label { color: #101828; }
.dbq-card[data-dbq-theme='light'] .dbq-tab[aria-selected='true'] { color: #0b1220; }
.dbq-card[data-dbq-theme='light'] .dbq-section + .dbq-section { border-top-color: rgba(15, 23, 42, .12); }
.dbq-card[data-dbq-theme='light'] .dbq-tabs { border-bottom-color: rgba(15, 23, 42, .14); }
.dbq-card[data-dbq-theme='light'] .dbq-tab { color: #5a6a85; }
.dbq-card[data-dbq-theme='light'] .dbq-section-title { color: #334155; }
.dbq-card[data-dbq-theme='light'] .dbq-count,
.dbq-card[data-dbq-theme='light'] .dbq-badge,
.dbq-card[data-dbq-theme='light'] .dbq-level,
.dbq-card[data-dbq-theme='light'] .dbq-about-version,
.dbq-card[data-dbq-theme='light'] .dbq-about-license {
  color: #334155; background: rgba(15, 23, 42, .06); border-color: rgba(15, 23, 42, .16);
}
.dbq-card[data-dbq-theme='light'] .dbq-row,
.dbq-card[data-dbq-theme='light'] .dbq-model,
.dbq-card[data-dbq-theme='light'] .dbq-about-group {
  background: rgba(255, 255, 255, .62); border-color: rgba(15, 23, 42, .12);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .9);
}
.dbq-card[data-dbq-theme='light'] .dbq-row:hover,
.dbq-card[data-dbq-theme='light'] .dbq-model:hover {
  background: rgba(255, 255, 255, .82); border-color: rgba(15, 23, 42, .22);
}
.dbq-card[data-dbq-theme='light'] .dbq-bar { background: rgba(15, 23, 42, .10);
  box-shadow: inset 0 0 0 1px rgba(15, 23, 42, .10); }
.dbq-card[data-dbq-theme='light'] .dbq-btn {
  color: #101828; background: rgba(255, 255, 255, .78); border-color: rgba(15, 23, 42, .20);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .95);
}
.dbq-card[data-dbq-theme='light'] .dbq-btn:hover:not(:disabled) {
  background: rgba(255, 255, 255, .96); border-color: rgba(15, 23, 42, .32);
}
.dbq-card[data-dbq-theme='light'] .dbq-btn.dbq-primary { color: #fff; background: #2563eb; border-color: #1d4ed8; }
.dbq-card[data-dbq-theme='light'] .dbq-btn.dbq-dirty { color: #7c4a03; background: rgba(245, 166, 35, .18); border-color: rgba(180, 120, 10, .45); }
.dbq-card[data-dbq-theme='light'] .dbq-error { color: #b42318; }
.dbq-card[data-dbq-theme='light'] .dbq-saved { color: #177245; }
.dbq-card[data-dbq-theme='light'] .dbq-install-cmd { color: #1f2937; background: rgba(15, 23, 42, .05); border-color: rgba(15, 23, 42, .14); }
.dbq-card[data-dbq-theme='light'] .dbq-rate { color: #8a5a00; background: rgba(245, 166, 35, .16); border-color: rgba(180, 120, 10, .35); }
.dbq-card[data-dbq-theme='light'] .dbq-rate-promo { color: #b42318; }
.dbq-card[data-dbq-theme='light'] .dbq-about-link { color: #1d4ed8; background: rgba(255, 255, 255, .7); border-color: rgba(15, 23, 42, .16); }
.dbq-card[data-dbq-theme='light'] .dbq-about-link:hover { color: #1e3a8a; border-color: rgba(15, 23, 42, .3); }
.dbq-card[data-dbq-theme='light'] .dbq-about-copy { color: #334155; background: rgba(255, 255, 255, .75); border-color: rgba(15, 23, 42, .18); }
.dbq-card[data-dbq-theme='light'] .dbq-about-group-value { color: #1e3a8a; background: rgba(255, 255, 255, .8); border-color: rgba(15, 23, 42, .18); }
.dbq-card[data-dbq-theme='light'] .dbq-about-group-label { color: #5a6a85; }
.dbq-card[data-dbq-theme='light'] .dbq-about-star { border-color: rgba(37, 99, 235, .3);
  background: linear-gradient(140deg, rgba(37, 99, 235, .10), rgba(37, 99, 235, .03)); }
.dbq-card[data-dbq-theme='light'] .dbq-about-star-title { color: #0b1220; }
.dbq-card[data-dbq-theme='light'] .dbq-about-star-body { color: #46536b; }
.dbq-card[data-dbq-theme='light'] .dbq-account-row { border-color: rgba(15, 23, 42, .16); }
.dbq-card[data-dbq-theme='light'] .dbq-account-meta,
.dbq-card[data-dbq-theme='light'] .dbq-account-nick,
.dbq-card[data-dbq-theme='light'] .dbq-account-pool,
.dbq-card[data-dbq-theme='light'] .dbq-account-auto { color: #46536b; }
.dbq-card[data-dbq-theme='light'] .dbq-activity-detail,
.dbq-card[data-dbq-theme='light'] .dbq-activity-time,
.dbq-card[data-dbq-theme='light'] .dbq-activity-account { color: #5a6a85; }
.dbq-card[data-dbq-theme='light'] .dbq-activity-row { border-bottom-color: rgba(15, 23, 42, .12); }
.dbq-card[data-dbq-theme='light'] .dbq-dirty-flag { color: #b45309; }

`
