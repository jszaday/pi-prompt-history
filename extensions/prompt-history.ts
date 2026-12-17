/**
 * prompt-history
 *
 * A shell-like, shared prompt history for Pi.
 *
 * - Ctrl+R / Ctrl+S open an fzf-style fuzzy search over every user prompt from
 *   every session under the sessions root (merged across projects).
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
import { CURSOR_MARKER, decodeKittyPrintable, fuzzyFilter, matchesKey, truncateToWidth, visibleWidth, type EditorTheme, type Focusable, type TUI } from "@earendil-works/pi-tui";
import { readdirSync, realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

type SearchDirection = "reverse" | "forward";

interface HistoryEntry {
  text: string;
  timestamp: number;
}

const MAX_HISTORY = 10_000;

function dedupeKey(text: string): string {
  return text.trim().replace(/\n/g, "");
}

/** Global, merged prompt history, most-recent-last internally. */
class PromptHistoryStore {
  private byText = new Map<string, HistoryEntry>();
  private keys = new Set<string>();
  private ascending: HistoryEntry[] = [];
  private state: "idle" | "loading" | "loaded" = "idle";
  private completion: Promise<void> | undefined;
  private pending: { text: string; timestamp: number }[] = [];
  private listeners = new Set<() => void>();
  private notifyTimer: ReturnType<typeof setTimeout> | undefined;

  /** @param loader Fills the store from disk asynchronously; run once, on first `load()`. */
  constructor(private readonly loader: (store: PromptHistoryStore) => Promise<void> = async () => {}) {}

  get loaded(): boolean {
    return this.state === "loaded";
  }

  get loading(): boolean {
    return this.state === "loading";
  }

  /** Starts the load if it has not started; resolves when it has finished. Never rejects. */
  load(): Promise<void> {
    this.completion ??= this.runLoad();
    return this.completion;
  }

  /** Calls `listener` (throttled) when entries arrive during a load, and once more when it ends. Returns an unsubscribe. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private async runLoad(): Promise<void> {
    this.state = "loading";
    try {
      await this.loader(this);
    } catch {
      // A failed scan leaves whatever was read; history stays usable.
    }
    // Only now can "already stored?" be answered for prompts pi handed the editor.
    for (const { text, timestamp } of this.pending) {
      if (!this.has(text)) this.add(text, timestamp);
    }
    this.pending = [];
    this.state = "loaded";
    this.notify();
  }

  private notify(): void {
    if (this.notifyTimer) clearTimeout(this.notifyTimer);
    this.notifyTimer = undefined;
    for (const listener of this.listeners) listener();
  }

  private scheduleNotify(): void {
    this.notifyTimer ??= setTimeout(() => this.notify(), 50);
  }

  /**
   * Records a prompt pi hands the editor. Until the load has finished this only
   * queues it, because pi also replays old prompts on resume/fork and the
   * "already stored?" answer is unknown until the files have been read.
   */
  record(text: string): void {
    if (this.loaded) {
      if (!this.has(text)) this.add(text);
    } else {
      this.pending.push({ text, timestamp: Date.now() });
    }
  }

  /**
   * Whether the prompt is already stored. Compared without newlines: pi joins a
   * multi-text-block prompt with "" where extractText joins with "\n".
   */
  has(text: string): boolean {
    return this.keys.has(dedupeKey(text));
  }

  add(text: string, timestamp: number = Date.now()): void {
    const trimmed = text.trim();
    if (!trimmed) return;

    const existing = this.byText.get(trimmed);
    if (existing) {
      existing.timestamp = Math.max(existing.timestamp, timestamp);
    } else {
      const entry: HistoryEntry = { text: trimmed, timestamp };
      this.byText.set(trimmed, entry);
      this.keys.add(dedupeKey(trimmed));
      this.ascending.push(entry);
    }

    this.ascending.sort((a, b) => a.timestamp - b.timestamp);
    while (this.ascending.length > MAX_HISTORY) {
      const oldest = this.ascending.shift()!;
      this.byText.delete(oldest.text);
      this.keys.delete(dedupeKey(oldest.text));
    }
    if (this.loading) this.scheduleNotify();
  }

  /** Newest → oldest (for display and navigation). */
  entriesDescending(): HistoryEntry[] {
    return [...this.ascending].reverse();
  }
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter(
        (block): block is { type: "text"; text: string } =>
          !!block && (block as { type?: string }).type === "text" && typeof (block as { text?: unknown }).text === "string",
      )
      .map((block) => block.text)
      .join("\n");
  }
  return "";
}

