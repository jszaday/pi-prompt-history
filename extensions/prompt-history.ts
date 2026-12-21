/**
 * prompt-history
 *
 * A shell-like, shared prompt history for Pi.
 *
 * - Ctrl+R / Ctrl+S open an fzf-style fuzzy search over every user prompt from
 *   every session under the sessions root (merged across projects).
 * - Prompts you typed into Claude Code (its `history.jsonl`, read in place) are
 *   searchable too, marked `[claude]`; they never appear in Up/Down.
 * - With PI_PROMPT_HISTORY_ARCHIVE on, prompts older than the newest 10,000 are
 *   searchable from an SQLite archive, listed after the others and marked
 *   `[archive]`; they never appear in Up/Down either.
 * - Up and Down (pi's configured cursor-up/down keys) move within the prompt
 *   box line-by-line; going past the first/last visual line moves to the
 *   previous/next history prompt. Up past the oldest prompt rolls over to the
 *   newest. Both are left to pi while the autocomplete menu is open.
 * - The search overlay supports full Emacs editing keys:
 *     C-a C-e C-b C-f C-h C-d C-u C-k C-w C-y, C-g/Esc cancel, Enter accept.
 *
 * The merged store is built lazily from the session files on first use (first
 * search or Up/Down history navigation), so sessions that never touch history
 * (e.g. subagents) pay no startup cost. The load is asynchronous: the search
 * overlay opens at once and fills in as files are read, and Up/Down waits for
 * the load to finish. Pi's own editor history is not seeded; this extension
 * navigates the store itself, and newly submitted prompts are added back into
 * the store.
 */

import { CustomEditor, type ExtensionAPI, type ExtensionContext, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, decodeKittyPrintable, matchesKey, truncateToWidth, visibleWidth, type EditorTheme, type Focusable, type TUI } from "@earendil-works/pi-tui";
import { basename, dirname } from "node:path";
import { HistoryNavigator, reselect } from "./history-navigation.ts";
import { foldedFilter } from "./fold-match.ts";
import { type HistoryEntry, type PromptHistoryStore, type SearchEntry } from "./history-store.ts";
import { defaultCachePath } from "./history-cache.ts";
import { ArchiveLister } from "./archive-known.ts";
import { archiveEnabled, defaultArchivePath, type PromptArchive } from "./history-archive.ts";
import { buildStore } from "./session-history.ts";
import { claudeHistoryPath, claudeImportEnabled, loadClaudeHistory } from "./claude-history.ts";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Start offset of the grapheme that ends at `index` (code units), so one press removes a whole emoji. */
function graphemeBefore(text: string, index: number): number {
  let start = 0;
  for (const { index: at, segment } of graphemes.segment(text)) {
    if (at + segment.length >= index) return at;
    start = at + segment.length;
  }
  return start;
}

/** End offset of the grapheme that starts at or contains `index`. */
function graphemeAfter(text: string, index: number): number {
  for (const { index: at, segment } of graphemes.segment(text)) {
    if (at + segment.length > index) return at + segment.length;
  }
  return text.length;
}

/** `index` moved forward to the end of the grapheme that contains it, when it falls inside one. */
function graphemeSnap(text: string, index: number): number {
  for (const { index: at, segment } of graphemes.segment(text)) {
    if (at >= index) return index;
    if (at + segment.length > index) return at + segment.length;
  }
  return index;
}

type SearchDirection = "reverse" | "forward";

/** A listed search result: a store entry, or an archive match (search-only, after the store's matches). */
type ListedEntry = HistoryEntry & { source?: SearchEntry["source"] | "archive" };

/**
 * pi keeps sessions in `<agent dir>/sessions/--<encoded cwd>--/` (the cwd `/`
 * encodes to `----`), so the per-cwd directory sits one level below a root
 * named `sessions` that holds every project. Anything else (a custom session
 * directory) is used as given.
 */
function resolveSessionsRoot(sessionDir: string): string {
  const name = basename(sessionDir);
  const parent = dirname(sessionDir);
  const looksPerCwd = name.length >= 4 && name.startsWith("--") && name.endsWith("--");
  return looksPerCwd && basename(parent) === "sessions" ? parent : sessionDir;
}

