import { html, nothing } from "lit";
import { BehaviorSubject, distinctUntilChanged, map, Observable, Subject } from "rxjs";
import { playSfx } from "../audio/sfx";
import { MAX_COMMENT_BODY_LENGTH, type CommentRecord, type KnowledgeItem } from "../domain/item";
import type { WorkspaceStore } from "../state/workspace-store";
import { component, derive, icon, observe, slice, withEffect } from "../ui-kit";
import "./comment-thread.component.css";
import { MarkdownFieldComponent } from "./markdown-field.component";
import { renderMarkdownBlocks, type MarkdownRenderHandlers } from "./markdown-view";

export interface CommentThreadProps {
  item$: Observable<KnowledgeItem | null>;
  ws: WorkspaceStore;
  onJumpIssueNumber: (num: number) => void;
  onJumpLocalId: (localId: string) => void;
}

interface FetchUiState {
  loading: boolean;
  settled: boolean;
  missingRemote: boolean;
  truncatedTotal: number | null;
}

const EMPTY_DRAFT_TITLES: ReadonlyMap<string, string> = new Map();
const IDLE_FETCH: FetchUiState = { loading: false, settled: false, missingRemote: false, truncatedTotal: null };

function formatCommentDate(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const d = new Date(ms);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString(undefined, sameYear ? { month: "short", day: "numeric" } : { year: "numeric", month: "short", day: "numeric" });
}

