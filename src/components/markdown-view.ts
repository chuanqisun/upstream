import { html, nothing, type TemplateResult } from "lit";
import { Lexer, type Token, type Tokens } from "marked";
import "../media/media-img.element";
import "./markdown-view.css";

const TEXT_LINK_RE = /(https?:\/\/[^\s<>]+|\b10\.\d{4,9}\/[^\s<>]+)/g;
const REF_OR_URL_RE = /(https?:\/\/[^\s)<>]+|#local:[a-zA-Z0-9-]+|#\d+\b)/g;
const SAFE_HREF_RE = /^(https?:\/\/|mailto:)/i;
const ALERT_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\r?\n|$)/i;

const HTML_ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
};

function unescapeMarked(raw: string): string {
  return raw.replace(/&(?:amp|lt|gt|quot|#39);/g, (m) => HTML_ENTITIES[m] ?? m);
}

export function renderTextWithLinks(text: string): Array<string | TemplateResult> {
  if (!text) return [""];
  return text.split(TEXT_LINK_RE).map((part) => {
    if (!part) return "";
    if (/^https?:\/\//i.test(part)) {
      const clean = part.replace(/[),.;]+$/, "");
      return html`<a href=${clean} target="_blank" rel="noreferrer">${clean}</a>${part.slice(clean.length)}`;
    }
    if (/^10\.\d{4,9}\//.test(part)) {
      const clean = part.replace(/[),.;]+$/, "");
      return html`<a href=${`https://doi.org/${clean}`} target="_blank" rel="noreferrer">${clean}</a>${part.slice(clean.length)}`;
    }
    return part;
  });
}

export interface MarkdownRenderHandlers {
  draftTitles: ReadonlyMap<string, string>;
  onJumpIssueNumber: (issueNumber: number) => void;
  onJumpLocalId: (localId: string) => void;
}