/** The Ctrl+R search overlay (exported for tests). */
export class HistorySearchComponent implements Focusable {
  focused = false;
  private readonly theme: Theme;
  private readonly tui: TUI;
  private readonly store: PromptHistoryStore;
  private readonly direction: SearchDirection;
  private readonly draft: string;
  private readonly commit: (text: string, accepted: boolean) => void;
  private readonly done: (result: string | undefined) => void;
  private readonly archive: () => PromptArchive | undefined;

  private query = "";
  private cursor = 0;
  private selected = 0;
  /** Whether the user has moved the selection since the last query change. */
  private userMoved = false;
  private killBuffer = "";
  private baseEntries: SearchEntry[];
  /** Archive matches listed after the store's, skipping any the store or the imported prompts already list. */
  private readonly archiveLister = new ArchiveLister({
    stored: (text) => this.store.has(text),
    imported: () => this.baseEntries.filter((e) => e.source !== undefined),
  });
  private unsubscribe: () => void;
  private filtered: ListedEntry[];

  constructor(
    theme: Theme,
    tui: TUI,
    store: PromptHistoryStore,
    direction: SearchDirection,
    draft: string,
    commit: (text: string, accepted: boolean) => void,
    done: (result: string | undefined) => void,
    archive: () => PromptArchive | undefined,
  ) {
    this.theme = theme;
    this.tui = tui;
    this.store = store;
    this.direction = direction;
    this.draft = draft;
    this.commit = commit;
    this.done = done;
    this.archive = archive;
    this.baseEntries = this.store.searchEntriesDescending();
    this.refreshKnown();
    this.filtered = this.baseEntries;
    // Entries stream in while the load runs; keep the selected prompt selected.
    this.unsubscribe = this.store.subscribe(() => {
      const selectedText = this.filtered[this.selected]?.text;
      this.baseEntries = this.store.searchEntriesDescending();
      this.refreshKnown();
      this.updateFilter();
      this.selected = reselect(this.selected, selectedText, this.filtered, this.userMoved);
      this.prefetchArchive();
      this.requestRender();
    });
    void this.store.load();
  }

  private refreshKnown(): void {
    this.archiveLister.refresh(this.store.loaded ? this.store.entriesDescending().at(-1)?.timestamp : undefined, this.archive() !== undefined);
  }

  private close(result: string | undefined): void {
    this.unsubscribe();
    this.archiveLister.cancel();
    this.done(result);
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+g") || matchesKey(data, "ctrl+c")) {
      this.commit(this.draft, false);
      this.close(undefined);
      return;
    }

    if (matchesKey(data, "enter") || matchesKey(data, "return")) {
      const entry = this.filtered[this.selected];
      if (entry) {
        this.commit(entry.text, true);
        this.close(entry.text);
      } else {
        this.commit(this.draft, false);
        this.close(undefined);
      }
      return;
    }

    if (matchesKey(data, "up") || matchesKey(data, "ctrl+p")) {
      this.moveSelection(-1, false);
      return;
    }
    if (matchesKey(data, "down") || matchesKey(data, "ctrl+n") || matchesKey(data, "tab")) {
      this.moveSelection(1, false);
      return;
    }
    // Readline-style: C-r continues toward older matches, C-s toward newer.
    if (matchesKey(data, "ctrl+r")) {
      this.moveSelection(1, true);
      return;
    }
    if (matchesKey(data, "ctrl+s")) {
      this.moveSelection(-1, true);
      return;
    }

