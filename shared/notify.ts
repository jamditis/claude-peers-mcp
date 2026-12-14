// shared/notify.ts
//
// The doorbell: a per-recipient marker file the broker touches when mail is queued for a
// delivery_kind='none' session, so an interactive non-tmux session can be woken in seconds
// instead of waiting for its next manual check_messages (issue #49).
//
// The marker is a content-free SIGNAL, not a message store: it holds a single monotonically
// increasing counter (the recipient's max pending row id), nothing else — no sender, no text,
// no delivery_state. The watcher treats it as LEVEL-triggered state, not an edge: it never
// counts events, it only compares the file's current value against the value it last drained.
// That collapses the whole class of "signal arrived while I was mid-consume" races and makes
// the (coalescing, sometimes-double-firing) fs.watch semantics not matter — a missed event is
// harmless as long as no state is missed. The counter is the recipient's max pending message
// id, clamped by writeDoorbell so it only ever grows; the watcher fires whenever it advances
// past the baseline it armed with. The clamp is what makes that true, and it is load-bearing:
// message ids are AUTOINCREMENT, but a max over the PENDING rows is not monotonic on its own,
// because a row leaving the pending set can lower it. Delivering a later pushable row while an
// earlier poll-only row still waits does exactly that.
//
// Reading the marker is never a consume: check_messages (/poll-messages + markPolled) stays
// the single path that flips a row to delivered, so the never-ack invariant is unchanged. A
// write that lands in a file nobody is watching just sits there — the broker never blocks and
// never errors on an absent watcher, and the session degrades to exactly today's poll-only
// floor. The marker carries no message body, so the watcher reads only this signal, never the
// SQLite store directly, and stays decoupled from the messages schema.

import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Urgency } from "./types.ts";

// Peer ids are `${id_prefix}-${alnum}` (see generatePeerId), and id_prefix is copied verbatim
// from config — which permits a dot (e.g. a machine-derived `node.a`). So dots must be allowed,
// but a path separator or a `..` segment must not: either could let an id escape the doorbell
// directory. This allows the filename-safe set (alnum plus dot, underscore, hyphen) and then
// rejects any `..` substring; separators are already outside the class. Returns true for ids
// safe to turn into a `<id>.mark` filename, false for anything else.
const SAFE_ID_CHARS = /^[A-Za-z0-9._-]+$/;
function isSafeId(id: string): boolean {
  return SAFE_ID_CHARS.test(id) && !id.includes("..");
}

const kinds = ["started", "CLAIM", "DONE", "REVIEW READY", "QUESTION", "BLOCKED", "FINDING", "VERDICT", "DRAG", "other"] as const;
type DoorbellKind = typeof kinds[number];
export const DOORBELL_METADATA_LIMIT = 32;

function isNoticeSender(id: string): boolean {
  return id.length <= 128 && isSafeId(id) && /-[a-z0-9]{8}$/.test(id);
}

interface PendingNotice {
  id: number;
  from_id: string;
  urgency: Urgency;
  prefix: string;
}

interface DoorbellNotice {
  id: number;
  sender_id: string;
  urgency: Urgency;
  kind: DoorbellKind;
}

interface DoorbellMetadata {
  version: 1;
  mark: number;
  items: DoorbellNotice[];
}

function noticeKind(prefix: string): DoorbellKind {
  if (/^[\w.-]+ started, peer [\w.-]+(?:\r?\n|$)/.test(prefix)) return "started";
  for (const kind of kinds.slice(1, -1)) {
    if (prefix.startsWith(kind) && (prefix.length === kind.length || /^[\s:]/.test(prefix.slice(kind.length)))) return kind;
  }
  return "other";
}

/**
 * The directory holding every recipient's marker, derived from the broker's db_path so the
 * broker and a watcher that loaded the same config always agree on the location without a new
 * config field. A sibling of the SQLite file: `~/.claude-peers.db` -> `~/.claude-peers.db.doorbells/`.
 */
export function doorbellDir(dbPath: string): string {
  return `${dbPath}.doorbells`;
}

/**
 * Absolute path to one recipient's marker file, or null if the id is not filename-safe (which
 * the caller treats as "no doorbell" rather than risking a path-traversal write/read).
 */
