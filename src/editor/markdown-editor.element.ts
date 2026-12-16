import type { KnowledgeItem } from "../domain/item";
import type { MediaUrlResolver } from "../media/resolver";
import { BaseElement } from "../ui-kit";
import type { MarkdownEditorHandle } from "./markdown-editor";

export class UpMarkdownEditorElement extends BaseElement {
  static observedAttributes = ["disabled"];

  private handle: MarkdownEditorHandle | null = null;
  private stubEl: HTMLTextAreaElement | null = null;
  private mountRequested = false;
  private mountSeq = 0;
  private _value = "";
  private _placeholder = "";
  private _mediaResolver: MediaUrlResolver | null = null;

  searchItems: (query: string) => Promise<KnowledgeItem[]> = async () => [];
  onAttachImage: (file: File) => Promise<string | null> = async () => null;

  get mediaResolver(): MediaUrlResolver | null {
    return this._mediaResolver;
  }

  set mediaResolver(next: MediaUrlResolver | null) {
    this._mediaResolver = next;
    if (next && this.isConnected && !this.handle && (!this.hasAttribute("lazy") || this.mountRequested)) this.tryMount();
  }

  get value(): string {
    return this._value;
  }

  set value(next: string) {
    const str = next ?? "";
    if (str === this._value) return;
    this._value = str;
    if (this.stubEl && this.stubEl.value !== str) this.stubEl.value = str;
    this.handle?.setValue(str);
  }

  get placeholder(): string {
    return this._placeholder || this.getAttribute("placeholder") || "Description...";
  }

  set placeholder(next: string) {
    this._placeholder = next || "";
    if (this.stubEl) this.stubEl.placeholder = this.placeholder;
  }

  get disabled(): boolean {
    return this.hasAttribute("disabled");
  }

  set disabled(val: boolean) {
    this.toggleAttribute("disabled", Boolean(val));
  }

  override focus(): void {
    if (this.handle) return this.handle.focus();
    this.stubEl?.focus();
    if (!this.mountRequested) this.tryMount();
  }

  reset(next?: string): void {
    if (next !== undefined) this._value = next;
    if (this.stubEl) this.stubEl.value = this._value;
    this.handle?.reset(this._value);
  }

  attributeChangedCallback(name: string): void {
    if (name !== "disabled") return;
    if (this.stubEl) this.stubEl.disabled = this.disabled;
    this.handle?.setDisabled(this.disabled);
  }

  connectedCallback(): void {
    if (this.hasAttribute("lazy") && !this.handle) this.ensureStub();
    else this.tryMount();
  }

  private ensureStub(): void {
    if (this.stubEl || this.handle) return;
    const ta = document.createElement("textarea");
    ta.className = "cm-stub";
    ta.placeholder = this.placeholder;
    ta.value = this._value;
    ta.disabled = this.disabled;
    const upgrade = () => {
      if (!this.handle && !this.mountRequested) this.tryMount();
    };
    ta.addEventListener("focus", upgrade);
    ta.addEventListener("pointerdown", upgrade);
    ta.addEventListener("input", () => {
      this._value = ta.value;
      this.dispatchEvent(new CustomEvent<string>("value-change", { detail: ta.value, bubbles: true }));
      upgrade();
    });
    ta.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        this.dispatchEvent(new CustomEvent("editor-submit", { bubbles: true }));
      }
    });
    this.stubEl = ta;
    this.appendChild(ta);
  }

  private tryMount(): void {
    this.mountRequested = true;
    const seq = ++this.mountSeq;
    void import("./markdown-editor").then(({ mountMarkdownEditor }) => {
      if (seq !== this.mountSeq || !this.isConnected || !this._mediaResolver) return;
      const stub = this.stubEl;
      const hadFocus = Boolean(stub && document.activeElement === stub);
      const len = this._value.length;
      const initialSelection =
        hadFocus && stub ? { anchor: Math.min(stub.selectionStart ?? len, len), head: Math.min(stub.selectionEnd ?? len, len) } : undefined;
      this.handle?.destroy();
      this.handle = mountMarkdownEditor(this, {
        initialValue: this._value,
        initialSelection,
        placeholderText: this.placeholder,
        disabled: this.disabled,
        searchItems: (q) => this.searchItems(q),
        mediaResolver: this._mediaResolver,
        onAttachImage: (file) => this.onAttachImage(file),
        onChange: (next) => {
          this._value = next;
          this.dispatchEvent(new CustomEvent<string>("value-change", { detail: next, bubbles: true }));
        },
        onSubmit: () => this.dispatchEvent(new CustomEvent("editor-submit", { bubbles: true })),
      });
      if (hadFocus) this.handle.focus();
      stub?.remove();
      this.stubEl = null;
    });
  }

  disconnectedCallback(): void {
    this.mountSeq += 1;
    this.mountRequested = false;
    this.stubEl?.remove();
    this.stubEl = null;
    this.handle?.destroy();
    this.handle = null;
  }
}

if (typeof customElements !== "undefined" && !customElements.get("up-markdown-editor")) {
  customElements.define("up-markdown-editor", UpMarkdownEditorElement);
}