    if (matchesKey(data, "ctrl+a") || matchesKey(data, "home")) {
      this.cursor = 0;
      this.requestRender();
      return;
    }
    if (matchesKey(data, "ctrl+e") || matchesKey(data, "end")) {
      this.cursor = this.query.length;
      this.requestRender();
      return;
    }
    if (matchesKey(data, "ctrl+b") || matchesKey(data, "left")) {
      this.cursor = graphemeBefore(this.query, this.cursor);
      this.requestRender();
      return;
    }
    if (matchesKey(data, "ctrl+f") || matchesKey(data, "right")) {
      this.cursor = graphemeAfter(this.query, this.cursor);
      this.requestRender();
      return;
    }
    if (matchesKey(data, "ctrl+h") || matchesKey(data, "backspace")) {
      if (this.cursor > 0) {
        const start = graphemeBefore(this.query, this.cursor);
        this.query = this.query.slice(0, start) + this.query.slice(this.cursor);
        this.cursor = start;
        this.afterQueryChange();
      }
      return;
    }
    if (matchesKey(data, "ctrl+d") || matchesKey(data, "delete")) {
      if (this.cursor < this.query.length) {
        this.query = this.query.slice(0, this.cursor) + this.query.slice(graphemeAfter(this.query, this.cursor));
        this.afterQueryChange();
      }
      return;
    }
    if (matchesKey(data, "ctrl+u")) {
      this.killBuffer = this.query.slice(0, this.cursor);
      this.query = this.query.slice(this.cursor);
      this.cursor = 0;
      this.afterQueryChange();
      return;
    }
    if (matchesKey(data, "ctrl+k")) {
      this.killBuffer = this.query.slice(this.cursor);
      this.query = this.query.slice(0, this.cursor);
      this.afterQueryChange();
      return;
    }
    if (matchesKey(data, "ctrl+w") || matchesKey(data, "alt+backspace")) {
      this.killWordBackward();
      return;
    }
    if (matchesKey(data, "ctrl+y")) {
      this.insertText(this.killBuffer);
      return;
    }

    const printable = this.decodePrintable(data);
    if (printable !== undefined) {
      this.insertText(printable);
      return;
    }

