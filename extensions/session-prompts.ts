/**
 * Extraction of typed user prompts from pi session entries. Pure and
 * dependency-free so it can be tested without pi.
 */

/**
 * Opening of the envelope pelegate wraps around inter-agent messages that it
 * injects into a session as a user-role message. This mirrors pelegate's
 * envelope; pi records no source field for injected text, so the prefix is the
 * only marker. It is tracked to become a versioned contract in
 * jszaday/pi-pelegate#244. When pelegate is absent nothing starts with it and
 * the filter is a no-op.
 */
export const PELEGATE_ENVELOPE_PREFIX = '<pelegate from="';

/** Whether the text is a pelegate inter-agent envelope (leading whitespace ignored). */
export function isPelegateEnvelope(text: string): boolean {
  return text.trim().startsWith(PELEGATE_ENVELOPE_PREFIX);
}

/**
 * The skill block pi wraps around a `/skill:` command before it reaches the model; the
 * same pattern as pi's own `parseSkillBlock`. Group 1 is the skill's name and group 2
 * what the user typed after the command. A prompt-template expansion carries no marker,
 * so it cannot be told from typed text.
 */
const SKILL_BLOCK = /^<skill name="([^"]+)" location="[^"]+">\n[\s\S]*?\n<\/skill>(?:\n\n([\s\S]+))?$/;

/**
 * The text the user typed: a leading skill block becomes the command it came from,
 * `/skill:<name> <args>` (just `/skill:<name>` with no args), which is what pi hands the
 * editor when the command is typed, so a replayed block matches the typed prompt. Trimmed.
 */
export function stripSkillBlock(text: string): string {
  const trimmed = text.trim();
  const match = SKILL_BLOCK.exec(trimmed);
  if (!match) return trimmed;
  const args = (match[2] ?? "").trim();
  return args ? "/skill:" + match[1] + " " + args : "/skill:" + match[1];
}

/** Bytes of `"user"`, the one token every user-role entry holds, whatever the JSON spacing or key order. */
const USER_MARKER = Buffer.from('"user"');
const NEWLINE = 0x0a;

/** A line of a JSONL buffer as byte offsets: `start` is its first byte, `end` is just past its last, excluding the newline. */
export interface LineSpan {
  start: number;
  end: number;
}

/**
 * The lines of a JSONL buffer that may hold a user message, as byte spans. The raw bytes
 * are searched for `"user"` and only the lines around a hit are located, so the rest of
 * the file is never turned into a string. The marker is deliberately looser than
 * `"role":"user"`: it also matches `"role": "user"` and any key order, and it can never
 * miss a user entry, because JSON.stringify emits that literal for the role value. A hit
 * on a line that is not a user entry (a prompt that mentions it) is rejected later by
 * `extractUserPrompt`. Newline is a single byte that never occurs inside a UTF-8
 * multi-byte sequence, so cutting at it cannot split a character. The one scanner behind
 * `userMessageLines` and the offset cache (history-cache.ts).
 */
export function* userMessageSpans(buffer: Uint8Array): Generator<LineSpan> {
  const buf = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  let from = 0;
  for (;;) {
    const hit = buf.indexOf(USER_MARKER, from);
    if (hit < 0) return;
    const start = hit === 0 ? 0 : buf.lastIndexOf(NEWLINE, hit - 1) + 1;
    const newline = buf.indexOf(NEWLINE, hit);
    const end = newline < 0 ? buf.length : newline;
    yield { start, end };
    from = end + 1;
  }
}

/** The lines of `userMessageSpans`, decoded one at a time. */
export function* userMessageLines(buffer: Uint8Array): Generator<string> {
  const buf = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  for (const { start, end } of userMessageSpans(buf)) yield buf.toString("utf8", start, end);
}

export function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter(
        (block): block is { type: "text"; text: string } =>
          !!block && (block as { type?: string }).type === "text" && typeof (block as { text?: unknown }).text === "string",
      )
      .map((block) => block.text)
      .join(""); // as pi joins them, so a replayed prompt equals the stored one
  }
  return "";
}

/**
 * The prompt a session entry holds, or undefined when the entry is not a
 * prompt the user typed: not a user message, empty, or a pelegate envelope
 * (an agent's message). A skill block is read as the `/skill:` command that produced it. `custom_message` entries are not `message` entries and
 * are skipped by the type check.
 */
export function extractUserPrompt(entry: unknown): { text: string; timestamp: number } | undefined {
  const e = entry as { type?: string; timestamp?: string; message?: { role?: string; content?: unknown; timestamp?: number } };
  if (!e || e.type !== "message") return undefined;
  if (!e.message || e.message.role !== "user") return undefined;

  const text = stripSkillBlock(extractText(e.message.content));
  if (!text) return undefined;

  if (isPelegateEnvelope(text)) return undefined;

  let timestamp = typeof e.timestamp === "string" ? Date.parse(e.timestamp) : 0;
  if (!Number.isFinite(timestamp) || timestamp <= 0) {
    timestamp = typeof e.message.timestamp === "number" ? e.message.timestamp : 0;
  }
  return { text, timestamp: Number.isFinite(timestamp) && timestamp > 0 ? timestamp : 0 };
}