function renderPlainText(text: string, handlers: MarkdownRenderHandlers): Array<string | TemplateResult> {
  if (!text) return [];
  return text.split(REF_OR_URL_RE).map((part) => {
    if (!part) return "";

    if (/^https?:\/\//i.test(part)) {
      const clean = part.replace(/[),.;]+$/, "");
      return html`<a href=${clean} target="_blank" rel="noreferrer">${clean}</a>${part.slice(clean.length)}`;
    }

    const localRef = part.match(/^#local:([a-zA-Z0-9-]+)$/);
    if (localRef) {
      const targetId = localRef[1];
      const title = handlers.draftTitles.get(targetId);
      const label = title ? `@Draft: ${title.slice(0, 28)}${title.length > 28 ? "…" : ""}` : `@Draft:${targetId.slice(0, 6)}`;
      return html`<button type="button" class="ref-chip" @click=${() => handlers.onJumpLocalId(targetId)}>${label}</button>`;
    }

    const numRef = part.match(/^#(\d+)$/);
    if (numRef) {
      const num = Number(numRef[1]);
      return html`<button type="button" class="ref-chip" @click=${() => handlers.onJumpIssueNumber(num)}>#${num}</button>`;
    }

    return part;
  });
}

function parseImgTag(raw: string): TemplateResult | null {
  if (!/^<img\b/i.test(raw.trim())) return null;
  const src = raw.match(/\bsrc=["']([^"']+)["']/i)?.[1];
  if (!src) return null;
  const alt = raw.match(/\balt=["']([^"']*)["']/i)?.[1] || "attachment";
  return html`<up-media-img class="att" alt=${alt} src=${src}></up-media-img>`;
}

function renderInlineTokens(tokens: readonly Token[] | undefined, handlers: MarkdownRenderHandlers): unknown[] {
  if (!tokens?.length) return [];
  const out: unknown[] = [];

  for (const tok of tokens) {
    switch (tok.type) {
      case "text": {
        const t = tok as Tokens.Text;
        if (t.tokens?.length) out.push(...renderInlineTokens(t.tokens, handlers));
        else out.push(...renderPlainText(unescapeMarked(t.text), handlers));
        break;
      }
      case "escape": {
        out.push(unescapeMarked((tok as Tokens.Escape).text));
        break;
      }
      case "strong": {
        out.push(html`<strong>${renderInlineTokens((tok as Tokens.Strong).tokens, handlers)}</strong>`);
        break;
      }
      case "em": {
        out.push(html`<em>${renderInlineTokens((tok as Tokens.Em).tokens, handlers)}</em>`);
        break;
      }
      case "del": {
        out.push(html`<del>${renderInlineTokens((tok as Tokens.Del).tokens, handlers)}</del>`);
        break;
      }
      case "codespan": {
        out.push(html`<code class="inline-code">${unescapeMarked((tok as Tokens.Codespan).text)}</code>`);
        break;
      }
      case "br": {
        out.push(html`<br />`);
        break;
      }
      case "image": {
        const img = tok as Tokens.Image;
        out.push(html`<up-media-img class="att" alt=${img.text || "attachment"} src=${img.href}></up-media-img>`);
        break;
      }
      case "link": {
        const link = tok as Tokens.Link;
        const inner = link.tokens?.length ? renderInlineTokens(link.tokens, handlers) : unescapeMarked(link.text);
        if (SAFE_HREF_RE.test(link.href)) {
          out.push(html`<a href=${link.href} title=${link.title || nothing} target="_blank" rel="noreferrer">${inner}</a>`);
        } else {
          out.push(inner);
        }
        break;
      }
      case "html": {
        const raw = (tok as Tokens.HTML).raw.trim();
        const img = parseImgTag(raw);
        if (img) out.push(img);
        else if (/^<br\s*\/?>$/i.test(raw)) out.push(html`<br />`);
        else out.push(raw);
        break;
      }
      default: {
        if ("raw" in tok && typeof tok.raw === "string") out.push(tok.raw);
      }
    }
  }
  return out;
}

function renderHeading(depth: number, content: unknown[]): TemplateResult {
  if (depth <= 2) return html`<h2>${content}</h2>`;
  if (depth === 3) return html`<h3>${content}</h3>`;
  return html`<h4>${content}</h4>`;
}

function renderBlockquote(tok: Tokens.Blockquote, handlers: MarkdownRenderHandlers): TemplateResult {
  const first = tok.tokens[0];
  if (first?.type === "paragraph") {
    const p = first as Tokens.Paragraph;
    const match = p.text.match(ALERT_RE);
    if (match) {
      const kind = match[1].toLowerCase();
      const label = kind[0].toUpperCase() + kind.slice(1);
      const restText = p.text.slice(match[0].length);
      const restTokens: Token[] = [...(restText ? Lexer.lex(restText, { gfm: true, breaks: false }) : []), ...tok.tokens.slice(1)];
      return html`
        <div class="md-alert" data-kind=${kind}>
          <div class="md-alert-title">${label}</div>
          ${renderBlockTokens(restTokens, handlers)}
        </div>
      `;
    }
  }
  return html`<blockquote>${renderBlockTokens(tok.tokens, handlers)}</blockquote>`;
}

function renderDetailsBlock(rawInner: string, handlers: MarkdownRenderHandlers): TemplateResult {
  let inner = rawInner;
  const summaryMatch = inner.match(/<summary\b[^>]*>([\s\S]*?)<\/summary>/i);
  const summary = summaryMatch ? summaryMatch[1].trim() : "Details";
  if (summaryMatch) inner = inner.replace(summaryMatch[0], "");
  return html`
    <details class="md-details">
      <summary>${summary}</summary>
      <div class="md-details-body">${renderMarkdownBlocks(inner, handlers, "")}</div>
    </details>
  `;
}

function renderBlockTokens(tokens: readonly Token[], handlers: MarkdownRenderHandlers): TemplateResult[] {
  const blocks: TemplateResult[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    switch (tok.type) {
      case "space":
        break;

      case "heading": {
        const h = tok as Tokens.Heading;
        blocks.push(renderHeading(h.depth, renderInlineTokens(h.tokens, handlers)));
        break;
      }

      case "paragraph": {
        const p = tok as Tokens.Paragraph;
        blocks.push(html`<p>${renderInlineTokens(p.tokens, handlers)}</p>`);
        break;
      }

      case "text": {
        const t = tok as Tokens.Text;
        const inner = t.tokens?.length ? renderInlineTokens(t.tokens, handlers) : renderPlainText(unescapeMarked(t.text), handlers);
        blocks.push(html`<span>${inner}</span>`);
        break;
      }

      case "code": {
        const c = tok as Tokens.Code;
        blocks.push(html`<pre class="code-block" data-lang=${c.lang || nothing}><code>${c.text}</code></pre>`);
        break;
      }

      case "blockquote": {
        blocks.push(renderBlockquote(tok as Tokens.Blockquote, handlers));
        break;
      }

      case "list": {
        const list = tok as Tokens.List;
        const hasTask = list.items.some((it) => it.task);
        const cls = hasTask ? "md-list is-task-list" : "md-list";
        const renderItem = (it: Tokens.ListItem) => {
          const content = renderBlockTokens(it.tokens, handlers);
          return it.task
            ? html`<li class="task-item">
                <input type="checkbox" ?checked=${Boolean(it.checked)} disabled />
                <div class="task-body">${content}</div>
              </li>`
            : html`<li>${content}</li>`;
        };
        if (list.ordered) {
          const start = typeof list.start === "number" && list.start !== 1 ? list.start : nothing;
          blocks.push(
            html`<ol class=${cls} start=${start}>
              ${list.items.map(renderItem)}
            </ol>`,
          );
        } else {
          blocks.push(
            html`<ul class=${cls}>
              ${list.items.map(renderItem)}
            </ul>`,
          );
        }
        break;
      }

      case "table": {
        const tbl = tok as Tokens.Table;
        blocks.push(html`
          <div class="md-table-wrap">
            <table>
              <thead>
                <tr>
                  ${tbl.header.map((cell, idx) => html`<th style=${tbl.align[idx] ? `text-align:${tbl.align[idx]}` : nothing}>${renderInlineTokens(cell.tokens, handlers)}</th>`)}
                </tr>
              </thead>
              <tbody>
                ${tbl.rows.map(
                  (row) => html`
                    <tr>
                      ${row.map((cell, idx) => html`<td style=${tbl.align[idx] ? `text-align:${tbl.align[idx]}` : nothing}>${renderInlineTokens(cell.tokens, handlers)}</td>`)}
                    </tr>
                  `,
                )}
              </tbody>
            </table>
          </div>
        `);
        break;
      }

      case "hr": {
        blocks.push(html`<hr />`);
        break;
      }

      case "html": {
        const raw = (tok as Tokens.HTML).raw.trim();
        // Single-token <details>...</details>
        const fullDetails = raw.match(/^<details\b[^>]*>([\s\S]*?)<\/details>$/i);
        if (fullDetails) {
          blocks.push(renderDetailsBlock(fullDetails[1], handlers));
          break;
        }
        // Multi-token <details>... [markdown blocks] ...</details>
        const openDetails = raw.match(/^<details\b[^>]*>([\s\S]*)$/i);
        if (openDetails) {
          const innerChunks: string[] = [openDetails[1]];
          let closed = false;
          while (i + 1 < tokens.length) {
            i += 1;
            const nextRaw = tokens[i].raw;
            const closeIdx = nextRaw.search(/<\/details>/i);
            if (closeIdx >= 0) {
              innerChunks.push(nextRaw.slice(0, closeIdx));
              closed = true;
              break;
            }
            innerChunks.push(nextRaw);
          }
          if (closed) {
            blocks.push(renderDetailsBlock(innerChunks.join(""), handlers));
            break;
          }
        }

        const img = parseImgTag(raw);
        if (img) {
          blocks.push(img);
        } else if (raw && !/^<\/?details\b|^<\/?summary\b/i.test(raw)) {
          blocks.push(html`<p>${raw}</p>`);
        }
        break;
      }

      default:
        break;
    }
  }

  return blocks;
}

export function renderMarkdownBlocks(body: string, handlers: MarkdownRenderHandlers, emptyText = "No description."): TemplateResult[] {
  if (!body.trim()) {
    return emptyText ? [html`<span class="empty-body">${emptyText}</span>`] : [];
  }
  const tokens = Lexer.lex(body, { gfm: true, breaks: false });
  return renderBlockTokens(tokens, handlers);
}