    this.requestRender();
  }

  private decodePrintable(data: string): string | undefined {
    const kitty = decodeKittyPrintable(data);
    if (kitty !== undefined) return kitty;
    // A terminal delivers an emoji as one chunk. Any control character (an escape sequence, so a
    // bracketed paste too, a newline, a tab) rejects the whole chunk; paste is tracked in #43.
    if (data.length > 0 && !/[\u0000-\u001f\u007f-\u009f]/.test(data)) return data;
    return undefined;
  }

  private insertText(text: string): void {
    if (!text) return;
    this.query = this.query.slice(0, this.cursor) + text + this.query.slice(this.cursor);
    // The text can join the grapheme after it (a regional indicator before a flag): end the cursor outside it.
    this.cursor = graphemeSnap(this.query, this.cursor + text.length);
    this.afterQueryChange();
  }

  private killWordBackward(): void {
    const before = this.query.slice(0, this.cursor);
    const after = this.query.slice(this.cursor);
    const trimmed = before.replace(/\s+$/, "");
    const wordMatch = trimmed.match(/\S+$/);
    const start = wordMatch ? trimmed.length - wordMatch[0].length : 0;
    this.killBuffer = before.slice(start);
    this.query = before.slice(0, start) + after;
    this.cursor = start;
    this.afterQueryChange();
  }

  private afterQueryChange(): void {
    this.selected = 0;
    this.userMoved = false;
    this.updateFilter();
    this.prefetchArchive();
    this.requestRender();
  }

  /**
   * Appends archive matches after the capped ones: the first step now, the rest on later ticks
   * (input runs in between), so a long search never stalls typing. A newer query, a reload of the
   * store's entries or closing the overlay cancels the running one.
   */
  private searchArchive(q: string): void {
    let synchronous = true;
    this.archiveLister.start(q, q.trim() ? this.archive() : undefined, {
      onRows: (hits) => {
        this.filtered = [...this.filtered, ...hits.map((m): ListedEntry => ({ ...m, source: "archive" }))];
        if (!synchronous) this.requestRender();
      },
      onDone: () => {
        // A short list may already leave the selection near the end: fetch ahead. On the starting
        // tick the caller does that once it has settled the selection.
        if (synchronous) return;
        this.prefetchArchive();
        this.requestRender();
      },
    });
    synchronous = false;
  }

  /** Fetches the next archive page (on a later tick) once the selection is near the end of the list. */
  private prefetchArchive(): void {
    this.archiveLister.near(this.filtered.length - 1 - this.selected);
  }

  private updateFilter(): void {
    const q = this.query;
    if (!q.trim()) {
      this.filtered = this.baseEntries;
    } else {
      this.filtered = foldedFilter(this.baseEntries, q);
    }
    this.searchArchive(q);
    this.selected = this.filtered.length === 0 ? 0 : Math.min(this.selected, this.filtered.length - 1);
  }

  private moveSelection(delta: number, wrap: boolean): void {
    if (this.filtered.length === 0) {
      this.requestRender();
      return;
    }
    let next = this.selected + delta;
    if (wrap) {
      next = (next + this.filtered.length) % this.filtered.length;
    } else {
      next = Math.max(0, Math.min(this.filtered.length - 1, next));
    }
    this.selected = next;
    this.userMoved = true;
    this.prefetchArchive();
    this.requestRender();
  }

  private requestRender(): void {
    this.tui.requestRender();
  }

  render(width: number): string[] {
    const th = this.theme;
    const innerW = Math.max(1, width - 2);
    const rows = Math.max(5, Math.floor(this.tui.terminal.rows * 0.4));
    const listMax = Math.max(1, rows - 5);

    const lines: string[] = [];
    // Clip as well as pad: a row wider than the box would push the right border out.
    const pad = (s: string) => {
      const fitted = truncateToWidth(s, innerW, "…");
      return fitted + " ".repeat(Math.max(0, innerW - visibleWidth(fitted)));
    };
    const row = (content: string) => th.fg("border", "│") + pad(content) + th.fg("border", "│");

    lines.push(th.fg("border", "╭" + "─".repeat(innerW) + "╮"));

    const directionTag = this.direction === "reverse" ? "reverse" : "forward";
    let queryPrefix = " " + th.fg("dim", `(${directionTag})`) + " " + th.fg("accent", ">") + " ";
    // In a very narrow overlay the direction tag would leave no room for the cursor: drop it.
    if (innerW - visibleWidth(queryPrefix) < 3) queryPrefix = " " + th.fg("accent", ">") + " ";
    const queryLine =
      queryPrefix +
      this.renderQuery(innerW - visibleWidth(queryPrefix)) +
      (this.store.loading ? " " + th.fg("dim", "· loading history…") : "") +
      (this.archiveLister.searching
        ? " " + th.fg("dim", "· searching archive…")
        : this.archiveLister.hasMore
          ? " " + th.fg("dim", "· more in archive")
          : "");
    lines.push(row(queryLine));

    lines.push(th.fg("border", "├" + "─".repeat(innerW) + "┤"));

    const count = this.filtered.length;
    if (count === 0) {
      lines.push(row(" " + th.fg("muted", "no matches")));
    } else {
      const visible = Math.min(listMax, count);
      let start = this.selected - Math.floor(visible / 2);
      start = Math.max(0, Math.min(start, count - visible));
      for (let i = 0; i < visible; i++) {
        const entry = this.filtered[start + i]!;
        const isSelected = start + i === this.selected;
        const prefix = isSelected ? th.fg("accent", "❯ ") : "  ";
        const maxText = innerW - 3;
        const mark = entry.source === "claude" ? "[claude] " : entry.source === "archive" ? "[archive] " : "";
        const text = truncateToWidth(mark + entry.text.replace(/\n/g, " "), maxText, "…");
        const body = isSelected ? th.bg("selectedBg", th.fg("text", text)) : th.fg("text", text);
        lines.push(row(" " + prefix + body));
      }
    }

    lines.push(
      row(
        " " +
          th.fg(
            "dim",
            truncateToWidth("enter accept · esc/c-g cancel · c-n/p/↑/↓ move · c-r/c-s older/newer · c-a/e/b/f/h/d/u/k/w/y edit", innerW, "…"),
          ),
      ),
    );

    lines.push(th.fg("border", "╰" + "─".repeat(innerW) + "╯"));

    // Below 3 columns not even the borders fit: clip rather than overflow.
    return width < 3 ? lines.map((l) => truncateToWidth(l, width, "")) : lines;
  }

  /** The query with the cursor cell, scrolled with "…" marks so the cursor stays inside `budget` columns. */
  private renderQuery(budget: number): string {
    const marker = this.focused ? CURSOR_MARKER : "";
    const cells = [...graphemes.segment(this.query)].map((g) => ({ at: g.index, text: g.segment, width: visibleWidth(g.segment) }));
    const cursorCell = cells.findIndex((c) => c.at >= this.cursor);
    const atEnd = cursorCell < 0;
    const cur = atEnd ? cells.length : cursorCell;
    const curWidth = atEnd ? 1 : Math.max(1, cells[cur]!.width);
    const room = Math.max(curWidth, budget);
    const cursorText = atEnd ? " " : cells[cur]!.text;
    const reverse = (t: string) => `${marker}\x1b[7m${t}\x1b[27m`;
    // No room for a "…" beside the cursor: the cursor alone.
    if (room <= curWidth) return reverse(cursorText);

    // Scroll left until the cursor cell fits with the marks of whatever stays hidden at either end. The
    // window to the right of the cursor is filled greedily, keeping a column for the right mark.
    const used = (from: number) => cells.slice(from, cur).reduce((w, c) => w + c.width, 0) + curWidth + (from > 0 ? 1 : 0);
    const fill = (from: number) => {
      let to = cur + 1;
      let width = used(from);
      while (to < cells.length && width + cells[to]!.width + (to + 1 < cells.length ? 1 : 0) <= room) width += cells[to++]!.width;
      return { to, width: width + (to < cells.length ? 1 : 0) };
    };
    let start = 0;
    while (start < cur && fill(start).width > room) start++;
    // Both marks may not fit even with the cursor first on the row: keep the left one and drop the right.
    const tight = fill(start).width > room;
    const end = tight ? cur + 1 : fill(start).to;
    const hiddenEnd = !tight && end < cells.length;
    const text = (from: number, to: number) => cells.slice(from, to).map((c) => c.text).join("");
    return (start > 0 ? "…" : "") + text(start, cur) + reverse(cursorText) + text(cur + 1, end) + (hiddenEnd ? "…" : "");
  }

  invalidate(): void {}

  dispose(): void {
    // pi may tear the overlay down without a key press; do not leave the store holding this component.
    this.unsubscribe();
    this.archiveLister.cancel();
  }
}