function extractUserPrompt(entry: unknown): { text: string; timestamp: number } | undefined {
  const e = entry as { type?: string; timestamp?: string; message?: { role?: string; content?: unknown; timestamp?: number } };
  if (!e || e.type !== "message") return undefined;
  if (!e.message || e.message.role !== "user") return undefined;

  const text = extractText(e.message.content).trim();
  if (!text) return undefined;

  let timestamp = typeof e.timestamp === "string" ? Date.parse(e.timestamp) : 0;
  if (!Number.isFinite(timestamp) || timestamp <= 0) {
    timestamp = typeof e.message.timestamp === "number" ? e.message.timestamp : 0;
  }
  return { text, timestamp: Number.isFinite(timestamp) && timestamp > 0 ? timestamp : 0 };
}

function collectSessionFiles(dir: string, seen: Set<string> = new Set()): string[] {
  const out: string[] = [];
  let real: string;
  let entries;
  try {
    real = realpathSync(dir);
    // Symlinked directories are followed; the visited set prevents loops.
    if (seen.has(real)) return out;
    seen.add(real);
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    let isDir = entry.isDirectory();
    let isFile = entry.isFile();
    if (entry.isSymbolicLink()) {
      try {
        const st = statSync(full);
        isDir = st.isDirectory();
        isFile = st.isFile();
      } catch {
        continue;
      }
    }
    if (isDir) {
      out.push(...collectSessionFiles(full, seen));
    } else if (isFile && entry.name.endsWith(".jsonl")) {
      out.push(full);
    }
  }
  return out;
}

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

function buildStore(sessionDir: string): PromptHistoryStore {
  return new PromptHistoryStore((store) => loadSessionPrompts(sessionDir, store));
}

async function loadSessionPrompts(sessionDir: string, store: PromptHistoryStore): Promise<void> {
  for (const file of collectSessionFiles(sessionDir)) {
    try {
      const content = await readFile(file, "utf8");
      for (const line of content.split("\n")) {
        // Cheap pre-filter: the store spans every project, so skip parsing non-user lines.
        if (!line.includes('"role":"user"')) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        const prompt = extractUserPrompt(parsed);
        if (prompt) store.add(prompt.text, prompt.timestamp);
      }
    } catch {
      // Skip unreadable/removed session files.
    }
  }
}

class HistorySearchComponent implements Focusable {
  focused = false;

  private query = "";
  private cursor = 0;
  private selected = 0;
  private killBuffer = "";
  private baseEntries: HistoryEntry[];
  private unsubscribe: () => void;
  private filtered: HistoryEntry[];

  constructor(
    private readonly theme: Theme,
    private readonly tui: TUI,
    private readonly store: PromptHistoryStore,
    private readonly direction: SearchDirection,
    private readonly draft: string,
    private readonly commit: (text: string, accepted: boolean) => void,
    private readonly done: (result: string | undefined) => void,
  ) {
    this.baseEntries = this.store.entriesDescending();
    this.filtered = this.baseEntries;
    // Entries stream in while the load runs; keep the selected prompt selected.
    this.unsubscribe = this.store.subscribe(() => {
      const selectedText = this.filtered[this.selected]?.text;
      this.baseEntries = this.store.entriesDescending();
      this.updateFilter();
      if (selectedText !== undefined) {
        const at = this.filtered.findIndex((e) => e.text === selectedText);
        if (at >= 0) this.selected = at;
      }
      this.requestRender();
    });
    void this.store.load();
  }

  private close(result: string | undefined): void {
    this.unsubscribe();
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
      this.cursor = Math.max(0, this.cursor - 1);
      this.requestRender();
      return;
    }
    if (matchesKey(data, "ctrl+f") || matchesKey(data, "right")) {
      this.cursor = Math.min(this.query.length, this.cursor + 1);
      this.requestRender();
      return;
    }
    if (matchesKey(data, "ctrl+h") || matchesKey(data, "backspace")) {
      if (this.cursor > 0) {
        this.query = this.query.slice(0, this.cursor - 1) + this.query.slice(this.cursor);
        this.cursor--;
        this.afterQueryChange();
      }
      return;
    }
    if (matchesKey(data, "ctrl+d") || matchesKey(data, "delete")) {
      if (this.cursor < this.query.length) {
        this.query = this.query.slice(0, this.cursor) + this.query.slice(this.cursor + 1);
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
    if (data.length === 1) {
      const code = data.charCodeAt(0);
      if (code >= 32 && code !== 127) return data;
    }
    return undefined;
  }

  private insertText(text: string): void {
    if (!text) return;
    this.query = this.query.slice(0, this.cursor) + text + this.query.slice(this.cursor);
    this.cursor += text.length;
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
    this.updateFilter();
    this.requestRender();
  }

  private updateFilter(): void {
    const q = this.query;
    if (!q.trim()) {
      this.filtered = this.baseEntries;
    } else {
      this.filtered = fuzzyFilter(this.baseEntries, q, (entry) => entry.text);
    }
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
    const pad = (s: string) => s + " ".repeat(Math.max(0, innerW - visibleWidth(s)));
    const row = (content: string) => th.fg("border", "│") + pad(content) + th.fg("border", "│");

    lines.push(th.fg("border", "╭" + "─".repeat(innerW) + "╮"));

    const directionTag = this.direction === "reverse" ? "reverse" : "forward";
    const queryLine =
      " " +
      th.fg("dim", `(${directionTag})`) +
      " " +
      th.fg("accent", ">") +
      " " +
      this.renderQuery() +
      (this.store.loading ? " " + th.fg("dim", "· loading history…") : "");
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
        const text = truncateToWidth(entry.text.replace(/\n/g, " "), maxText, "…");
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

    return lines;
  }

  private renderQuery(): string {
    const before = this.query.slice(0, this.cursor);
    const at = this.query[this.cursor] ?? " ";
    const after = this.query.slice(this.cursor + 1);
    const marker = this.focused ? CURSOR_MARKER : "";
    return `${before}${marker}\x1b[7m${at}\x1b[27m${after}`;
  }

  invalidate(): void {}

  dispose(): void {}
}

class PromptHistoryEditor extends CustomEditor {
  onSearch?: (direction: SearchDirection) => void;

