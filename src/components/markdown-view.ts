import { html, nothing, type TemplateResult } from "lit";
import { Lexer, type Token, type Tokens } from "marked";
import type { ItemRef } from "../domain/item";
import "../media/media-img.element";
import "./markdown-view.css";
import { buildItemHref, handleSpaLinkClick } from "./project-field";

const GFM_OPTS = { gfm: true, breaks: false } as const;
const REF_RE = /(#local:[a-zA-Z0-9-]+|#\d+\b)/g;
const SAFE_HREF_RE = /^(https?:\/\/|mailto:)/i;
const ALERT_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\r?\n|$)/i;
const TOKEN_CACHE_MAX = 128;

const tokenCache = new Map<string, readonly Token[]>();

function lexCached(src: string): readonly Token[] {
  const hit = tokenCache.get(src);
  if (hit) return hit;
  const tokens = Lexer.lex(src, GFM_OPTS);
  if (tokenCache.size >= TOKEN_CACHE_MAX) {
    const oldest = tokenCache.keys().next().value;
    if (oldest !== undefined) tokenCache.delete(oldest);
  }
  tokenCache.set(src, tokens);
  return tokens;
}

export interface MarkdownRenderHandlers {
  draftTitles?: ReadonlyMap<string, string>;
  onJumpItem?: (ref: ItemRef) => void;
}

function renderRefChip(ref: ItemRef, label: string, onJumpItem?: (ref: ItemRef) => void): TemplateResult {
  return onJumpItem
    ? html`<a href=${buildItemHref(ref)} class="ref-chip" @click=${(e: MouseEvent) => handleSpaLinkClick(e, () => onJumpItem(ref))}>${label}</a>`
    : html`<span class="ref-chip is-static">${label}</span>`;
}

function renderPlainText(text: string, handlers: MarkdownRenderHandlers): Array<string | TemplateResult> {
  if (!text) return [];
  if (!text.includes("#")) return [text];

  return text.split(REF_RE).map((part) => {
    if (!part) return "";
    if (part.startsWith("#local:")) {
      const targetId = part.slice(7);
      const title = handlers.draftTitles?.get(targetId);
      const label = title ? `@Draft: ${title.slice(0, 28)}${title.length > 28 ? "…" : ""}` : `@Draft:${targetId.slice(0, 6)}`;
      return renderRefChip(`local:${targetId}`, label, handlers.onJumpItem);
    }
    if (/^#\d+$/.test(part)) {
      const num = Number(part.slice(1));
      return renderRefChip(`${num}`, part, handlers.onJumpItem);
    }
    return part;
  });
}

function parseImgTag(raw: string): TemplateResult | null {
  if (!/^<img\b/i.test(raw)) return null;
  const src = raw.match(/\bsrc=["']([^"']+)["']/i)?.[1];
  if (!src) return null;
  const alt = raw.match(/\balt=["']([^"']*)["']/i)?.[1] || "attachment";
  return html`<up-media-img class="att" alt=${alt} src=${src}></up-media-img>`;
}

function renderInline(tokens: readonly Token[] | undefined, handlers: MarkdownRenderHandlers): unknown[] {
  if (!tokens?.length) return [];
  const out: unknown[] = [];

  for (const tok of tokens) {
    switch (tok.type) {
      case "text": {
        const t = tok as Tokens.Text;
        out.push(...(t.tokens?.length ? renderInline(t.tokens, handlers) : renderPlainText(t.text, handlers)));
        break;
      }
      case "escape":
        out.push((tok as Tokens.Escape).text);
        break;
      case "strong":
        out.push(html`<strong>${renderInline((tok as Tokens.Strong).tokens, handlers)}</strong>`);
        break;
      case "em":
        out.push(html`<em>${renderInline((tok as Tokens.Em).tokens, handlers)}</em>`);
        break;
      case "del":
        out.push(html`<del>${renderInline((tok as Tokens.Del).tokens, handlers)}</del>`);
        break;
      case "codespan":
        out.push(html`<code class="inline-code">${(tok as Tokens.Codespan).text}</code>`);
        break;
      case "br":
        out.push(html`<br />`);
        break;
      case "image": {
        const img = tok as Tokens.Image;
        out.push(html`<up-media-img class="att" alt=${img.text || "attachment"} src=${img.href}></up-media-img>`);
        break;
      }
      case "link": {
        const link = tok as Tokens.Link;
        const inner = link.tokens?.length ? renderInline(link.tokens, handlers) : link.text;
        out.push(
          SAFE_HREF_RE.test(link.href) ? html`<a href=${link.href} title=${link.title || nothing} target="_blank" rel="noreferrer">${inner}</a>` : inner,
        );
        break;
      }
      case "html": {
        const raw = (tok as Tokens.HTML).raw.trim();
        out.push(parseImgTag(raw) ?? (/^<br\s*\/?>$/i.test(raw) ? html`<br />` : raw));
        break;
      }
      default:
        if ("raw" in tok && typeof tok.raw === "string") out.push(tok.raw);
    }
  }
  return out;
}

function renderBlockquote(tok: Tokens.Blockquote, handlers: MarkdownRenderHandlers): TemplateResult {
  const first = tok.tokens[0];
  if (first?.type === "paragraph") {
    const p = first as Tokens.Paragraph;
    const match = p.text.match(ALERT_RE);
    if (match) {
      const kind = match[1].toLowerCase();
      const label = kind[0].toUpperCase() + kind.slice(1);
      // Strip the [!KIND] prefix from the already-lexed first inline token without re-lexing
      const firstInline = p.tokens[0];
      const trimmedFirst: Token[] =
        firstInline?.type === "text"
          ? [
              ...(firstInline.text.slice(match[0].length)
                ? [{ ...firstInline, text: firstInline.text.slice(match[0].length), tokens: undefined } as Tokens.Text]
                : []),
              ...p.tokens.slice(1),
            ]
          : p.tokens;
      return html`
        <div class="md-alert" data-kind=${kind}>
          <div class="md-alert-title">${label}</div>
          ${trimmedFirst.length ? html`<p>${renderInline(trimmedFirst, handlers)}</p>` : nothing} ${renderBlocks(tok.tokens.slice(1), handlers)}
        </div>
      `;
    }
  }
  return html`<blockquote>${renderBlocks(tok.tokens, handlers)}</blockquote>`;
}

