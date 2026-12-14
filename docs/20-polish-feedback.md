1. the view tabs should support keyboard navigation (arrow, not tab). It is a single tab stop. This avoids having to detail with focus state separately from selection state.
2. comments editor and description editor should share the same features. (verify if github api allows first). if so, code share and consolidate.
3. the description editor doesn't need a "Attach image" button. no need for "Markdown · # link · paste image" hint bar. Also remove hint from the comments editor. The user is assumed a pro github user and already knows how the editor works.
4. item detail view, the header should have status, item number, and timestamp (human readable). In principle, everything in the table should be visible in the item too with equal or more details.

## Summary of Changes

- **Single-tab-stop view tabs with arrow navigation:** Switched view tabs in `src/components/facetbar.component.*` to WAI-ARIA `tablist`/`tab` (`aria-selected`, roving `tabindex`) with `ArrowLeft`/`ArrowRight`/`Home`/`End` moving focus and selection together.
- **Unified description & comments editor:** Verified GitHub's `addComment` API and sync pipeline support full GFM, `#` refs, and image attachments, then consolidated `CommentThreadComponent` onto `<up-markdown-editor>` with shared `Mod+Enter` submit, `disabled` state, and configurable min/max height.
- **Removed editor chrome & hints:** Deleted the `"Attach image"` button, hidden file input, and hint bars from `DetailFormComponent` and `CommentThreadComponent`, and restored full rounded borders on `.cm-editor`.
- **Detail view header timestamp:** Added the human-readable `Updated …` timestamp alongside status and item number in `DetailReaderComponent` so all table information is visible in the detail view with equal or greater detail.