export const CommentThreadComponent = component((props: CommentThreadProps) => {
  const itemLocalId$ = slice(props.item$, (it) => it?.localId ?? null);
  const comments$ = props.ws.watchComments$(itemLocalId$);
  const fetchState$ = new BehaviorSubject<FetchUiState>(IDLE_FETCH);
  const composerText$ = new BehaviorSubject<string>("");
  const composerErr$ = new BehaviorSubject<string>("");
  const sending$ = new BehaviorSubject<boolean>(false);
  const resetComposerMode$ = new Subject<void>();

  let activeLocalId: string | null = null;
  let fetchSeq = 0;
  let fetchTimer: ReturnType<typeof setTimeout> | null = null;

  function clearFetchTimer(): void {
    if (fetchTimer) {
      clearTimeout(fetchTimer);
      fetchTimer = null;
    }
  }

  async function runFetch(itemLocalId: string, force: boolean): Promise<void> {
    clearFetchTimer();
    const seq = ++fetchSeq;
    fetchState$.next({ ...fetchState$.value, loading: true });
    const res = await props.ws.ensureCommentsFresh(itemLocalId, { force });
    if (seq !== fetchSeq || activeLocalId !== itemLocalId) return;
    fetchState$.next({
      loading: false,
      settled: true,
      missingRemote: res ? !res.exists : false,
      truncatedTotal: res?.truncated ? res.totalCount : null,
    });
    if (force && res) playSfx("sync");
  }

  const handlers: MarkdownRenderHandlers = {
    draftTitles: EMPTY_DRAFT_TITLES,
    onJumpIssueNumber: props.onJumpIssueNumber,
    onJumpLocalId: props.onJumpLocalId,
  };

  async function submitReply(itemLocalId: string): Promise<void> {
    if (sending$.value) return;
    const body = composerText$.value.trim();
    if (!body) {
      composerErr$.next("Comment cannot be empty.");
      playSfx("error");
      return;
    }
    if (body.length > MAX_COMMENT_BODY_LENGTH) {
      composerErr$.next(`Comment exceeds GitHub's ${MAX_COMMENT_BODY_LENGTH.toLocaleString()} character limit.`);
      playSfx("error");
      return;
    }
    sending$.next(true);
    composerErr$.next("");
    try {
      await props.ws.createComment(itemLocalId, body);
      if (activeLocalId === itemLocalId) {
        composerText$.next("");
        resetComposerMode$.next();
      }
      playSfx("save");
    } catch (err) {
      composerErr$.next(err instanceof Error ? err.message : String(err));
      playSfx("error");
    } finally {
      sending$.next(false);
    }
  }

  async function handleAttachImage(file: File): Promise<string | null> {
    try {
      const asset = await props.ws.attachImage(file);
      composerErr$.next("");
      return asset.filename;
    } catch (err) {
      composerErr$.next(err instanceof Error ? err.message : "Failed to attach image.");
      playSfx("error");
      return null;
    }
  }

  function renderCommentCard(c: CommentRecord) {
    const bodyTpl = html`<div class="md-body">${renderMarkdownBlocks(c.body, handlers, "")}</div>`;
    const timeLabel = formatCommentDate(c.createdAt);
    const timeTpl = c.url
      ? html`<a class="ct-time" href=${c.url} target="_blank" rel="noreferrer" title=${c.createdAt}>${timeLabel}</a>`
      : html`<span class="ct-time" title=${c.createdAt}>${timeLabel}</span>`;

    return html`
      <article class="ct-card" data-sync=${c.syncStatus}>
        <div class="ct-card-head">
          <div class="ct-meta">
            <strong class="ct-author">${c.authorLogin}</strong>
            ${timeTpl} ${c.syncStatus === "pending_create" ? html`<span class="ct-badge">Pending</span>` : nothing}
            ${c.syncStatus === "error" ? html`<span class="ct-badge is-err">Failed</span>` : nothing}
          </div>
          ${
            c.syncStatus === "error"
              ? html`
                  <div class="ct-card-actions">
                    <button type="button" class="btn btn-sm" @click=${() => void props.ws.retryComment(c.localId)}>Retry</button>
                    <button type="button" class="btn btn-invisible btn-sm" data-sfx="close" @click=${() => void props.ws.discardComment(c.localId)}>
                      Discard
                    </button>
                  </div>
                `
              : c.syncStatus === "pending_create"
                ? html`
                    <div class="ct-card-actions">
                      <button type="button" class="btn btn-invisible btn-sm" data-sfx="close" @click=${() => void props.ws.discardComment(c.localId)}>
                        Cancel
                      </button>
                    </div>
                  `
                : nothing
          }
        </div>
        ${
          c.isMinimized
            ? html`
                <details class="ct-minimized">
                  <summary>Hidden comment</summary>
                  <div class="ct-card-body">${bodyTpl}</div>
                </details>
              `
            : html`<div class="ct-card-body">${bodyTpl}</div>`
        }
        ${c.syncStatus === "error" && c.syncError ? html`<div class="ct-err mono">${c.syncError}</div>` : nothing}
      </article>
    `;
  }

  const headerView$ = derive([props.item$, comments$, fetchState$], (item, comments, fs) => {
    if (!item) return nothing;
    const syncedCount = comments.filter((c) => c.syncStatus === "synced").length;
    const pendingCount = comments.filter((c) => c.syncStatus === "pending_create").length;
    const displayCount = Math.max(item.commentsCount, syncedCount) + pendingCount;

    return html`
      <div class="ct-head">
        <div class="ct-head-left">
          <span class="ct-title">Comments</span>
          <span class="counter">${displayCount}</span>
          ${fs.loading ? html`<span class="ct-status">Syncing…</span>` : nothing}
        </div>
        <div class="ct-head-right">
          ${
            item.itemType === "PULL_REQUEST" && item.url
              ? html`<a class="ct-pr-link" href=${item.url} target="_blank" rel="noreferrer">Code reviews on GitHub</a>`
              : nothing
          }
          ${
            item.issueId
              ? html`
                  <button
                    type="button"
                    class="btn btn-invisible btn-icon btn-sm"
                    title="Refresh comments"
                    aria-label="Refresh comments"
                    ?disabled=${fs.loading}
                    @click=${() => void runFetch(item.localId, true)}
                  >
                    ${icon("sync", 14)}
                  </button>
                `
              : nothing
          }
        </div>
      </div>
      ${fs.missingRemote ? html`<div class="ct-notice">This issue no longer exists on GitHub.</div>` : nothing}
    `;
  });

  const listMeta$ = slice(
    props.item$,
    (it) => (it ? { localId: it.localId, issueId: it.issueId, commentsCount: it.commentsCount, url: it.url } : null),
    (a, b) => a?.localId === b?.localId && a?.issueId === b?.issueId && a?.commentsCount === b?.commentsCount && a?.url === b?.url,
  );

  const listView$ = derive([listMeta$, comments$, fetchState$], (item, comments, fs) => {
    if (!item) return nothing;
    if (comments.length === 0) {
      const expectRemote = Boolean(item.issueId && item.commentsCount > 0);
      const emptyMsg =
        expectRemote && (fs.loading || !fs.settled) ? "Loading comments…" : expectRemote ? "Comments not cached — click refresh to load." : "No comments yet.";
      return html`<div class="ct-empty">${emptyMsg}</div>`;
    }
    return html`
      <div class="ct-list">${comments.map(renderCommentCard)}</div>
      ${
        fs.truncatedTotal != null && item.url
          ? html`
              <div class="ct-notice">
                Showing first ${comments.length} of ${fs.truncatedTotal} comments ·
                <a href=${item.url} target="_blank" rel="noreferrer">Open on GitHub</a>
              </div>
            `
          : nothing
      }
    `;
  });

  const composerState$ = slice(props.item$, (it) => (!it ? "none" : it.isLocked ? "locked" : "open"));

  const composerView$ = composerState$.pipe(
    map((state) => {
      if (state === "none") return nothing;
      if (state === "locked") {
        return html`<div class="ct-locked">Conversation is locked on GitHub.</div>`;
      }
      return html`
        <div class="ct-composer">
          ${MarkdownFieldComponent({
            ws: props.ws,
            value$: composerText$,
            placeholder: "Write a comment...",
            lazy: true,
            disabled$: sending$,
            resetMode$: resetComposerMode$,
            onChange: (next) => {
              composerText$.next(next);
              if (composerErr$.value) composerErr$.next("");
            },
            onAttachImage: handleAttachImage,
            onSubmit: () => {
              if (activeLocalId) void submitReply(activeLocalId);
            },
            onJumpIssueNumber: props.onJumpIssueNumber,
            onJumpLocalId: props.onJumpLocalId,
          })}
          ${observe(slice(composerErr$, (e) => (e ? html`<div class="ct-err">${e}</div>` : nothing)))}
          <div class="ct-composer-foot">
            <button
              type="button"
              class="btn btn-primary btn-sm"
              data-sfx="none"
              ?disabled=${observe(sending$)}
              @click=${() => {
                if (activeLocalId) void submitReply(activeLocalId);
              }}
            >
              ${observe(sending$.pipe(map((s) => (s ? "Sending…" : "Comment"))))}
            </button>
          </div>
        </div>
      `;
    }),
  );

  const effect$ = new Observable<void>(() => {
    const idSub = itemLocalId$.subscribe((id) => {
      activeLocalId = id;
      fetchSeq += 1;
      clearFetchTimer();
      fetchState$.next(IDLE_FETCH);
      composerText$.next("");
      composerErr$.next("");
      resetComposerMode$.next();
    });

    const fetchSub = props.item$
      .pipe(distinctUntilChanged((a, b) => a?.localId === b?.localId && a?.issueId === b?.issueId && a?.commentsCount === b?.commentsCount))
      .subscribe((item) => {
        clearFetchTimer();
        if (!item?.issueId) return;
        const targetId = item.localId;
        fetchTimer = setTimeout(() => {
          fetchTimer = null;
          void runFetch(targetId, false);
        }, 250);
      });

    return () => {
      clearFetchTimer();
      idSub.unsubscribe();
      fetchSub.unsubscribe();
    };
  });

  return withEffect(
    html` <section class="comment-thread-component" aria-label="Comments">${observe(headerView$)} ${observe(listView$)} ${observe(composerView$)}</section> `,
    effect$,
  );
});