function renderDetails(rawInner: string, handlers: MarkdownRenderHandlers): TemplateResult {
  const summaryMatch = rawInner.match(/<summary\b[^>]*>([\s\S]*?)<\/summary>/i);
  const summary = summaryMatch ? summaryMatch[1].trim() : "Details";
  const body = summaryMatch ? rawInner.replace(summaryMatch[0], "") : rawInner;
  return html`
    <details class="md-details">
      <summary>${summary}</summary>
      <div class="md-details-body">${renderMarkdownBlocks(body, handlers, "")}</div>
    </details>
  `;
}

function renderBlocks(tokens: readonly Token[], handlers: MarkdownRenderHandlers): TemplateResult[] {
  const blocks: TemplateResult[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    switch (tok.type) {
      case "space":
        break;
      case "heading": {
        const h = tok as Tokens.Heading;
        const inner = renderInline(h.tokens, handlers);
        blocks.push(h.depth <= 2 ? html`<h2>${inner}</h2>` : h.depth === 3 ? html`<h3>${inner}</h3>` : html`<h4>${inner}</h4>`);
        break;
      }
      case "paragraph":
        blocks.push(html`<p>${renderInline((tok as Tokens.Paragraph).tokens, handlers)}</p>`);
        break;
      case "text": {
        const t = tok as Tokens.Text;
        blocks.push(html`<span>${t.tokens?.length ? renderInline(t.tokens, handlers) : renderPlainText(t.text, handlers)}</span>`);
        break;
      }
      case "code": {
        const c = tok as Tokens.Code;
        blocks.push(html`<pre class="code-block" data-lang=${c.lang || nothing}><code>${c.text}</code></pre>`);
        break;
      }
      case "blockquote":
        blocks.push(renderBlockquote(tok as Tokens.Blockquote, handlers));
        break;
      case "list": {
        const list = tok as Tokens.List;
        const cls = list.items.some((it) => it.task) ? "md-list is-task-list" : "md-list";
        const items = list.items.map((it) => {
          const content = renderBlocks(it.tokens, handlers);
          return it.task
            ? html`<li class="task-item">
                <input type="checkbox" ?checked=${Boolean(it.checked)} disabled />
                <div class="task-body">${content}</div>
              </li>`
            : html`<li>${content}</li>`;
        });
        blocks.push(
          list.ordered
            ? html`<ol class=${cls} start=${typeof list.start === "number" && list.start !== 1 ? list.start : nothing}>
                ${items}
              </ol>`
            : html`<ul class=${cls}>
                ${items}
              </ul>`,
        );
        break;
      }
      case "table": {
        const tbl = tok as Tokens.Table;
        const cellStyle = (idx: number) => (tbl.align[idx] ? `text-align:${tbl.align[idx]}` : nothing);
        blocks.push(html`
          <div class="md-table-wrap">
            <table>
              <thead>
                <tr>
                  ${tbl.header.map((c, idx) => html`<th style=${cellStyle(idx)}>${renderInline(c.tokens, handlers)}</th>`)}
                </tr>
              </thead>
              <tbody>
                ${tbl.rows.map(
                  (row) =>
                    html`<tr>
                      ${row.map((c, idx) => html`<td style=${cellStyle(idx)}>${renderInline(c.tokens, handlers)}</td>`)}
                    </tr>`,
                )}
              </tbody>
            </table>
          </div>
        `);
        break;
      }
      case "hr":
        blocks.push(html`<hr />`);
        break;
      case "html": {
        const raw = (tok as Tokens.HTML).raw.trim();
        const fullDetails = raw.match(/^<details\b[^>]*>([\s\S]*?)<\/details>$/i);
        if (fullDetails) {
          blocks.push(renderDetails(fullDetails[1], handlers));
          break;
        }
        // Look ahead with j so an unclosed <details> never consumes trailing blocks
        const openDetails = raw.match(/^<details\b[^>]*>([\s\S]*)$/i);
        if (openDetails) {
          const innerChunks = [openDetails[1]];
          let closePos = -1;
          for (let j = i + 1; j < tokens.length; j++) {
            const closeIdx = tokens[j].raw.search(/<\/details>/i);
            if (closeIdx >= 0) {
              innerChunks.push(tokens[j].raw.slice(0, closeIdx));
              closePos = j;
              break;
            }
            innerChunks.push(tokens[j].raw);
          }
          if (closePos >= 0) {
            i = closePos;
            blocks.push(renderDetails(innerChunks.join(""), handlers));
            break;
          }
        }
        const img = parseImgTag(raw);
        if (img) blocks.push(img);
        else if (raw && !/^<\/?details\b|^<\/?summary\b/i.test(raw)) blocks.push(html`<p>${raw}</p>`);
        break;
      }
    }
  }
  return blocks;
}

export function renderMarkdownBlocks(body: string, handlers: MarkdownRenderHandlers, emptyText = "No description."): TemplateResult[] {
  if (!body.trim()) return emptyText ? [html`<span class="empty-body">${emptyText}</span>`] : [];
  return renderBlocks(lexCached(body), handlers);
}
