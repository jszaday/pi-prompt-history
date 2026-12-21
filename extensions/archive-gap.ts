/**
 * What a session file still needs archived (history-archive.ts): its record
 * there, modelled on the offset cache's entry, decides by the same rules
 * (classifyFile) whether to read nothing, the bytes after the archived offset,
 * or the whole file again. No pi imports.
 */

import { open, readFile, stat } from "node:fs/promises";
import { type CacheEntry, classifyFile, HEAD_BYTES, hashHead } from "./history-cache.ts";

/** A row of the archive's files table. */
export interface FileRecord {
  id: number;
  path: string;
  ino: number;
  size: number;
  mtime: number;
  offset: number;
  head_len: number;
  head: string;
  written_at: number;
}

export const sameRecord = (a: FileRecord | undefined, b: FileRecord | undefined) =>
  a === b ||
  (!!a && !!b && a.id === b.id && a.ino === b.ino && a.size === b.size && a.mtime === b.mtime && a.offset === b.offset && a.head === b.head && a.written_at === b.written_at);

/** The bytes a file needs archived: from `base` on, and whether its old rows must go first. */
export interface Gap {
  path: string;
  bytes: Buffer;
  base: number;
  reset: boolean;
  ino: number;
  mtime: number;
  headLen: number;
  head: string;
  /** When the file was stat-ed, read before the stat so the record's racy window starts no later than the stat. */
  scannedAt: number;
}

/** What `file` needs archived given its record, or undefined when the record is current. */
export async function readGap(file: string, record: FileRecord | undefined, salt: string): Promise<Gap | undefined> {
  const scannedAt = Date.now();
  const st = await stat(file);
  const entry: CacheEntry | undefined = record && { ino: record.ino, size: record.size, mtimeMs: record.mtime, scannedAt: record.written_at, offset: record.offset, headLen: record.head_len, head: record.head, lines: [] };
  const change = classifyFile(entry, st);
  if (record && change !== "full") {
    if (change === "unchanged" && record.offset >= record.size) return undefined;
    const fh = await open(file, "r");
    try {
      const head = Buffer.alloc(record.head_len);
      const { bytesRead } = await fh.read(head, 0, record.head_len, 0);
      if (bytesRead === record.head_len && hashHead(head, salt) === record.head) {
        const size = (await fh.stat()).size;
        const bytes = Buffer.alloc(Math.max(0, size - record.offset));
        let got = 0;
        while (got < bytes.length) {
          const { bytesRead: n } = await fh.read(bytes, got, bytes.length - got, record.offset + got);
          if (n === 0) break;
          got += n;
        }
        return { path: file, bytes: bytes.subarray(0, got), base: record.offset, reset: false, ino: st.ino, mtime: st.mtimeMs, headLen: record.head_len, head: record.head, scannedAt };
      }
    } finally {
      await fh.close();
    }
  }
  const bytes = await readFile(file);
  const headLen = Math.min(bytes.length, HEAD_BYTES);
  return { path: file, bytes, base: 0, reset: true, ino: st.ino, mtime: st.mtimeMs, headLen, head: hashHead(bytes.subarray(0, headLen), salt), scannedAt };
}

