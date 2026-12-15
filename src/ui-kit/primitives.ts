import { html, nothing, type TemplateResult } from "lit";
import { icon } from "./icon";
import { roving } from "./roving";

export function boldStable(text: string): TemplateResult {
  return html`<span class="bold-stable" data-text=${text}><span>${text}</span></span>`;
}

export interface PillSpec {
  label: string;
  color: string;
  dot?: boolean;
}

export function renderPill({ label, color, dot }: PillSpec): TemplateResult {
  return html`<span class="gh-label" style=${`--c:${color}`}>${dot ? html`<span class="dot"></span>` : nothing}<span class="lbl">${label}</span></span>`;
}

export interface PillPickerOption extends PillSpec {
  value: string;
}

export function renderPillPicker(opts: {
  options: readonly PillPickerOption[];
  selected: ReadonlySet<string>;
  onToggle: (value: string) => void;
  ariaLabel?: string;
}): TemplateResult | typeof nothing {
  if (opts.options.length === 0) return nothing;
  return html`
    <div class="pill-picker" role="group" aria-label=${opts.ariaLabel ?? nothing} ${roving("button")}>
      ${opts.options.map((opt) => {
        const isSelected = opts.selected.has(opt.value);
        return html`
          <button
            type="button"
            class="gh-label"
            data-sfx=${isSelected ? "toggle_off" : "toggle_on"}
            style=${`--c:${opt.color}`}
            aria-pressed=${String(isSelected)}
            @click=${() => opts.onToggle(opt.value)}
          >
            ${opt.dot ? html`<span class="dot"></span>` : nothing}${boldStable(opt.label)}
          </button>
        `;
      })}
    </div>
  `;
}

export function renderFlash(opts: {
  tone?: "attention" | "danger";
  role?: "alert" | "status";
  title: unknown;
  body?: unknown;
  actions?: unknown;
}): TemplateResult {
  return html`
    <div class=${opts.tone === "danger" ? "flash flash-danger" : "flash"} role=${opts.role ?? "alert"}>
      <div class="flash-head">${icon("alert")}<span>${opts.title}</span></div>
      ${opts.body ?? nothing} ${opts.actions ? html`<div class="flash-actions">${opts.actions}</div>` : nothing}
    </div>
  `;
}

export function renderKvTable(rows: ReadonlyArray<readonly [string, unknown]>, tableClass = ""): TemplateResult {
  return html`
    <div class="kv-card">
      <table class=${tableClass || nothing}>
        ${rows.map(
          ([k, v]) => html`
            <tr>
              <th>${k}</th>
              <td>${v}</td>
            </tr>
          `,
        )}
      </table>
    </div>
  `;
}

export interface ConfirmBoxOptions {
  message: unknown;
  danger?: boolean;
  busy?: boolean;
  confirmLabel: string;
  busyLabel?: string;
  className?: string;
  confirmPhrase?: string;
  typedValue?: string;
  onType?: (val: string) => void;
  onConfirm: () => void;
  onCancel: () => void;
}

export function renderConfirmBox(opts: ConfirmBoxOptions): TemplateResult {
  const needsPhrase = Boolean(opts.confirmPhrase);
  const ready = !needsPhrase || (opts.typedValue ?? "").trim().toLowerCase() === opts.confirmPhrase!.toLowerCase();
  const btnCls = opts.danger ? "btn btn-danger" : "btn btn-primary";
  const label = opts.busy ? (opts.busyLabel ?? "Working…") : opts.confirmLabel;

  const cancelBtn = html` <button type="button" class="btn" data-sfx="close" ?disabled=${opts.busy} @click=${opts.onCancel}>Cancel</button> `;

  return html`
    <div class=${`confirm-box${opts.danger ? " is-danger" : ""}${opts.className ? ` ${opts.className}` : ""}`}>
      <div>${opts.message}</div>
      <div class="confirm-row">
        ${
          needsPhrase
            ? html`
                <input
                  type="text"
                  class="confirm-phrase"
                  autocomplete="off"
                  autocorrect="off"
                  autocapitalize="off"
                  spellcheck="false"
                  data-1p-ignore
                  data-bwignore
                  data-lpignore="true"
                  data-form-type="other"
                  placeholder=${`Type ${opts.confirmPhrase}`}
                  .value=${opts.typedValue ?? ""}
                  @input=${(e: InputEvent) => opts.onType?.((e.currentTarget as HTMLInputElement).value)}
                  @keydown=${(e: KeyboardEvent) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      if (ready && !opts.busy) opts.onConfirm();
                    }
                  }}
                />
              `
            : nothing
        }
        <button type="button" class=${btnCls} ?disabled=${opts.busy || !ready} @click=${opts.onConfirm}>${label}</button>
        ${cancelBtn}
      </div>
    </div>
  `;
}