export class PromptHistoryEditor extends CustomEditor {
  onSearch?: (direction: SearchDirection) => void;

  // Unique name: the base Editor already has private `historyIndex`/
  // `historyDraft` fields, and sharing those names would clobber our state.
  private readonly promptHistory: HistoryNavigator;
  private readonly historyKeybindings: KeybindingsManager;
  private readonly store: PromptHistoryStore;

  constructor(tui: TUI, theme: EditorTheme, historyKeybindings: KeybindingsManager, store: PromptHistoryStore) {
    super(tui, theme, historyKeybindings);
    this.historyKeybindings = historyKeybindings;
    this.store = store;
    this.promptHistory = new HistoryNavigator(store, {
      getDraftText: () => this.getExpandedText(),
      setText: (text) => this.setText(text),
      requestRender: () => this.tui.requestRender(),
    });
  }

  override addToHistory(text: string): void {
    super.addToHistory(text);
    // pi replays addToHistory on resume/fork/tree navigation; stamping those
    // with the current time would reorder old prompts above newer ones. Only
    // prompts the store has not seen are new.
    this.store.record(text);
  }

  override handleInput(data: string): void {
    // Cancelling search restores the draft, so an Up queued before it would replay over it afterwards.
    if (matchesKey(data, "ctrl+r")) {
      this.promptHistory.clearQueued();
      this.onSearch?.("reverse");
      return;
    }
    if (matchesKey(data, "ctrl+s")) {
      this.promptHistory.clearQueued();
      this.onSearch?.("forward");
      return;
    }

    // pi owns Up/Down while its autocomplete menu is open.
    if (this.isShowingAutocomplete()) {
      super.handleInput(data);
      return;
    }

    // Use the configured cursor keys (respects user remaps; Ctrl+P/Ctrl+N are
    // left to pi's own bindings). Within the prompt box, the base editor moves
    // line-by-line without leaving history browsing; only at the first/last
    // visual line do we step into history.
    if (this.historyKeybindings.matches(data, "tui.editor.cursorUp")) {
      if (this.isOnEdgeLine("first")) {
        this.promptHistory.navigate("previous");
      } else {
        super.handleInput(data);
      }
      return;
    }
    if (this.historyKeybindings.matches(data, "tui.editor.cursorDown")) {
      if (this.promptHistory.shouldNavigateDown(this.isOnEdgeLine("last"))) {
        this.promptHistory.navigate("next");
      } else {
        super.handleInput(data);
      }
      return;
    }

    // Any other key (typing, editing, moving) leaves history browsing.
    this.promptHistory.reset();
    super.handleInput(data);
  }