  // -1 = not browsing; 0 = newest entry, 1 = older, and so on.
  // Unique names: the base Editor already has private `historyIndex`/
  // `historyDraft` fields, and sharing those names would clobber our state.
  private promptHistoryIndex = -1;
  private promptHistoryDraft = "";
  private queuedNavigation: ("previous" | "next")[] = [];

  constructor(
    tui: TUI,
    theme: EditorTheme,
    private readonly historyKeybindings: KeybindingsManager,
    private readonly store: PromptHistoryStore,
  ) {
    super(tui, theme, historyKeybindings);
  }

  override addToHistory(text: string): void {
    super.addToHistory(text);
    // pi replays addToHistory on resume/fork/tree navigation; stamping those
    // with the current time would reorder old prompts above newer ones. Only
    // prompts the store has not seen are new.
    this.store.record(text);
  }

  override handleInput(data: string): void {
    if (matchesKey(data, "ctrl+r")) {
      this.onSearch?.("reverse");
      return;
    }
    if (matchesKey(data, "ctrl+s")) {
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
        this.navigatePromptHistory("previous");
      } else {
        super.handleInput(data);
      }
      return;
    }
    if (this.historyKeybindings.matches(data, "tui.editor.cursorDown")) {
      if (this.promptHistoryIndex > -1 && this.isOnEdgeLine("last")) {
        this.navigatePromptHistory("next");
      } else {
        super.handleInput(data);
      }
      return;
    }

    // Any other key (typing, editing, moving) leaves history browsing.
    this.resetPromptHistory();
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
    this.resetPromptHistory();
  }

  private resetPromptHistory(): void {
    this.promptHistoryIndex = -1;
    this.promptHistoryDraft = "";
  }

  private navigatePromptHistory(direction: "previous" | "next"): void {
    if (!this.store.loaded) {
      // Navigating needs the complete, stable list (indices shift as entries
      // arrive), so wait for the load and then replay the queued presses.
      this.queuedNavigation.push(direction);
      if (this.queuedNavigation.length === 1) {
        void this.store.load().then(() => {
          const queued = this.queuedNavigation;
          this.queuedNavigation = [];
          for (const d of queued) this.navigatePromptHistory(d);
        });
      }
      return;
    }
    const entries = this.store.entriesDescending();
    if (entries.length === 0) return;

    if (direction === "previous") {
      if (this.promptHistoryIndex === -1) {
        // Expanded, so pasted content survives setText (which clears paste markers' contents).
        this.promptHistoryDraft = this.getExpandedText();
      }
      // Past the oldest entry, roll over to the newest.
      this.promptHistoryIndex = this.promptHistoryIndex < entries.length - 1 ? this.promptHistoryIndex + 1 : 0;
      this.setText(entries[this.promptHistoryIndex].text);
    } else {
      if (this.promptHistoryIndex > -1) {
        this.promptHistoryIndex--;
        this.setText(this.promptHistoryIndex === -1 ? this.promptHistoryDraft : entries[this.promptHistoryIndex].text);
      }
    }

    this.tui.requestRender();
  }
}

function openSearch(
  ctx: ExtensionContext,
  store: PromptHistoryStore,
  direction: SearchDirection,
  editor: PromptHistoryEditor,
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
        return new HistorySearchComponent(theme, tui, store, direction, draft, commit, done);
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
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;

    const store = buildStore(resolveSessionsRoot(ctx.sessionManager.getSessionDir()));

    ctx.ui.setEditorComponent((tui, theme, keybindings) => {
      const editor = new PromptHistoryEditor(tui, theme, keybindings, store);
      editor.onSearch = (direction) => openSearch(ctx, store, direction, editor);
      return editor;
    });
  });
}