export function doorbellPath(dbPath: string, id: string): string | null {
  if (!isSafeId(id)) return null;
  return `${doorbellDir(dbPath)}/${id}.mark`;
}

/**
 * Broker side: record that recipient `id` has pending mail up to `seq` (its max pending row id).
 * Best-effort and in-place (truncate-write, never rename — a rename detaches an fs.watch from
 * the inode on macOS). Creates the doorbell dir on demand. Never throws: a failed doorbell must
 * not break the send path, and the watcher's poll fallback still catches the mail.
 *
 * A lower `seq` is dropped, and that clamp is the whole level-triggered contract rather than a
 * tidiness rule. A watcher arms at the value it last read and fires only above it, so a marker
 * that falls is invisible to every watcher already armed higher, and its mail strands until
 * unrelated traffic climbs back past that baseline. Callers cannot be relied on to check: a ring
 * fires whenever a delivery burst settles, and the max pending id at that moment is lower than
 * the last one rung whenever the burst delivered a later row than one still waiting. Enforcing it
 * here rather than at each ring site is what stops the next caller from reintroducing the fall.
 * A garbage or absent marker reads as the missing sentinel and so never blocks a write — a
 * damaged marker heals on the next ring instead of wedging the recipient forever.
 *
 * Returns whether the marker was written: false for an unsafe id, an IO failure, or a `seq` that
 * would not advance the counter.
 */
export function writeDoorbell(
  dbPath: string, id: string, seq: number, pending?: () => PendingNotice[],
): boolean {
  const path = doorbellPath(dbPath, id);
  return writeCounter(path, seq, pending && path ? () => {
    try {
      const rows = pending();
      if (rows.some(row => !isNoticeSender(row.from_id))) return;
      const items = rows.map(({ id, from_id, urgency, prefix }) => ({
        id, sender_id: from_id, urgency, kind: noticeKind(prefix),
      }));
      writeFileSync(`${path}.metadata`, JSON.stringify({ version: 1, mark: seq, items }), { mode: 0o600 });
    } catch {
      // The optional projection cannot stop a legacy counter from advancing.
    }
  } : undefined);
}

function writeCounter(path: string | null, seq: number, beforeWrite?: () => void): boolean {
  if (path === null) return false;
  try {
    mkdirSync(dirname(path), { recursive: true });
    if (readCounter(path, -1) >= seq) return false;
    beforeWrite?.();
    writeFileSync(path, String(seq));
    return true;
  } catch {
    return false;
  }
}

/** The sidecar is advisory and is usable only with the exact observed mark. */
export function readDoorbellMetadata(dbPath: string, id: string, mark: number): DoorbellMetadata | null {
  const path = doorbellPath(dbPath, id);
  if (!path) return null;
  try {
    const fd = openSync(`${path}.metadata`, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 8192) return null;
      const data = JSON.parse(readFileSync(fd, "utf8")) as DoorbellMetadata;
      if (data.version !== 1 || data.mark !== mark || !Array.isArray(data.items)
        || data.items.length < 1 || data.items.length > DOORBELL_METADATA_LIMIT) return null;
      let prior = 0;
      const items: DoorbellNotice[] = [];
      for (const item of data.items) {
        const { id, sender_id, urgency, kind } = item;
        if (!Number.isSafeInteger(id) || id <= prior || typeof sender_id !== "string"
          || !isNoticeSender(sender_id) || !kinds.includes(kind)
          || (urgency !== "interrupt" && urgency !== "normal" && urgency !== "fyi")) return null;
        items.push({ id, sender_id, urgency, kind });
        prior = id;
      }
      if (prior !== mark) return null;
      const drained = readDrainedDoorbell(dbPath, id);
      const unread = items.filter(item => item.id > drained);
      return unread.length ? { version: 1, mark, items: unread } : null;
    } finally { closeSync(fd); }
  } catch { return null; }
}