  /**
   * Whether the cursor is on the first/last wrapped (visual) line. pi's Editor
   * has this as a private method; use it when present and fall back to logical
   * lines otherwise (long wrapped lines then count as one line).
   */
  private isOnEdgeLine(edge: "first" | "last"): boolean {
    const probe = this as unknown as { isOnFirstVisualLine?: () => boolean; isOnLastVisualLine?: () => boolean };
    const visual = edge === "first" ? probe.isOnFirstVisualLine : probe.isOnLastVisualLine;
    if (typeof visual === "function") {
      try {
        return visual.call(this);
      } catch {
        // Fall through to the logical-line test.
      }
    }
    return edge === "first" ? this.getCursor().line === 0 : this.getCursor().line >= this.getLines().length - 1;
  }

  /** Leave history browsing, e.g. after an accepted search result replaced the text. */
  endHistoryBrowsing(): void {
    this.promptHistory.reset();
  }
}

function openSearch(
  ctx: ExtensionContext,
  store: PromptHistoryStore,
  direction: SearchDirection,
  editor: PromptHistoryEditor,
  archive: () => PromptArchive | undefined,
): void {
  const draft = editor.getExpandedText();
  void ctx.ui
    .custom<string | undefined>(
      (tui, theme, _keybindings, done) => {
        const commit = (text: string, accepted: boolean) => {
          editor.setText(text);
          // Cancel keeps browsing state so Down can still return to the original draft.
          if (accepted) editor.endHistoryBrowsing();
          tui.requestRender();
        };
        return new HistorySearchComponent(theme, tui, store, direction, draft, commit, done, archive);
      },
      {
        overlay: true,
        overlayOptions: {
          anchor: "top-center",
          width: "80%",
          maxHeight: "40%",
          margin: { top: 2, bottom: 1 },
        },
      },
    )
    .catch(() => undefined);
}

export default function (pi: ExtensionAPI) {
  let current: PromptHistoryStore | undefined;
  let archive: PromptArchive | undefined;

  const endSession = () => {
    current?.dispose();
    current = undefined;
    archive?.close();
    archive = undefined;
  };

  // A new session builds its own store; the old one must stop reading files.
  pi.on("session_shutdown", endSession);

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;

    endSession();
    const sessionsRoot = resolveSessionsRoot(ctx.sessionManager.getSessionDir());
    const store: PromptHistoryStore = buildStore(sessionsRoot, (message) => ctx.ui.notify(message, "warning"), defaultCachePath(sessionsRoot), {
      path: defaultArchivePath(sessionsRoot),
      enabled: archiveEnabled(process.env),
      onOpen: (opened) => {
        // A store from an ended session no longer owns the archive.
        if (current === store) archive = opened;
        else opened?.close();
      },
    });
    if (claudeImportEnabled(process.env)) {
      const path = claudeHistoryPath(process.env);
      store.setImporter((sink, signal) => loadClaudeHistory(path, sink, signal));
    }
    current = store;

    ctx.ui.setEditorComponent((tui, theme, keybindings) => {
      const editor = new PromptHistoryEditor(tui, theme, keybindings, store);
      editor.onSearch = (direction) => openSearch(ctx, store, direction, editor, () => (current === store ? archive : undefined));
      return editor;
    });
  });
}
