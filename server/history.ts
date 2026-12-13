// Reading dsh's stored sessions: `<DSH_HOME>/sessions/<cwd slug>/<session id>/session.v4.jsonl.zstd`.
// Used to replay a session's history into Paseo and to remove the throwaway session of a catalogue
// probe. The cwd slug is dsh's own encoding, so a session is found by its id under any slug.

import { readdir, readFile, rm, rmdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { zstdDecompressSync } from "node:zlib";

import type { DshEvent } from "./timeline.ts";

const LOG_FILE = "session.v4.jsonl.zstd";
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_LOG_BYTES = 256 * 1024 * 1024;

/** dsh's home: `DSH_HOME` from the launch environment, or `~/.dsh`. */
export function dshHome(env: Readonly<Record<string, string>>): string {
  return env.DSH_HOME && env.DSH_HOME.trim() ? env.DSH_HOME : join(homedir(), ".dsh");
}

/** The directory of a stored session, or null. */
export async function findSessionDir(home: string, sessionId: string): Promise<string | null> {
  if (!SESSION_ID.test(sessionId)) return null;
  const root = join(home, "sessions");
  let slugs: string[];
  try {
    slugs = await readdir(root);
  } catch {
    return null;
  }
  for (const slug of slugs) {
    const dir = join(root, slug, sessionId);
    try {
      if ((await stat(dir)).isDirectory()) return dir;
    } catch {
      // not under this slug
    }
  }
  return null;
}

/** Every event of a stored session, in log order. Unreadable lines are skipped. */
export async function readSessionLog(home: string, sessionId: string): Promise<DshEvent[]> {
  const dir = await findSessionDir(home, sessionId);
  if (!dir) return [];
  const file = join(dir, LOG_FILE);
  let compressed: Buffer;
  try {
    compressed = await readFile(file);
  } catch {
    return [];
  }
  const text = decompressFrames(compressed);
  const events: DshEvent[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      if (event && typeof event.type === "string") events.push(event);
    } catch {
      // a torn final line while dsh is writing
    }
  }
  return events;
}

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/**
 * dsh appends one zstd frame per write. Node's decoder stops after the first frame, so the log is
 * split at frame magics and decoded piece by piece; a magic that occurs inside compressed data
 * makes its piece undecodable, and that piece is joined with the next one and tried again.
 */
export function decompressFrames(data: Buffer): string {
  return decodeFrames(data).text;
}

/**
 * Decodes whole frames from the start of `data`. `consumed` is the byte length of the frames
 * decoded, so a reader can continue later from there; a torn final frame is left unconsumed.
 */
export function decodeFrames(data: Buffer): { text: string; consumed: number } {
  const starts: number[] = [];
  for (let at = data.indexOf(ZSTD_MAGIC); at >= 0; at = data.indexOf(ZSTD_MAGIC, at + 1)) starts.push(at);
  if (starts.length === 0) return { text: "", consumed: 0 };
  const out: Buffer[] = [];
  let total = 0;
  let from = starts[0]!;
  let consumed = 0;
  for (let index = 1; index <= starts.length; index++) {
    const to = index < starts.length ? starts[index]! : data.length;
    let decoded: Buffer;
    try {
      decoded = zstdDecompressSync(data.subarray(from, to));
    } catch {
      if (index < starts.length) continue; // join with the next piece
      break; // a torn final frame while dsh is writing
    }
    total += decoded.length;
    if (total > MAX_LOG_BYTES) throw new Error("the session log is too large to replay");
    out.push(decoded);
    from = to;
    consumed = to;
  }
  return { text: Buffer.concat(out).toString("utf8"), consumed };
}

/** Removes a stored session (only a session this plugin created for its own probe). */
export async function removeSession(home: string, sessionId: string): Promise<void> {
  const dir = await findSessionDir(home, sessionId);
  if (!dir) return;
  await rm(dir, { recursive: true, force: true });
  // The working-directory folder goes too when this was its only session.
  await rmdir(dirname(dir)).catch(() => undefined);
}