/**
 * Watcher side: read a recipient's marker counter, or `missing` (default -1) when the marker
 * does not exist yet or is unreadable/garbage. The watcher compares this against the baseline
 * it armed with; a higher value means new mail.
 *
 * The whole file must be one run of digits. parseInt takes a numeric prefix and drops the rest,
 * so "999999junk" read as 999999, and Number.isFinite could not tell: it was handed what parseInt
 * had already salvaged, never the file. That was harmless while nothing compared against the
 * value, and stopped being harmless when writeDoorbell's clamp started refusing any seq at or
 * below it -- a damaged marker then suppressed every ring until the ids passed it, which is the
 * one thing the clamp's contract above promises cannot happen. Deciding it here, on the bytes,
 * is what makes a marker either a whole count or absent, with no third state for the clamp to
 * lock in. Absent rings, so the failure that remains is a spare ring rather than silence.
 */
export function readDoorbell(dbPath: string, id: string, missing = -1): number {
  return readCounter(doorbellPath(dbPath, id), missing);
}

function readCounter(path: string | null, missing: number): number {
  if (path === null) return missing;
  try {
    const raw = readFileSync(path, "utf8").trim();
    if (!/^\d+$/.test(raw)) return missing;
    const n = Number.parseInt(raw, 10);
    return Number.isSafeInteger(n) ? n : missing;
  } catch {
    return missing;
  }
}

/** Only authenticated polling advances the drained counter. A manual watcher
 * defaults to it so mail arriving between a drain and launch remains visible. */
export function writeDrainedDoorbell(dbPath: string, id: string, seq: number): boolean {
  const path = doorbellPath(dbPath, id);
  return writeCounter(path === null ? null : `${path}.drained`, seq);
}

export function readDrainedDoorbell(dbPath: string, id: string): number {
  const path = doorbellPath(dbPath, id);
  return readCounter(path === null ? null : `${path}.drained`, 0);
}

/** The broker's counters for one recipient, as /heartbeat, /peek and /poll-messages return them. */
export function readDoorbellCounters(dbPath: string, id: string): { db_path: string; mark: number; drained: number } {
  // Resolved here, in the broker's working directory, so a relative CLAUDE_PEERS_DB compares truly.
  return { db_path: resolve(dbPath), mark: readDoorbell(dbPath, id, 0), drained: readDrainedDoorbell(dbPath, id) };
}

// The marker directory, not the database file: doorbellDir appends to the configured name, so a
// database symlink still leaves two distinct marker directories.
function canonicalMarkerDir(dbPath: string): string {
  let path = resolve(doorbellDir(dbPath));
  try { path = realpathSync(path); } catch { /* an absent directory keeps its resolved name */ }
  return process.platform === "win32" ? path.replaceAll("\\", "/").toLowerCase() : path;
}

/**
 * Session side: copy the broker's counters into the marker this session's recipe names (#146).
 * A broker started by another OS user, or under another CLAUDE_PEERS_DB, rings a file this
 * session's watcher never reads, and may not be allowed to read. When both paths name the same
 * file, the broker stays its only writer: a second writer could read it mid-truncate and put an
 * older counter back over a newer one. Both writes clamp, so a stale copy cannot lower the
 * session's own file.
 */
export function copyDoorbellCounters(
  dbPath: string, id: string, counters: { db_path: string; mark: number; drained: number } | undefined,
): void {
  if (!counters || typeof counters.db_path !== "string") return; // an older broker sends none
  if (canonicalMarkerDir(dbPath) === canonicalMarkerDir(counters.db_path)) return;
  if (Number.isSafeInteger(counters.mark) && counters.mark > 0) writeDoorbell(dbPath, id, counters.mark);
  if (Number.isSafeInteger(counters.drained) && counters.drained > 0) writeDrainedDoorbell(dbPath, id, counters.drained);
}

/**
 * Drop a recipient's marker when its peer is removed (graceful exit, same-pid re-register, or
 * the dead-pid sweep), so stale markers do not accumulate. Best-effort; a missing file is fine.
 */
export function removeDoorbell(dbPath: string, id: string): void {
  const path = doorbellPath(dbPath, id);
  if (path === null) return;
  for (const file of [path, `${path}.drained`, `${path}.metadata`]) {
    try {
      unlinkSync(file);
    } catch {
      // already gone, or never created — nothing to clean up
    }
  }
}
