#!/usr/bin/env bun
/**
 * claude-peers broker daemon (federated)
 *
 * A singleton HTTP server backed by SQLite.
 * Tracks local peers, syncs with sibling brokers via gossip,
 * and routes messages between local and remote peers.
 */

import { Database } from "bun:sqlite";
import {
  bumpPushFailures,
  bumpsIdleWindow,
  claimForDelivery,
  confirmDelivered,
  countsAsPushFailure,
  DEFAULT_COALESCE_MAX_BYTES,
  DEFAULT_COALESCE_MAX_COUNT,
  DEFAULT_DEFERRAL_ESCALATION_CAP,
  DEFAULT_PUSH_FAILURE_DEMOTION_CAP,
  decideDeferralEscalation,
  decidePushDemotion,
  deliverViaTmux,
  demoteQueuedPushable,
  ensureMessagesTable,
  formatCoalescedPeerPaste,
  formatPeerMessage,
  generateAuthToken,
  generateLeaseToken,
  hasDuePush,
  isFederationRoute,
  isLoopback,
  isMessageDelivered,
  isPidDead,
  makeSpawnTmuxQuery,
  migrateMessagesSchema,
  nextDeliverable,
  pidProbe,
  promoteQueuedForFlush,
  pruneMessages,
  pushAfterFor,
  readPushAfter,
  reclaimIfExpired,
  reclaimLeaklessDelivering,
  releasableQueuedPrefix,
  releaseToQueued,
  reportedPollOnly,
  resetDeliveringOnStart,
  resetPushFailures,
  type TmuxQuery,
} from "./delivery.ts";
import { loadConfig, type SiblingConfig } from "./shared/config.ts";
import { displaySessionName } from "./shared/format-peers.ts";
import { DOORBELL_METADATA_LIMIT, readDoorbell, readDoorbellCounters, removeDoorbell, writeDoorbell, writeDrainedDoorbell } from "./shared/notify.ts";
import { getRepoKey } from "./shared/repo-key.ts";
import type {
  ControlPlaneRequest,
  ForwardMessageRequest,
  ForwardMessageResponse,
  GossipRequest,
  GossipResponse,
  ListPeersRequest,
  Message,
  PeekMessagesRequest,
  PeekMessagesResponse,
  Peer,
  PollMessagesRequest,
  PollMessagesResponse,
  RegisterRequest,
  RegisterResponse,
  SendMessageRequest,
  SendResult,
  Urgency,
} from "./shared/types.ts";
import {
  FORWARD_TIMEOUT_MS,
  LIST_PEERS_SCOPE_ERROR,
  OUTBOX_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  parseListPeersScope,
} from "./shared/types.ts";

const GOSSIP_INTERVAL_MS = 5_000;
const CLEANUP_INTERVAL_MS = 15_000;
export const LOCAL_PEER_TTL_MS = 45_000;
export const LOCAL_PEER_STALE_PRUNE_GRACE_MS = LOCAL_PEER_TTL_MS;
// A gap between cleanup ticks longer than this means the process was frozen (host suspend or a
// long event-loop stall), not merely idle: wall clock jumped forward while surviving MCP servers
// had no chance to heartbeat. Kept comfortably above CLEANUP_INTERVAL_MS (15s) so a normal tick
// never trips it. See advanceStaleGraceFloor.
const SUSPEND_TICK_GAP_MS = LOCAL_PEER_TTL_MS;
const REMOTE_TTL_MS = 30_000;
const DELIVERED_TTL_MS = 60_000;
const QUEUED_MAX_AGE_MS = 24 * 60 * 60_000; // lossy backstop
const GOSSIP_SUMMARY_INTERVAL_MS = 5 * 60_000;

// --- Exported testable functions (no side effects) ---

export function generatePeerId(prefix: string): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let id = `${prefix}-`;
  for (let i = 0; i < 8; i++) {
    id += chars[Math.floor(Math.random() * chars.length)];
  }
  return id;
}

export function isAllowedIp(ip: string, allowList: string[]): boolean {
  const normalized = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
  return allowList.includes(normalized);
}

export function mergeGossipPeers(
  db: Database, peers: Peer[], machine: string, tailscaleIp: string
): void {
  const upsert = db.prepare(`
    INSERT OR REPLACE INTO remote_peers
      (id, machine, tailscale_ip, pid, cwd, git_root, tty, summary, name, registered_at, last_seen)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const now = new Date().toISOString();
  for (const p of peers) {
    upsert.run(p.id, machine, tailscaleIp, p.pid, p.cwd,
      p.git_root, p.tty, p.summary, p.name ?? null, p.registered_at, now);
  }
}

export function pruneRemotePeers(db: Database, ttlMs: number): number {
  const cutoff = new Date(Date.now() - ttlMs).toISOString();
  const result = db.run("DELETE FROM remote_peers WHERE last_seen < ?", [cutoff]);
  return result.changes;
}

export function isLocalPeerStale(lastSeen: string, ttlMs = LOCAL_PEER_TTL_MS, nowMs = Date.now()): boolean {
  const seenMs = Date.parse(lastSeen);
  return Number.isFinite(seenMs) && seenMs < nowMs - ttlMs;
}

export function isLocalPeerStalePrunable(
  lastSeen: string,
  brokerStartedAtMs: number,
  nowMs = Date.now(),
  ttlMs = LOCAL_PEER_TTL_MS,
  pruneGraceMs = LOCAL_PEER_STALE_PRUNE_GRACE_MS,
): boolean {
  const seenMs = Date.parse(lastSeen);
  if (!Number.isFinite(seenMs)) return false;
  const staleAtMs = seenMs + ttlMs;
  if (nowMs <= staleAtMs) return false;
  const earliestPruneMs = Math.max(staleAtMs, brokerStartedAtMs) + pruneGraceMs;
  return nowMs >= earliestPruneMs;
}

// Stale-prune grace is anchored on a floor (broker start, so a peer that was already stale when
// this broker booted still gets a full grace window). A process freeze longer than the TTL breaks
// that anchor: on the first resumed tick a live peer's staleAtMs is already in the past, so it
// would be pruned before its due heartbeat runs, deleting the peer and its queued mail. Detect the
// freeze as an oversized gap between cleanup ticks and, when seen, advance the floor to now so
// every peer gets a fresh grace window — the same protection broker restart already gives.
export function advanceStaleGraceFloor(
  prevFloorMs: number,
  lastTickMs: number,
  nowMs: number,
  suspendGapMs: number,
): number {
  return nowMs - lastTickMs > suspendGapMs ? nowMs : prevFloorMs;
}

export function shouldPruneLocalPeer(
  { deadPid, staleHeartbeat, stalePruneReady }: {
    deadPid: boolean;
    staleHeartbeat: boolean;
    stalePruneReady: boolean;
  },
): boolean {
  if (deadPid) return true;
  // A stale heartbeat first quarantines a live peer from list/send/gossip. Delete it only after
  // an extra grace window, so transient sleep/stall gaps can heartbeat and keep their mail/token.
  if (staleHeartbeat && stalePruneReady) return true;
  return false;
}

export function validateControlPlaneBody(path: string, body: unknown): Response | null {
  if (path === "/list-peers") {
    const parsed = parseListPeersScope(body);
    return "error" in parsed
      ? Response.json({ ok: false, error: parsed.error }, { status: 400 })
      : null;
  }
  const requiredFields = path === "/send-message"
    ? ["from_id", "to_id", "text"]
    : path === "/forward-message"
      ? ["from_id", "to_id", "text", "from_machine"]
      : [];
  if (requiredFields.length === 0) return null;
  const values = body && typeof body === "object"
    ? body as Record<string, unknown>
    : {};
  for (const field of requiredFields) {
    const value = values[field];
    if (field === "to_id") {
      if (value === undefined) {
        return Response.json({ ok: false, error: "to_id is required" }, { status: 400 });
      }
      if (typeof value !== "string" || value.trim().length === 0) {
        return Response.json(
          { ok: false, error: "to_id must be a non-empty string" },
          { status: 400 },
        );
      }
    } else if (typeof value !== "string") {
      return Response.json({ ok: false, error: `${field} is required` }, { status: 400 });
    }
  }
  // A forward_id keys the receiver's dedupe table; a sender broker makes 32 hex characters.
  if (path === "/forward-message" && values.forward_id !== undefined
    && (typeof values.forward_id !== "string" || !/^[0-9a-f]{32}$/.test(values.forward_id))) {
    return Response.json({ ok: false, error: "forward_id must be 32 lowercase hex characters" }, { status: 400 });
  }
  return null;
}

export function resolveTargetSibling(
  db: Database, toId: string, siblings: SiblingConfig[]
): SiblingConfig | null {
  const remote = db.query("SELECT machine FROM remote_peers WHERE id = ?").get(toId) as
    { machine: string } | null;
  if (!remote) return null;
  // Match case-insensitively: the sibling config and the remote's gossiped machine
  // name come from independently-edited config files, so casing can drift (e.g. a
  // sibling configured "node-d" vs a broker that broadcasts "NODE-D"). A case-sensitive
  // compare here silently drops delivery as "Peer not found" while the peer still
  // shows in list_peers. See issue #17.
  const target = remote.machine.toLowerCase();
  return siblings.find(s => s.machine.toLowerCase() === target) ?? null;
}

export type PeerRefResolution =
  | { kind: "match"; id: string }
  | { kind: "ambiguous"; ids: string[] }
  | { kind: "none" };

// Resolve a send target reference (issue #38, address-by-name) to a single peer id.
// An exact peer-id match always wins: id addressing is unambiguous and must never be
// shadowed by a session name that happens to equal some peer's id. Otherwise resolve by
// session name, keyed on the form of the ref:
//   - A ref that already equals its own displayed handle (the copy-from-list case) is judged
//     at the handle level: every peer that renders as that handle is a candidate, so a handle
//     two peers share is ambiguous even when it also equals one peer's literal full name —
//     the shown handle can't distinguish them, so refuse rather than silently pick one.
//   - A longer or re-spaced ref (a full name the user typed) prefers an exact full-name match,
//     so a unique full name stays addressable even when it collapses to a handle shared with
//     another long name; it falls back to the handle set only when no name matches exactly.
// One match resolves, several is ambiguous (the caller must fall back to a peer id), and no
// match is none. A null/empty or whitespace-only ref never matches, so an unnamed session stays
// unaddressable by name but still reachable by id. Candidates may list the same id twice (a
// local session and its gossiped remote copy), so matches are de-duplicated by id before the
// single-vs-ambiguous decision.
export function resolvePeerRef(
  candidates: { id: string; name: string | null }[],
  ref: string,
): PeerRefResolution {
  if (candidates.some((c) => c.id === ref)) return { kind: "match", id: ref };
  const target = displaySessionName(ref);
  if (target.length === 0) return { kind: "none" };
  const idsWhere = (pred: (name: string) => boolean) => [
    ...new Set(candidates.filter((c) => !!c.name && pred(c.name)).map((c) => c.id)),
  ];
  const byHandle = idsWhere((name) => displaySessionName(name) === target);
  let ids: string[];
  if (ref === target) {
    ids = byHandle;
  } else {
    const exact = idsWhere((name) => name === ref);
    ids = exact.length > 0 ? exact : byHandle;
  }
  if (ids.length > 1) return { kind: "ambiguous", ids };
  const [only] = ids;
  return only === undefined ? { kind: "none" } : { kind: "match", id: only };
}

// Project a peer down to the fields that may cross a machine boundary. The local-only delivery
// coordinates (tmux_pane, tmux_socket, delivery_kind) must never leave this host (see
// shared/types.ts). The federated fields are listed explicitly so a future local-only column is
// excluded by default instead of silently riding along in a gossip payload to every sibling.
export function toGossipPeer(p: Peer): Peer {
  return {
    id: p.id, pid: p.pid, machine: p.machine, tailscale_ip: p.tailscale_ip,
    cwd: p.cwd, git_root: p.git_root, tty: p.tty, summary: p.summary,
    // name is a public handle, not a delivery coordinate, so it federates like summary.
    name: p.name ?? null,
    registered_at: p.registered_at, last_seen: p.last_seen,
  };
}

export function selectGossipPeers(peers: Peer[]): Peer[] {
  return peers
    .filter(p => !isPidDead(pidProbe(p.pid)))
    .filter(p => !isLocalPeerStale(p.last_seen, LOCAL_PEER_TTL_MS))
    .map(toGossipPeer);
}

// Strip the secret capability token before a peer crosses the /list-peers boundary. That route is
// token-exempt (read-only browsing), so serializing the token column `SELECT *` reads off the row
// would hand any loopback caller every peer's credential — enough to impersonate it on the gated
// routes. The local-only tmux coordinates a lister saw before stay (they are loopback data; gossip
// strips them via its own allow-list projection, toGossipPeer). token is not on the Peer type, so
// the cast names the runtime-only column the destructure removes.
export function stripToken(p: Peer): Peer {
  const { token: _token, ...rest } = p as Peer & { token?: string | null };
  return rest;
}

export interface GossipFailureState {
  firstFailureAt: number;
  lastSummaryAt: number;
  failureCount: number;
}

export interface GossipLogResult {
  state: GossipFailureState | null;
  logLine: string | null;
}

function formatGossipDuration(ms: number): string {
  if (ms < 60_000) return `${Math.floor(ms / 1000)}s`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m`;
  return `${(ms / 3_600_000).toFixed(1)}h`;
}

export function recordGossipResult(
  prev: GossipFailureState | null,
  succeeded: boolean,
  errorMessage: string,
  machine: string,
  now: number,
  summaryIntervalMs: number,
): GossipLogResult {
  if (succeeded) {
    if (prev === null) return { state: null, logLine: null };
    const duration = formatGossipDuration(now - prev.firstFailureAt);
    const noun = prev.failureCount === 1 ? "failure" : "failures";
    return {
      state: null,
      logLine: `Gossip to ${machine} recovered after ${prev.failureCount} ${noun} over ${duration}`,
    };
  }
  if (prev === null) {
    return {
      state: { firstFailureAt: now, lastSummaryAt: now, failureCount: 1 },
      logLine: `Gossip to ${machine} failed: ${errorMessage}`,
    };
  }
  const newCount = prev.failureCount + 1;
  if (now - prev.lastSummaryAt >= summaryIntervalMs) {
    const duration = formatGossipDuration(now - prev.firstFailureAt);
    return {
      state: { ...prev, failureCount: newCount, lastSummaryAt: now },
      logLine: `Gossip to ${machine} still failing: ${newCount} failures over ${duration} (latest: ${errorMessage})`,
    };
  }
  return {
    state: { ...prev, failureCount: newCount },
    logLine: null,
  };
}

// --- Main: only runs when executed directly (not imported by tests) ---

if (import.meta.main) {
  const config = loadConfig();
  const PORT = config.port;
  const DB_PATH = config.db_path;
  const LOCAL_STALE_PRUNE_GRACE_MS = (() => {
    const v = parseInt(process.env.CLAUDE_PEERS_STALE_PRUNE_GRACE_MS ?? "", 10);
    return Number.isFinite(v) && v >= 0 ? v : LOCAL_PEER_STALE_PRUNE_GRACE_MS;
  })();

  // --- Database setup ---
  const brokerStartedAtMs = Date.now();
  // Floor the stale-prune grace at broker start, then advance it past a detected process freeze
  // (see advanceStaleGraceFloor). lastCleanupTickMs tracks the previous sweep so the gap is visible.
  let staleGraceFloorMs = brokerStartedAtMs;
  let lastCleanupTickMs = brokerStartedAtMs;
  const db = new Database(DB_PATH);
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA busy_timeout = 3000");

  db.run(`CREATE TABLE IF NOT EXISTS peers (
    id TEXT PRIMARY KEY, pid INTEGER NOT NULL, machine TEXT NOT NULL,
    tailscale_ip TEXT NOT NULL, cwd TEXT NOT NULL, git_root TEXT, repo_key TEXT, tty TEXT,
    summary TEXT NOT NULL DEFAULT '', name TEXT, registered_at TEXT NOT NULL, last_seen TEXT NOT NULL,
    tmux_pane TEXT, tmux_socket TEXT, delivery_kind TEXT NOT NULL DEFAULT 'none', token TEXT
  )`);
  // Upgrade a legacy peers table that predates the delivery columns (and the auth token).
  // A NULL token is a pre-v3 row: it can never match a presented token, so it authenticates
  // only under CLAUDE_PEERS_ALLOW_UNSIGNED until the session re-registers and is minted one.
  // A NULL name is a row from before the session-name column: it lists as an unnamed peer
  // until the session re-registers and reports its name.
  // A NULL repo_key is a row from before repo-scoped worktree grouping. Backfill live persisted
  // rows below, and derive the key for keyless legacy registrations in handleRegister.
  for (const [col, type] of [["name","TEXT"],["tmux_pane","TEXT"],["tmux_socket","TEXT"],["delivery_kind","TEXT NOT NULL DEFAULT 'none'"],["token","TEXT"],["repo_key","TEXT"]] as const) {
    const present = (db.query("PRAGMA table_info(peers)").all() as { name: string }[]).some((c) => c.name === col);
    if (!present) db.run(`ALTER TABLE peers ADD COLUMN ${col} ${type}`);
  }

  db.run(`CREATE TABLE IF NOT EXISTS remote_peers (
    id TEXT PRIMARY KEY, machine TEXT NOT NULL, tailscale_ip TEXT NOT NULL,
    pid INTEGER NOT NULL, cwd TEXT NOT NULL, git_root TEXT, tty TEXT,
    summary TEXT NOT NULL DEFAULT '', name TEXT, registered_at TEXT NOT NULL, last_seen TEXT NOT NULL
  )`);
  // Add the gossiped session name to a remote_peers table created before it existed, so a
  // sibling broker's names persist across a local broker upgrade.
  for (const [col, type] of [["name","TEXT"]] as const) {
    const present = (db.query("PRAGMA table_info(remote_peers)").all() as { name: string }[]).some((c) => c.name === col);
    if (!present) db.run(`ALTER TABLE remote_peers ADD COLUMN ${col} ${type}`);
  }

  ensureMessagesTable(db);
  migrateMessagesSchema(db);
  // Cross-machine outbox (#147). A forward the sibling did not answer stays here, oldest first by
  // rowid, until a retry after a successful gossip gets an answer. forward_seen is the receiving
  // side: one row per forward_id already inserted, so a retry after a lost reply is not inserted
  // twice. forward_seen rows are never pruned: an outbox row can outlive any retention period
  // during a long link loss, and its retry must still find the seen row.
  db.run(`CREATE TABLE IF NOT EXISTS outbox (
    forward_id TEXT PRIMARY KEY, sibling_machine TEXT NOT NULL, from_id TEXT NOT NULL,
    to_id TEXT NOT NULL, text TEXT NOT NULL, urgency TEXT NOT NULL, created_at TEXT NOT NULL
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS forward_seen (
    forward_id TEXT PRIMARY KEY, message_id INTEGER NOT NULL
  )`);
  const requeued = resetDeliveringOnStart(db);
  if (requeued > 0) console.error(`[claude-peers broker] requeued ${requeued} orphaned delivering row(s) on start`);

  // --- Prepared statements ---
  const insertPeer = db.prepare(`
    INSERT INTO peers (id, pid, machine, tailscale_ip, cwd, git_root, repo_key, tty, summary, name, registered_at, last_seen, tmux_pane, tmux_socket, delivery_kind, token)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const tokenForPeer = db.prepare("SELECT token FROM peers WHERE id = ?");
  const updateLastSeen = db.prepare("UPDATE peers SET last_seen = ? WHERE id = ?");
  const updateSummary = db.prepare("UPDATE peers SET summary = ? WHERE id = ?");
  const deletePeer = db.prepare("DELETE FROM peers WHERE id = ?");
  const selectAllPeers = db.prepare("SELECT * FROM peers");
  const selectPeersByDirectory = db.prepare("SELECT * FROM peers WHERE cwd = ?");
  const selectPeersByRepoKey = db.prepare(
    "SELECT * FROM peers WHERE repo_key = ? OR (repo_key IS NULL AND git_root = ?)",
  );
  // Kept for pre-v10 callers that send git_root and no repo_key (see the repo scope case).
  const selectPeersByGitRoot = db.prepare("SELECT * FROM peers WHERE git_root = ?");
  const selectAllRemotePeers = db.prepare("SELECT * FROM remote_peers");
  const updateRepoKey = db.prepare("UPDATE peers SET repo_key = ? WHERE id = ? AND repo_key IS NULL");
  const insertMessage = db.prepare(
    "INSERT INTO messages (from_id, to_id, text, sent_at, urgency, push_after) VALUES (?, ?, ?, ?, ?, ?)"
  );

  // A protocol-9 server can survive a broker upgrade without re-registering. Derive the common
  // git dir for those persisted rows now so a v10 peer in another linked worktree can find them.
  for (const peer of db.query("SELECT id, cwd FROM peers WHERE repo_key IS NULL").all() as { id: string; cwd: string }[]) {
    const repoKey = await getRepoKey(peer.cwd);
    if (repoKey) updateRepoKey.run(repoKey, peer.id);
  }
  // Poll reads pending (queued OR delivering) in id order so it can stop at an in-flight head
  // and never release a younger message ahead of an older one a tmux send still owns.
  // Project the public Message columns explicitly (not SELECT *) so storage-only columns such
  // as channel_push_attempts never ride the row object out through PollMessagesResponse.
  const selectPendingForPoll = db.prepare(
    "SELECT id, from_id, to_id, text, sent_at, delivery_state, lease_expires_at, lease_token, urgency, push_after FROM messages WHERE to_id = ? AND delivery_state IN ('queued','delivering') ORDER BY id ASC"
  );
  const selectPendingForPush = db.prepare(
    "SELECT id, from_id, to_id, text, sent_at, delivery_state, lease_expires_at, lease_token, urgency, push_after FROM messages WHERE to_id = ? AND delivery_state IN ('queued','delivering') AND push_after IS NOT NULL ORDER BY id ASC LIMIT ?"
  );
  const markPolled = db.prepare(
    "UPDATE messages SET delivery_state = 'delivered', lease_expires_at = NULL, lease_token = NULL WHERE id = ? AND delivery_state = 'queued'"
  );
  const deleteUndeliveredForPeer = db.prepare(
    "DELETE FROM messages WHERE to_id = ? AND delivery_state != 'delivered'"
  );
  // /peek (issue #49): the recipient's pending backlog as a count + max id, never touching
  // delivery_state. The read equivalent of selectPendingForPoll without markPolled, and the
  // source of the doorbell marker counter (max pending id).
  const peekPending = db.prepare(
    "SELECT COUNT(*) AS count, MAX(id) AS max_id FROM messages WHERE to_id = ? AND delivery_state IN ('queued','delivering')"
  );
  const doorbellPending = db.prepare<{ id: number; from_id: string; urgency: Urgency; prefix: string }, [string, number]>(
    "SELECT id, from_id, urgency, substr(text, 1, 256) AS prefix FROM messages WHERE to_id = ? AND delivery_state = 'queued' ORDER BY id LIMIT ?"
  );
  // Is a delivery lease open for this recipient? The doorbell asks so it can withhold a ring that
  // a poll could not honour (see ringDoorbellAfterSettle). Deliberately counts ANY 'delivering'
  // row, expired lease or not: releasableQueuedPrefix stops at the first row that is not 'queued'
  // without consulting the deadline, so an expired lease blocks the poll just as hard. The bell
  // must ask exactly the question the poll answers, not a more optimistic one.
  const countDeliveringForPeer = db.prepare(
    "SELECT COUNT(*) AS n FROM messages WHERE to_id = ? AND delivery_state = 'delivering'"
  );
  // The rows nextDeliverable would take, so the rows a poll-only one can be claimed ahead of.
  // Callers pair this with isPushableTarget rather than reading it alone: push_after is set from
  // urgency alone at insert, never from the target, so a peer this host cannot push to also
  // holds normal and interrupt rows carrying a push_after that nothing will ever act on.
  //
  // Present, not due. Narrowing this to "push_after <= now" reads better -- a row that is not
  // due starts no burst, so a poll-only row behind it waits out the push_delay_ms (120s) for a
  // delay it has no part in -- but it trades a bounded wait for an unbounded strand. Ringing
  // announces the max pending id, and the marker only ever grows. If the older push comes due
  // between that ring and the woken session's poll, the poll stops at the now-delivering head
  // (releasableQueuedPrefix), returns nothing, and re-arms at the id just rung. The settle then
  // rings that same id and the clamp refuses it, so the poll-only row is silent until unrelated
  // mail happens past it. The 120s wait ends in a correct ring; this does not end.
  //
  // So the question is whether a push exists at all, not whether it is due yet: any pushable row
  // can be claimed ahead of the poll-only one, and a ring is only safe once none can.
  const countPushableQueued = db.prepare(
    "SELECT COUNT(*) AS n FROM messages WHERE to_id = ? AND delivery_state = 'queued' AND push_after IS NOT NULL"
  );
  // Every recipient holding queued mail, for the startup reconcile below, which offers each one
  // to the bell's own rule. Selecting the poll-only rows here instead asked half the question:
  // isPollOnly is (push_after === null) OR (the target is not pushable), and push_after is set
  // from urgency alone at insert, never from the target -- so "push_after IS NULL" cannot see
  // the one backlog nothing will ever push.
  const selectQueuedRecipients = db.prepare(
    "SELECT DISTINCT to_id FROM messages WHERE delivery_state = 'queued'"
  );

  // In-memory delivery guards (this process only). Declared up here, before
  // cleanStalePeers, so the sweep can skip a recipient that is mid-delivery;
  // deliverNext (further down) is what populates them.
  const activeRowIds = new Set<number>();
  const recipientsInFlight = new Set<string>();
  // Consecutive not-ready deferrals per recipient, for the stuck-pane escalation (issue #42).
  // A readiness-deferred attempt increments the recipient's streak; it resets on any delivered
  // (or otherwise-not-deferred) tmux attempt, on a poll (handlePollMessages — the recipient is
  // alive and draining mail through the floor), and on peer removal (deletePeerAndMail).
  // Unknown layouts also track an unmixed streak for the same queue head. A dialog, shell,
  // or new queue head starts that layout count over.
  const deferralStreaks = new Map<string, {
    count: number;
    unverifiedLayout?: { rowId: number; count: number };
  }>();
  // delivery's lease must resolve first (see removePeerOrDefer); deliverNext's finally
  // drains this set the instant the lease frees.
  const pendingPeerDeletes = new Set<string>();

  // Probed once, lazily: a host without tmux can never auto-push, and spawning `tmux -V` on a
  // host that has no tmux recipient would be wasted work. Declared up here with the other
  // process-lifetime state, not beside tmuxAvailable further down, because the startup reconcile
  // below reaches it through isPushableTarget. Function declarations hoist but a `let` does not:
  // read from a startup statement while the declaration still sits below, this is a temporal
  // dead zone throw that kills the broker before it listens — and it would land on exactly the
  // persisted tmux backlog the reconcile exists to repair.
  let tmuxPresent: boolean | null = null;
  function tmuxAvailable(): boolean {
    if (tmuxPresent === null) {
      try { tmuxPresent = Bun.spawnSync(["tmux", "-V"]).exitCode === 0; }
      catch { tmuxPresent = false; }
    }
    return tmuxPresent;
  }

  // Delete a peer's row and all its undelivered mail. A peer id is ephemeral (a fresh
  // generatePeerId per session, never reused), so once the session is gone (unregister)
  // or replaced (same-pid re-register) its undelivered mail is addressed to an id nothing
  // will ever poll — removing it is the documented model, not message loss.
  function deletePeerAndMail(id: string): void {
    deleteUndeliveredForPeer.run(id);
    deletePeer.run(id);
    deferralStreaks.delete(id);
    // The peer id is gone for good (never reused), so its doorbell marker is now stale; drop it
    // so markers do not accumulate across sessions. Best-effort — a missing file is fine.
    removeDoorbell(DB_PATH, id);
  }

  // Ring the doorbell for a recipient nothing will push its pending mail to: record that it has
  // mail up to its max pending id. A watcher armed via `cli.ts doorbell` wakes within seconds; a
  // session with no watcher is unaffected (the write lands in an unwatched file) and still drains
  // on its next check_messages. A recipient whose backlog WILL be pushed is skipped — the push is
  // the wake, and a bell would only duplicate it. Best-effort and never throws into the send path:
  // writeDoorbell swallows its own IO errors, and the lookups here are primary-key hits.
  //
  // The marker means "your mail is readable up to here", not "it exists up to here". A poll
  // releases only the contiguous queued prefix, stopping at an in-flight head to preserve
  // ordering, so ringing while an older row is mid-push spends the counter's one advance on
  // mail the woken session cannot read: it polls, gets nothing, re-arms at the new value, and
  // — since a poll-only row is never pushed and nothing writes the marker again — the row
  // strands until unrelated mail happens to ring. Hence the open-lease guard below, and the
  // burst scope (withDeliveryBurst) that decides WHEN this may be called at all.
  //
  // A delivery_kind='none' recipient — the doorbell's original case — cannot be blocked here:
  // deliverNext bails at !isPushableTarget, so none of its rows ever enter 'delivering' and
  // its poll always drains. Only a tmux recipient, which the poll-only union brought into the
  // bell's scope, can hold the lease that blocks the prefix.
  function ringDoorbellAfterSettle(toId: string): void {
    if ((countDeliveringForPeer.get(toId) as { n: number }).n > 0) return;
    const pending = peekPending.get(toId) as { count: number; max_id: number | null };
    if (pending.max_id === null) return;
    // A queued push is a lease this host has not opened yet but will: push_after lapsing fires
    // nothing by itself, so the next heartbeat or send to reach deliverNext is what claims the
    // row, and the poll THIS bell triggers then stops at that now-in-flight head and returns
    // nothing. So withhold, and let that push's own settle ring
    // once its row is gone and the marker can mean what it says. A marker spent on mail the poll
    // cannot reach strands the row behind it until unrelated mail happens to ring, because the
    // session re-arms at the value the settle then rewrites and writeDoorbell clamps the repeat.
    //
    // What bounds the silence is the push LEAVING the queue, which is not the same as the push
    // delay lapsing: releaseToQueued requeues a failed attempt with its push_after intact, so a
    // pane whose send-keys keeps failing would hold this guard closed on every heartbeat and the
    // poll-only mail behind it would never be announced (issue #70). Ringing anyway is no fix at
    // this layer — for the reason above, the marker would be spent on mail the poll cannot reach —
    // so the bound comes from the push path instead: after PUSH_FAILURE_DEMOTION_CAP consecutive
    // failed sends notePushFailure clears the row's push_after, the row leaves the pushable
    // channel, and this guard opens on that same burst's settle.
    //
    // Past this test, every pending row is one a poll releases now and nothing will intervene:
    // no lease is open, and none is coming. That is the marker's whole promise, so asking
    // separately whether a poll-only row is waiting would be redundant -- with nothing delivering
    // and no push queued, pending mail IS poll-only mail. A recipient this host cannot push to
    // reaches the write for the same reason: deliverNext bails at !isPushableTarget, so no row
    // of its can ever take a lease.
    if (isPushableTarget(peerDelivery(toId))
      && (countPushableQueued.get(toId) as { n: number }).n > 0) return;
    writeDoorbell(DB_PATH, toId, pending.max_id, pending.count <= DOORBELL_METADATA_LIMIT
      ? () => doorbellPending.all(toId, DOORBELL_METADATA_LIMIT)
      : undefined);
  }

  // How many delivery drivers are currently working a recipient: deliverNext itself, plus any
  // drain loop a caller runs on top of it. The bell may only ring as the last one leaves.
  //
  // "Is a lease open right now?" is the wrong question, because the answer goes stale the moment
  // the asker opens one. Both drivers did exactly that: the insert path rang and THEN called
  // deliverNext, and deliverNext rang from its own finally while the caller's drain loop still
  // had older pushable rows to claim. Either way the marker lands on an id the poll cannot
  // reach; the woken session polls, gets nothing, and re-arms at that value (cli.ts arms at the
  // marker's current value, not at what it drained), so when the settle rewrites the same
  // max-pending id there is no advance and no second wake — the poll-only row strands until
  // unrelated mail rings.
  //
  // Counting the drivers instead of the leases makes that window unrepresentable. At zero, no
  // lease is open and none is coming from this host, so every pending row is queued and the
  // marker's promise ("readable up to here") is exactly what a poll would honour. Every path
  // that may claim a lease declares itself here, so a ring can never land mid-burst.
  const deliveryDrivers = new Map<string, number>();

  async function withDeliveryBurst<T>(toId: string, work: () => Promise<T>): Promise<T> {
    deliveryDrivers.set(toId, (deliveryDrivers.get(toId) ?? 0) + 1);
    try {
      return await work();
    } finally {
      const left = (deliveryDrivers.get(toId) ?? 1) - 1;
      if (left > 0) {
        deliveryDrivers.set(toId, left);
      } else {
        deliveryDrivers.delete(toId);
        // Safe on the teardown path too: deletePeerAndMail has already dropped this peer's
        // pending rows, so max_id is NULL and the ring is a no-op rather than recreating the
        // marker file it just removed.
        ringDoorbellAfterSettle(toId);
      }
    }
  }


  // Remove a peer now, or defer until its in-flight delivery's lease resolves. Deleting the
  // peer row mid-delivery strands the attempt: peerStillLive() would fail against the missing
  // row, releaseToQueued would requeue under a deleted id, and nothing could drain that row
  // before the 24h prune. Both teardown paths (graceful /unregister and same-pid re-register)
  // route through here so the active-lease invariant is total. cleanStalePeers is a backstop
  // for the dead-pid case; the deferred delete itself is drained by deliverNext's finally.
  function removePeerOrDefer(id: string): void {
    if (recipientsInFlight.has(id)) pendingPeerDeletes.add(id);
    else deletePeerAndMail(id);
  }

  // --- Clean dead peers ---
  function cleanStalePeers() {
    const peers = db.query("SELECT id, pid, last_seen FROM peers").all() as { id: string; pid: number; last_seen: string }[];
    const nowMs = Date.now();
    // If the loop was frozen longer than a TTL, treat the resumed tick as a time jump and refresh
    // the grace floor so a survivor is not reaped before its heartbeat catches up (issue #29).
    staleGraceFloorMs = advanceStaleGraceFloor(staleGraceFloorMs, lastCleanupTickMs, nowMs, SUSPEND_TICK_GAP_MS);
    lastCleanupTickMs = nowMs;
    for (const peer of peers) {
      // A dead PID prunes immediately. A stale heartbeat quarantines the peer first; after one
      // extra grace window, treat it as wedged and delete its now-unreachable mail instead of
      // leaving it for the 24h lossy queue backstop.
      const deadPid = isPidDead(pidProbe(peer.pid));
      const staleHeartbeat = isLocalPeerStale(peer.last_seen, LOCAL_PEER_TTL_MS, nowMs);
      const stalePruneReady = isLocalPeerStalePrunable(
        peer.last_seen, staleGraceFloorMs, nowMs, LOCAL_PEER_TTL_MS, LOCAL_STALE_PRUNE_GRACE_MS,
      );
      if (!shouldPruneLocalPeer({ deadPid, staleHeartbeat, stalePruneReady })) continue;
      // Never delete a recipient's rows while one of its messages is mid-delivery:
      // deliverNext awaits the tmux spawn, and deleting the 'delivering' row out from
      // under it would corrupt the lease and could drop a message the pane already
      // received. Defer this peer to the next sweep, after the attempt finishes.
      if (recipientsInFlight.has(peer.id)) continue;
      deletePeerAndMail(peer.id);   // same two deletes, plus the deferralStreaks cleanup
    }
    pruneRemotePeers(db, REMOTE_TTL_MS);
    const pruned = pruneMessages(db, { deliveredTtlMs: DELIVERED_TTL_MS, queuedMaxAgeMs: QUEUED_MAX_AGE_MS, nowMs: Date.now() });
    if (pruned.queuedPruned > 0) console.error(`[claude-peers broker] dropped ${pruned.queuedPruned} over-age queued message(s) (lossy backstop)`);
    // Issue #10: a delivering row with no lease has no live claim and jams its recipient's
    // head-of-line. The delivery path only reclaims it for a live tmux recipient — deliverNext
    // returns "queued" at its backend gate before reaching reclaimIfExpired, and a poll stops at
    // the delivering head — so for a pull-only recipient the orphan would sit until a restart.
    // Reclaim it here (the sweep has no backend gate) and log loudly. A NULL-lease delivering row
    // has no live attempt (claimForDelivery sets state and lease atomically), so this is always
    // safe; it never throws, since a throw in the sweep would itself wedge delivery.
    const reclaimed = reclaimLeaklessDelivering(db);
    if (reclaimed > 0) console.error(`[claude-peers broker] reclaimed ${reclaimed} leaseless delivering row(s) to queued (issue #10 orphan)`);
  }
  cleanStalePeers();

  // --- Delivery context ---
  const LEASE_MS = 5_000;        // > the 2s tmux attempt timeout
  const TMUX_TIMEOUT_MS = 2_000;
  const MAX_HEARTBEAT_DRAIN = 50; // upper bound on tmux attempts per heartbeat; one attempt may be a batch
  const DEFERRAL_ESCALATION_CAP = DEFAULT_DEFERRAL_ESCALATION_CAP; // not-ready deferrals before a stuck pane escalates (#42)
  const PUSH_FAILURE_DEMOTION_CAP = DEFAULT_PUSH_FAILURE_DEMOTION_CAP; // failed pushes of one row before it goes poll-only (#70)
  // Deliveries currently being attempted. Read by the retire-drain (Task 9) and the
  // empty-broker self-exit (Task 14) so the broker never exits mid-delivery.
  let inFlightDeliveries = 0;
  // Outbound cross-machine /forward-message sends in progress. A forward is delivery work
  // the same way a tmux inject is, so the shutdown predicate must count it too — otherwise
  // retire / idle self-exit would stop the server and exit while handleSendMessage is still
  // awaiting the forward fetch, dropping the message before it reaches the sibling. The retire
  // drain deadline covers the full FORWARD_TIMEOUT_MS so a slow-but-successful forward (a busy
  // sibling, a laggy link) is not cut off at the deadline while it would still have landed; a
  // forward that never completes is bounded by its own abort and frees the counter then.
  let inFlightForwards = 0;
  function hasWorkInFlight(): boolean {
    return inFlightDeliveries > 0 || inFlightForwards > 0;
  }
  let retiring = false;
  let httpServer: ReturnType<typeof Bun.serve> | null = null;

  // Idle self-exit config (see maybeIdleExit). 0 / absent / non-numeric = disabled, so a
  // systemd-supervised broker (Restart=always) never self-exits into a restart loop; the
  // server.ts auto-launcher opts in with a positive value so an unmanaged broker reaps
  // itself instead of leaking a process. lastActivityAt is bumped only on local control-plane
  // POSTs; /health probes (a GET) and sibling federation traffic (/gossip, /forward-message)
  // deliberately do not count, so neither a liveness poll nor a chatty sibling can keep an
  // otherwise locally-idle broker alive.
  const IDLE_EXIT_MS = (() => {
    const v = parseInt(process.env.CLAUDE_PEERS_IDLE_EXIT_MS ?? "0", 10);
    return Number.isFinite(v) && v > 0 ? v : 0;
  })();
  // Grace flag for the v2->v3 upgrade window: when set, the broker accepts an *unsigned*
  // (missing-token) mutating request and treats the principal as legacy-unsigned, so live
  // sessions on an old server keep working while they re-register on v3. A *wrong* token
  // still 401s under the flag — grace forgives only the absence of proof, never a forgery.
  const ALLOW_UNSIGNED = process.env.CLAUDE_PEERS_ALLOW_UNSIGNED === "1";
  let lastActivityAt = Date.now();

  async function retire(): Promise<void> {
    if (retiring) return;            // idempotent: a second /retire (or signal) is a no-op
    retiring = true;                 // new register/send/forward/heartbeat now refused
    // Yield to the I/O event loop (a macrotask boundary) so Bun can flush the /retire
    // response before we stop the server. A microtask yield (Promise.resolve) would not
    // suffice — TCP writes only flush between macrotasks, not between microtasks.
    await new Promise((r) => setTimeout(r, 50));
    // Wait out the longest in-flight attempt before tearing down: a tmux send (2s) or a
    // cross-machine forward (FORWARD_TIMEOUT_MS, the larger), plus a small margin for the
    // attempt to settle and the next poll to observe the drained counter. The loop still
    // exits early the moment hasWorkInFlight() clears, so a quiet broker retires at once.
    const deadline = Date.now() + FORWARD_TIMEOUT_MS + 1_000;
    while (hasWorkInFlight() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    clearInterval(gossipTimer);
    clearInterval(cleanupTimer);
    if (idleTimer) clearInterval(idleTimer);
    try { await gossipToSiblings([]); } catch {}
    httpServer?.stop(true);
    db.close();
    process.exit(0);
  }

  // The single tmux seam for delivery: it pipes stdout, which both stages of a send need — the
  // pre-send readiness probe reads the pane's foreground command, and the guarded inject reads
  // which branch tmux took (#44). It kills anything that outlives TMUX_TIMEOUT_MS, so a hung tmux
  // cannot block delivery, and reports that it did so: a killed process resolves 128+signal,
  // which the delivery path would otherwise read as the pane refusing the keystrokes and hold
  // against the row's #70 streak (see makeSpawnTmuxQuery).
  const realTmuxQuery: TmuxQuery = makeSpawnTmuxQuery(TMUX_TIMEOUT_MS);

  function peerDelivery(toId: string): { kind: string; pane: string | null; socket: string | null } | null {
    return db.query("SELECT delivery_kind AS kind, tmux_pane AS pane, tmux_socket AS socket FROM peers WHERE id = ?")
      .get(toId) as { kind: string; pane: string | null; socket: string | null } | null;
  }

  // Whether this host can auto-push into a recipient at all: it needs a live tmux
  // pane on a tmux-capable host. A delivery_kind='none' session, a paneless row, or
  // a host without tmux is never auto-pushed; its mail is poll-only (read via
  // check_messages, accelerated by the doorbell). deliverNext gates delivery on this,
  // and the forward path derives its poll_only signal from it, so the sender-facing
  // "will it still push?" answer cannot drift from the actual push decision (#39).
  function isPushableTarget(
    target: { kind: string; pane: string | null; socket: string | null } | null,
  ): target is { kind: string; pane: string; socket: string | null } {
    return target?.kind === "tmux" && !!target.pane && tmuxAvailable();
  }

  // "Will anything ever auto-push this row to this recipient?" — false on two independent
  // counts, and each is blind to the other:
  //   - the recipient is not push-eligible here at all (isPushableTarget above), whatever
  //     push_after holds — deliverNext bails before it ever reads the column;
  //   - the row sits outside the push channel (push_after NULL: an fyi, or a forward floored
  //     by floor_remote_forwards), whatever the pane holds — nextDeliverable filters it out.
  // The sender-facing poll_only report answers it for one row; ringDoorbellAfterSettle answers
  // the same question over the recipient's whole pending set (!isPushableTarget, or a queued
  // push_after IS NULL row). Both halves must stay in the union: the doorbell once asked only
  // about delivery_kind, the push-eligibility half, so a floored forward to a peer that HAS a
  // pane got neither a push nor a bell and sat unseen until a manual check_messages (#39, #49).
  function isPollOnly(toId: string, pushAfter: number | null): boolean {
    return pushAfter === null || !isPushableTarget(peerDelivery(toId));
  }

  // True only if the recipient is still registered and its pid still probes alive. Used to
  // re-verify liveness after the tmux send (the lease was claimed before the await), since a
  // 0 exit from send-keys does not prove a live peer consumed the text.
  function peerStillLive(toId: string): boolean {
    const p = db.query("SELECT pid, last_seen FROM peers WHERE id = ?").get(toId) as { pid: number; last_seen: string } | null;
    return p !== null && !isPidDead(pidProbe(p.pid)) && !isLocalPeerStale(p.last_seen, LOCAL_PEER_TTL_MS);
  }

  // Post-send confirmation predicate. The text is already pasted into the pane, so the only
  // reasons to withhold confirmation are genuine peer loss: the row was gracefully unregistered
  // (deleted) or the pid died mid-send. Heartbeat-TTL staleness must NOT gate this, unlike the
  // pre-send peerStillLive() gate: within the ~2s send window a fresh peer's last_seen cannot
  // cross the 45s TTL by dying, so here the staleness clause can only misfire on a peer whose
  // last_seen was already near the TTL at send start — requeuing an already-delivered message and
  // duplicating it once the peer heartbeats again.
  function peerConfirmable(toId: string): boolean {
    const p = db.query("SELECT pid FROM peers WHERE id = ?").get(toId) as { pid: number } | null;
    return p !== null && !isPidDead(pidProbe(p.pid));
  }

  function hasRecoverableLocalPeer(): boolean {
    const nowMs = Date.now();
    return (selectAllPeers.all() as Peer[]).some(p => {
      if (pendingPeerDeletes.has(p.id) || isPidDead(pidProbe(p.pid))) return false;
      if (!isLocalPeerStale(p.last_seen, LOCAL_PEER_TTL_MS, nowMs)) return true;
      // Same floor + grace override the sweep uses, so idle-retire and cleanup agree on which
      // stale-but-live peers are still recoverable (maybeIdleExit runs cleanStalePeers first,
      // refreshing staleGraceFloorMs after a freeze before this check reads it).
      return !isLocalPeerStalePrunable(
        p.last_seen, staleGraceFloorMs, nowMs, LOCAL_PEER_TTL_MS, LOCAL_STALE_PRUNE_GRACE_MS,
      );
    });
  }

  // Attempt to deliver the recipient's head-of-line row. Serial per recipient.
  // Returns the delivery disposition for an immediately-attempted send, or null
  // when nothing was attempted (blocked / no backend / already in flight).
  //
  // Burst-scoped so a bare call still rings the bell it owes when it settles. A caller that
  // loops (drainAfterDelivery, the heartbeat) declares its own burst around the whole loop, and
  // the nesting means the outermost frame pays: one ring per burst, after the last lease.
  async function deliverNext(toId: string): Promise<"accepted" | "queued" | null> {
    return withDeliveryBurst(toId, () => attemptDeliverNext(toId));
  }

  // Record one failed push of a row and, once its run of consecutive failures reaches the cap,
  // take this recipient's whole queued pushable backlog out of the push channel (#70). Demotion is
  // not a drop: every row keeps its text and its place in the queue, check_messages still drains
  // them, and — the point — clearing push_after opens ringDoorbellAfterSettle's withhold, so the
  // demoted rows and the poll-only mail stuck behind them are announced by the doorbell on this
  // very burst's settle instead of never.
  //
  // The streak is counted per row (the row is what kept failing) but spent per recipient, because
  // what it proves is about the PANE: a session that refused `cap` sends in a row will refuse the
  // next row just as surely. Demoting only the failing row leaves the one behind it pushable, so
  // the withhold stays shut and every younger row has to earn its own full run — the backlog case
  // the guard was supposed to open for. Mail arriving after this starts pushable again, so a
  // recovered pane is retried and the cost of a still-broken one is one cap-run per recovery
  // attempt (see demoteQueuedPushable).
  //
  // Losing push urgency is a real demotion, so it is logged rather than done quietly, and an
  // interrupt row (a sender blocked on this recipient) says so in the same line: the send-keys
  // path is what failed, and a message that was meant to type itself into the pane now waits for
  // a poll. Accepted, because the alternative is retrying a pane that has failed `cap` times in a
  // row while its recipient hears nothing at all.
  function notePushFailure(row: { id: number; to_id: string }): void {
    const failures = bumpPushFailures(db, row.id);
    const decision = decidePushDemotion(failures, PUSH_FAILURE_DEMOTION_CAP);
    if (!decision.demote) return;
    demotePushBacklog(row, `${decision.reason} consecutive failed pushes (tmux could not reach or type into the pane)`);
  }

  function demotePushBacklog(row: { id: number; to_id: string }, reason: string): void {
    const { demoted, interrupts } = demoteQueuedPushable(db, row.to_id);
    if (demoted === 0) return;
    // The interrupt count is over the whole demoted set, not the row that tripped the cap: a
    // `normal` head can have interrupts queued behind it, and those senders are the ones blocked
    // on this recipient. Reporting only the head's urgency lost them silently.
    const lost = interrupts > 0
      ? ` ${interrupts} of them ${interrupts === 1 ? "was an interrupt, whose sender is blocked on this peer; it loses" : "were interrupts, whose senders are blocked on this peer; they lose"} push urgency and now wait for check_messages/the doorbell`
      : " they stay queued for check_messages and the doorbell now announces them";
    console.error(`[claude-peers broker] demoting ${demoted} queued message(s) for peer ${row.to_id} to poll-only: message #${row.id} hit ${reason};${lost}`);
  }

  async function attemptDeliverNext(toId: string): Promise<"accepted" | "queued" | null> {
    if (recipientsInFlight.has(toId)) return null;
    const now = Date.now();
    const row = nextDeliverable(db, toId, now, activeRowIds);
    if (!row) return null;
    const target = peerDelivery(toId);
    if (!isPushableTarget(target)) return "queued";
    // The urgency gate: interrupt the recipient only when some pending row is push-due
    // (an interrupt send, or a normal row whose push_delay window has lapsed). Until
    // then everything stays queued for their next check_messages — the cheap path.
    // Once one row is due, the turn is being paid anyway, so promote the rest of the
    // pushable backlog to ride the same flush instead of buying its own interruption.
    if (!hasDuePush(db, toId, now)) return "queued";
    promoteQueuedForFlush(db, toId, now);

    if (row.delivery_state === "delivering") {
      if (!reclaimIfExpired(db, row.id, now)) return null; // someone else owns it
    }
    const candidates = config.coalesce_pushes
      ? releasableQueuedPrefix(selectPendingForPush.all(toId, DEFAULT_COALESCE_MAX_COUNT) as Message[])
      : [row];
    const coalesced = config.coalesce_pushes
      ? formatCoalescedPeerPaste(candidates, DEFAULT_COALESCE_MAX_COUNT, DEFAULT_COALESCE_MAX_BYTES)
      : null;
    const rows = coalesced ? candidates.slice(0, coalesced.count) : [row];
    const text = coalesced?.text ?? formatPeerMessage(row);
    const token = generateLeaseToken();
    const claimBatch = db.transaction((batch: Message[]) => {
      for (const message of batch) {
        if (!claimForDelivery(db, message.id, now, LEASE_MS, token)) {
          throw new Error(`message #${message.id} was claimed concurrently`);
        }
      }
    });
    try {
      claimBatch(rows);
    } catch {
      return null;
    }

    recipientsInFlight.add(toId);
    for (const message of rows) activeRowIds.add(message.id);
    inFlightDeliveries++;
    let deferredThisAttempt = false;
    let faultedThisAttempt = false;
    let layoutDeferrals = 0;
    try {
      // deliverViaTmux probes the pane before injecting: if its foreground process is a bare
      // shell rather than a live Claude session, it skips the inject and returns false, so the
      // row stays queued instead of pasting into a shell. That catches the outlived-pane case
      // below before the text lands, and the inject it then issues re-checks the pane inside
      // the same tmux process, so a session that exits in the gap is not pasted into on the
      // strength of the earlier probe (#44). The post-send liveness re-probe still guards the narrower race where the peer
      // dies during the await. onDefer fires on exactly those not-ready skips: count each
      // toward this recipient's streak and, once the run of consecutive deferrals reaches the
      // cap, escalate a pane that is stuck a shell louder than the per-attempt defer log (#42)
      // — a permanently shelled pid is invisible to the dead-pid sweep, so its mail would
      // otherwise stall in silence.
      const ok = await deliverViaTmux(target.pane, target.socket, text, realTmuxQuery,
        (reason, kind) => {
          deferredThisAttempt = true;
          const previous = deferralStreaks.get(toId);
          const streak = (previous?.count ?? 0) + 1;
          const layout = previous?.unverifiedLayout;
          if (kind === "unverified-layout") {
            layoutDeferrals = layout?.rowId === row.id ? layout.count + 1 : 1;
            deferralStreaks.set(toId, { count: streak, unverifiedLayout: { rowId: row.id, count: layoutDeferrals } });
          } else {
            deferralStreaks.set(toId, { count: streak });
          }
          if (decideDeferralEscalation(streak, DEFERRAL_ESCALATION_CAP).escalate) {
            console.error(`[claude-peers broker] escalation: pane ${target.pane} (peer ${toId}) deferred ${streak}x in a row (${reason}); mail stays queued while the pane is not ready for push; check the pane layout, an open dialog or a session that exited to a shell under a still-live pid`);
          }
        },
        // onFault: spawn rejection or capture/send timeout is host evidence, not pane evidence.
        // It must not accrue toward the #70 demotion streak — an environment outage lasting a few
        // heartbeats would otherwise strip a row (worst, an interrupt) of its push channel.
        () => { faultedThisAttempt = true; });
      // A 0 exit from send-keys is not proof a live peer consumed the text: the recipient can
      // die after the lease is claimed (before or during the await), leaving a pane that
      // outlived the Claude process — now a bare shell — that still accepts keystrokes and exits
      // 0. Re-probe with peerConfirmable() before confirming so a death (or a graceful unregister)
      // mid-send is not masked as a delivery. It deliberately ignores heartbeat-TTL staleness: the
      // text already landed, so only a dead pid or a deleted row should withhold confirmation —
      // requeuing on mere heartbeat age would redeliver the same message. If the peer is gone,
      // leave the row queued; cleanStalePeers drops it honestly when it reaps the dead pid, and
      // retention prune bounds an orphan.
      const confirmBatch = db.transaction((batch: Message[]) => {
        for (const message of batch) {
          if (!confirmDelivered(db, message.id, token)) {
            throw new Error(`message #${message.id} lost its delivery lease`);
          }
        }
      });
      let confirmed = false;
      if (ok && peerConfirmable(toId)) {
        try {
          confirmBatch(rows);
          confirmed = true;
        } catch {
          confirmed = false;
        }
      }
      if (confirmed) {
        deferralStreaks.delete(toId);   // delivered: the pane is healthy, clear any streak
        for (const message of rows) resetPushFailures(db, message.id);
        return "accepted";
      }
      // Any non-deferred miss (send failed, peer died mid-send) also breaks the not-ready run:
      // only an unbroken streak of deferrals should accrue toward the stuck-pane escalation.
      if (!deferredThisAttempt) deferralStreaks.delete(toId);
      for (const message of rows) releaseToQueued(db, message.id, token);

      // A layout this broker cannot verify may never accept a push. Once this head
      // reaches the cap, remove the whole backlog from push so settle can ring.
      if (layoutDeferrals >= DEFERRAL_ESCALATION_CAP) {
        demotePushBacklog(row, `${layoutDeferrals} consecutive deferrals for an unverified pane layout`);
      }
      // A capture or send that ran and exited non-zero is the #70 case: the row returns to
      // queued still pushable, so the next heartbeat retries it and the doorbell's withhold stays
      // shut on the poll-only mail behind it. Count it, and once the run reaches the cap demote the
      // row out of the push channel. The three other ways to reach this line are excluded on
      // purpose: a readiness deferral never sent anything (it has its own #42 counter above), a
      // spawn fault never reached the pane at all (faultedThisAttempt — a tmux that is briefly
      // unspawnable is not a broken pane, and penalizing the row for it is the exact transient
      // this streak exists to survive), and a peer that died mid-send is handled by the dead-pid
      // sweep, not here.
      if (countsAsPushFailure({ ok, deferred: deferredThisAttempt, faulted: faultedThisAttempt })) {
        // Charge one failed paste to its head only. Charging every batched row would make the
        // demotion threshold depend on batch width; notePushFailure already demotes the recipient's
        // complete queued pushable backlog when that head reaches the cap.
        notePushFailure(row);
      }
      return "queued";
    } catch {
      deferralStreaks.delete(toId);   // a spawn fault is not a readiness deferral
      for (const message of rows) releaseToQueued(db, message.id, token);
      return "queued";
    } finally {
      for (const message of rows) activeRowIds.delete(message.id);
      recipientsInFlight.delete(toId);
      inFlightDeliveries--;
      // The lease has resolved (confirmed or requeued above). If a teardown deferred this
      // peer's removal while we held the lease, do it now — synchronously, so no concurrent
      // handler can observe the peer between the lease freeing and the delete.
      if (pendingPeerDeletes.has(toId)) {
        pendingPeerDeletes.delete(toId);
        deletePeerAndMail(toId);
      }
      // The bell is not rung here. This lease has resolved, but the caller's drain loop may
      // claim the next older row before the woken session could poll, which would spend the
      // marker on mail that is unreadable again by the time anyone looks. withDeliveryBurst
      // rings once the whole burst is done.
    }
  }

  // After a successful inject, clear any backlog that a concurrent send deferred. While
  // deliverNext awaits the tmux spawn, a second send to the same recipient hits the
  // serial-per-recipient guard and is left queued; without this it would wait for the next
  // heartbeat (seconds) to drain. Bounded by the same cap as the heartbeat drain.
  async function drainAfterDelivery(toId: string): Promise<void> {
    for (let n = 0; n < MAX_HEARTBEAT_DRAIN && (await deliverNext(toId)) === "accepted"; n++) {}
  }

  // --- Request handlers ---
  async function handleRegister(body: RegisterRequest): Promise<RegisterResponse> {
    const id = generatePeerId(config.id_prefix);
    const now = new Date().toISOString();
    const existing = db.query("SELECT id FROM peers WHERE pid = ?").get(body.pid) as { id: string } | null;
    // A same-pid re-register supersedes the old peer row. Remove it — but defer while a
    // delivery to the old id is in flight, or deleting the row now would orphan that
    // attempt's message under a dead id (the same race the /unregister path guards; both
    // route through removePeerOrDefer). The new peer row is inserted below regardless. The
    // old id's mail is dropped, not carried over — the new session polls under its own id.
    if (existing) removePeerOrDefer(existing.id);
    const pane = body.tmux_pane && /^%\d+$/.test(body.tmux_pane) ? body.tmux_pane : null;
    const socket = body.tmux_socket?.startsWith("/") ? body.tmux_socket : null;
    const kind = pane ? "tmux" : "none";
    // Mint a per-session capability token. The peer presents it on every mutating
    // control-plane call; the gate binds the call's principal (from_id/id) to it.
    const token = generateAuthToken();
    // Protocol-9 clients omit repo_key. The broker is local to their cwd, so derive the key here
    // and preserve mixed-version discovery across linked worktrees during a rolling upgrade.
    const repoKey = body.repo_key ?? await getRepoKey(body.cwd);
    insertPeer.run(id, body.pid, config.machine, config.tailscale_ip,
      body.cwd, body.git_root, repoKey, body.tty, body.summary, body.name ?? null, now, now, pane, socket, kind, token);
    return { id, token };
  }

  function handleListPeers(body: ListPeersRequest): Peer[] {
    let localPeers: Peer[];
    switch (body.scope) {
      case "machine":
        localPeers = selectAllPeers.all() as Peer[];
        break;
      case "directory":
        localPeers = selectPeersByDirectory.all(body.cwd) as Peer[];
        break;
      case "repo":
        // Match on repo_key (the common git dir), so a checkout and all its worktrees group as
        // one repository. A pre-v10 client sends git_root and no repo_key, and can still reach a
        // v10 broker during a rolling upgrade (the handshake accepts a broker protocol >= 9), so
        // fall back to the legacy git_root match to preserve its repo grouping. Only when the
        // caller has neither key (outside a git repo) do we narrow to the exact-directory match.
        localPeers = body.repo_key
          ? selectPeersByRepoKey.all(body.repo_key, body.git_root) as Peer[]
          : body.git_root
            ? selectPeersByGitRoot.all(body.git_root) as Peer[]
            : selectPeersByDirectory.all(body.cwd) as Peer[];
        break;
      default:
        throw new Error(LIST_PEERS_SCOPE_ERROR);
    }
    localPeers = localPeers
      .filter(p => !isPidDead(pidProbe(p.pid)))
      .filter(p => !isLocalPeerStale(p.last_seen, LOCAL_PEER_TTL_MS))
      // A peer pending deferred deletion is logically gone: its row lingers only so an in-flight
      // lease can settle. Don't advertise it, or a peer would address a superseded/departing id.
      .filter(p => !pendingPeerDeletes.has(p.id))
      // stripToken: never serialize the capability token into this token-exempt route.
      .map(p => ({ ...stripToken(p), is_remote: false }));

    let allPeers: Peer[];
    if (body.scope === "machine") {
      const remotePeers = (selectAllRemotePeers.all() as Peer[]).map(p => ({ ...stripToken(p), is_remote: true }));
      allPeers = [...localPeers, ...remotePeers];
    } else {
      allPeers = localPeers;
    }
    if (body.exclude_id) allPeers = allPeers.filter(p => p.id !== body.exclude_id);
    return allPeers;
  }

  async function handleSendMessage(body: SendMessageRequest): Promise<SendResult> {
    // Resolve an addressed session name to a peer id before routing (issue #38). Id
    // addressing is unchanged: a ref that already names a known local or remote peer id
    // skips name matching, so every existing id send routes exactly as before. Only a ref
    // matching no known id falls through to name resolution, making this purely additive
    // on the path that previously returned "not found".
    let toId = body.to_id;
    const knownId =
      db.query("SELECT 1 FROM peers WHERE id = ?").get(toId) ??
      db.query("SELECT 1 FROM remote_peers WHERE id = ?").get(toId);
    if (!knownId) {
      // Resolve names only over peers a user can actually see and reach — the same visibility
      // handleListPeers applies (live pid, heartbeat-fresh, not pending deferred deletion). A
      // hidden stale local row must not shadow a live peer's name into "ambiguous", nor resolve
      // a name to a dead id right after a suspend/restart. Remote peers mirror list_peers as-is.
      // Also drop the caller's own row (body.from_id), exactly as list_peers hides it via
      // exclude_id: the caller can't see its own name in the list, so it must not count toward a
      // name match — otherwise a sender sharing a session name with one visible peer would read a
      // single match in list_peers yet get a false "ambiguous" here from its own hidden row.
      const named = [
        ...(selectAllPeers.all() as Peer[])
          .filter((p) => !isPidDead(pidProbe(p.pid)))
          .filter((p) => !isLocalPeerStale(p.last_seen, LOCAL_PEER_TTL_MS))
          .filter((p) => !pendingPeerDeletes.has(p.id))
          .map((p) => ({ id: p.id, name: p.name ?? null })),
        ...(selectAllRemotePeers.all() as Peer[]).map((p) => ({ id: p.id, name: p.name ?? null })),
      ].filter((p) => p.id !== body.from_id);
      const resolved = resolvePeerRef(named, toId);
      if (resolved.kind === "match") toId = resolved.id;
      else if (resolved.kind === "ambiguous") {
        return {
          ok: false,
          error: `"${body.to_id}" matches ${resolved.ids.length} peers by name (${resolved.ids.join(", ")}); address by peer id instead.`,
        };
      }
      // "none": keep the original ref so the not-found path below reports it verbatim.
    }
    const localTarget = db.query("SELECT id FROM peers WHERE id = ?").get(toId);
    // Accept the local route only for a row whose process is still alive AND not pending deferred
    // deletion. A peer's row outlives its process between cleanup sweeps (deletion is decoupled
    // from listing), and a peer pending deferred deletion (pendingPeerDeletes — superseded by a
    // same-pid re-register, or mid-unregister) shares the live pid yet is logically gone. Queuing
    // under either is a false positive: no valid session polls it, and the deferred delete or next
    // sweep wipes it. Treat both as absent so the caller gets an honest result (a sibling, or "not
    // found") instead of an ok that silently drops the message.
    const urgency = body.urgency ?? "interrupt"; // absent = pre-urgency client, keep its old push-on-send
    if (localTarget && peerStillLive(toId) && !pendingPeerDeletes.has(toId)) {
      const pushAfter = pushAfterFor(urgency, Date.now(), config.push_delay_ms);
      const inserted = insertMessage.run(
        body.from_id, toId, body.text, new Date().toISOString(), urgency, pushAfter,
      );
      const ownRowId = Number(inserted.lastInsertRowid);
      // A poll-only recipient gets no inject, so the doorbell is its near-real-time wake (issue
      // #49). The bell is owed from the insert above but rung by the burst, not before it: this
      // request's own deliverNext claims the head-of-line row next, and a ring placed here would
      // announce mail that claim immediately makes unreadable (see withDeliveryBurst).
      await withDeliveryBurst(toId, async () => {
        if ((await deliverNext(toId)) === "accepted") await drainAfterDelivery(toId);
      });
      // Report THIS message's own disposition, not the queue head's (the local edition of
      // issue #14): deliverNext works head-first, so the row just inserted may have ridden
      // out behind older backlog, still be queued (normal/fyi), or had its own push fail
      // after the head's succeeded.
      return { ok: true, routed: "local", delivery: isMessageDelivered(db, ownRowId) ? "accepted" : "queued" };
    }
    // A remote peer leaves remote_peers when its sibling's gossip stops for REMOTE_TTL_MS, so a
    // long link loss ends here: the peer is not listed and nothing is kept.
    const sibling = resolveTargetSibling(db, toId, config.siblings);
    if (!sibling) return { ok: false, error: `Peer ${body.to_id} not found (not listed on this broker; the message was not kept)` };
    const forward: KeptForward = {
      protocol_version: PROTOCOL_VERSION, from_id: body.from_id,
      to_id: toId, text: body.text, from_machine: config.machine,
      urgency, forward_id: newForwardId(),
    };
    const canKeep = siblingCanDedupe(sibling.machine);
    // Keep the sender's order: while older mail to this sibling waits, a new send waits behind it.
    // Rows exist only for a sibling that was on protocol 11, so this holds after a restart too,
    // before the first gossip reply tells this broker the sibling's protocol again.
    if (outboxHasRows.get(sibling.machine)) {
      keepForward(forward, sibling.machine);
      return { ok: true, routed: "remote", delivery: "kept" };
    }
    // Mark the forward in flight so a concurrent retire / idle self-exit drains it before
    // exiting (see hasWorkInFlight); the finally clears it whether the fetch resolves, rejects,
    // or aborts.
    inFlightForwards++;
    let outcome: ForwardOutcome;
    try {
      outcome = await postForward(sibling.url, forward);
    } finally {
      inFlightForwards--;
    }
    if (outcome.kind === "answered") {
      if (!outcome.result.ok) return { ok: false, error: "Remote broker rejected message (target peer not found)" };
      return { ok: true, routed: "remote", delivery: outcome.result.delivery ?? "queued", poll_only: outcome.result.poll_only };
    }
    if (outcome.kind === "refused") return { ok: false, error: `Remote broker error: ${outcome.status}` };
    // No answer. Only a sibling that deduplicates by forward_id can take a retry safely: the
    // forward may have been stored there with its reply lost on the way back.
    if (!canKeep) return { ok: false, error: "Remote broker unreachable; the message was not kept (that broker has not shown it can deduplicate a retry)" };
    keepForward(forward, sibling.machine);
    return { ok: true, routed: "remote", delivery: "kept" };
  }

  type ForwardOutcome =
    | { kind: "answered"; result: ForwardMessageResponse }
    // A 4xx: the sibling read the request and will refuse it again.
    | { kind: "refused"; status: number }
    // No answer: a transport error, a timeout, or a 5xx such as a retiring sibling's 503.
    | { kind: "unanswered" };

  async function postForward(siblingUrl: string, forward: ForwardMessageRequest): Promise<ForwardOutcome> {
    try {
      const res = await fetch(`${siblingUrl}/forward-message`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(forward),
        signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
      });
      if (res.status >= 400 && res.status < 500) return { kind: "refused", status: res.status };
      if (!res.ok) return { kind: "unanswered" };
      return { kind: "answered", result: await res.json() as ForwardMessageResponse };
    } catch {
      return { kind: "unanswered" };
    }
  }

  function newForwardId(): string {
    return Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
  }

  // The protocol each sibling reported on its last successful gossip reply. A sibling with no
  // reply yet, or a pre-11 one (its reply has no protocol_version), cannot deduplicate a retry.
  const siblingProtocols = new Map<string, number>();
  function siblingCanDedupe(machine: string): boolean {
    return (siblingProtocols.get(machine.toLowerCase()) ?? 0) >= OUTBOX_PROTOCOL_VERSION;
  }

  const insertOutbox = db.prepare(
    "INSERT INTO outbox (forward_id, sibling_machine, from_id, to_id, text, urgency, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const outboxHasRows = db.prepare("SELECT 1 FROM outbox WHERE sibling_machine = ? LIMIT 1");
  const outboxHasAnyRows = db.prepare("SELECT 1 FROM outbox LIMIT 1");
  const outboxHead = db.prepare("SELECT * FROM outbox WHERE sibling_machine = ? ORDER BY rowid LIMIT 1");
  const deleteOutbox = db.prepare("DELETE FROM outbox WHERE forward_id = ?");
  type OutboxRow = {
    forward_id: string; sibling_machine: string; from_id: string; to_id: string;
    text: string; urgency: Urgency; created_at: string;
  };

  type KeptForward = ForwardMessageRequest & { forward_id: string };
  function keepForward(forward: KeptForward, siblingMachine: string): void {
    insertOutbox.run(
      forward.forward_id, siblingMachine, forward.from_id, forward.to_id, forward.text,
      forward.urgency ?? "interrupt", new Date().toISOString(),
    );
  }

  // Send one sibling's outbox, oldest first, until it is empty or the sibling stops answering.
  // Runs after a successful gossip to that sibling, never on a timer. One flush per sibling at a
  // time, so a gossip that succeeds during a flush does not start a second one.
  const flushingSiblings = new Set<string>();
  async function flushOutbox(sibling: SiblingConfig): Promise<void> {
    if (flushingSiblings.has(sibling.machine)) return;
    flushingSiblings.add(sibling.machine);
    inFlightForwards++;
    try {
      for (;;) {
        if (retiring) return; // the rows stay on disk for the next broker
        const row = outboxHead.get(sibling.machine) as OutboxRow | null;
        if (!row) return;
        const outcome = await postForward(sibling.url, {
          protocol_version: PROTOCOL_VERSION, from_id: row.from_id, to_id: row.to_id,
          text: row.text, from_machine: config.machine, urgency: row.urgency, forward_id: row.forward_id,
        });
        if (outcome.kind === "unanswered") return; // the next successful gossip tries again
        deleteOutbox.run(row.forward_id);
        if (outcome.kind === "refused") reportUndelivered(row, `its host refused it (HTTP ${outcome.status})`);
        else if (!outcome.result.ok) reportUndelivered(row, "that peer has ended");
      }
    } finally {
      inFlightForwards--;
      flushingSiblings.delete(sibling.machine);
    }
  }

  // A kept message that its host refused must not disappear silently. Tell the sender; if the
  // sender has ended too, nobody reads a notice, so log the ids (never the text).
  function reportUndelivered(row: OutboxRow, reason: string): void {
    const senderLive = db.query("SELECT 1 FROM peers WHERE id = ?").get(row.from_id)
      && peerStillLive(row.from_id) && !pendingPeerDeletes.has(row.from_id);
    if (!senderLive) {
      console.error(`[claude-peers broker] Kept message not delivered and sender ended: from ${row.from_id} to ${row.to_id} on ${row.sibling_machine}, forward ${row.forward_id}`);
      return;
    }
    insertMessage.run(
      `broker@${config.machine}`, row.from_id,
      `Your message to ${row.to_id}, kept since ${row.created_at} while the link to ${row.sibling_machine} was down, may not have been delivered: ${reason}.`,
      new Date().toISOString(), "normal", pushAfterFor("normal", Date.now(), config.push_delay_ms),
    );
  }

  const selectForwardSeen = db.prepare("SELECT message_id FROM forward_seen WHERE forward_id = ?");
  const insertForwardSeen = db.prepare("INSERT INTO forward_seen (forward_id, message_id) VALUES (?, ?)");
  // The message and its forward_seen row commit together, so a retry finds either both or neither.
  const insertForwarded = db.transaction(
    (body: ForwardMessageRequest, urgency: Urgency, pushAfter: number | null): number => {
      const inserted = insertMessage.run(body.from_id, body.to_id, body.text, new Date().toISOString(), urgency, pushAfter);
      const id = Number(inserted.lastInsertRowid);
      if (body.forward_id !== undefined) insertForwardSeen.run(body.forward_id, id);
      return id;
    },
  );

  async function handleForwardMessage(body: ForwardMessageRequest): Promise<ForwardMessageResponse> {
    if (body.protocol_version !== PROTOCOL_VERSION) {
      console.error(`[claude-peers broker] Warning: received protocol_version ${body.protocol_version}, expected ${PROTOCOL_VERSION}`);
    }
    const localTarget = db.query("SELECT id FROM peers WHERE id = ?").get(body.to_id);
    const recipientLive = Boolean(localTarget) && peerStillLive(body.to_id) && !pendingPeerDeletes.has(body.to_id);
    // A retry of a forward already stored here (its reply was lost) inserts nothing. Check it
    // before the liveness gate: the recipient may have read the message and ended since.
    // poll_only stays absent, which the sender reads as unknown.
    const forwardId = body.forward_id;
    const seen = forwardId === undefined ? null : selectForwardSeen.get(forwardId) as { message_id: number } | null;
    if (seen) {
      const row = db.query("SELECT delivery_state FROM messages WHERE id = ?").get(seen.message_id) as { delivery_state: string } | null;
      // An ended recipient's unread row is gone or goes with the peer (a deferred delete), so the
      // sender must hear of it. A row gone while its recipient lives was delivered and pruned.
      // Coordinator rulings (Dec. 12, 2026), not to be reopened in this change:
      // - A queued row the 24 h backstop pruned also reads as delivered here. That backstop drops
      //   unread mail silently for every message on main; the fix is a sender notice, #149.
      // - A delivered row pruned after 60 s, then an ended recipient, gets the hedged "may not
      //   have been delivered" notice. Nothing is lost or duplicated; a stored disposition
      //   belongs with #149.
      if (!recipientLive && row?.delivery_state !== "delivered") return { ok: false };
      return { ok: true, delivery: !row || row.delivery_state === "delivered" ? "accepted" : "queued" };
    }
    // Same gate as the local send route: a stale row for a dead process, or a peer pending
    // deferred deletion (pendingPeerDeletes — logically gone, row kept only for its in-flight
    // lease), is not a valid recipient. Accepting the forward would queue a message the deferred
    // delete or next sweep deletes and hand the originating broker a false ok, so reject it and
    // let the sender learn the peer is gone.
    if (!recipientLive) {
      console.error(`[claude-peers broker] Dropping forwarded message: no live local peer ${body.to_id}`);
      return { ok: false };
    }
    // A floored forward is poll-only: push_after NULL keeps it out of the push channel
    // entirely, so neither the heartbeat drain nor a flush can auto-paste remote text
    // into a local pane. (Before push_after, the floor only skipped the immediate
    // inject here and the recipient's next heartbeat pushed the row anyway.)
    const urgency = body.urgency ?? "interrupt"; // absent = pre-urgency sibling broker
    const pushAfter = config.floor_remote_forwards
      ? null
      : pushAfterFor(urgency, Date.now(), config.push_delay_ms);
    const forwardedRowId = insertForwarded(body, urgency, pushAfter);
    // floor_remote_forwards leaves a forwarded message queued for pull-only retrieval;
    // when the operator disables that floor, a forward can auto-inject into the recipient's
    // backend like a local send.
    // Report the honest per-message disposition so the originating broker can tell the
    // sender whether the message was pushed or left for their next check (issue #14).
    let delivery: "accepted" | "queued" = "queued";
    // The burst rings for both branches. A floored forward is poll-only (push_after NULL, never
    // auto-injected), which is exactly the case the doorbell accelerates — the recipient still
    // needs to know to check (issue #49, related #39). The floor suppresses the paste, not the
    // sender's intent, so the bell carries the signal the push would have. Unfloored, the same
    // burst withholds the bell until this drain stops claiming leases.
    await withDeliveryBurst(body.to_id, async () => {
      if (config.floor_remote_forwards) return;
      // deliverNext delivers the recipient's queue HEAD (possibly older backlog, not this
      // forward); drainAfterDelivery then works down the queue. Report THIS message's own
      // fate — it may have ridden out behind the backlog, or still be queued if the drain
      // cap was hit — not the head's disposition.
      if ((await deliverNext(body.to_id)) === "accepted") await drainAfterDelivery(body.to_id);
      delivery = isMessageDelivered(db, forwardedRowId) ? "accepted" : "queued";
    });
    // Report whether this host will ever auto-push the row, so the originating broker can give
    // its sender an accurate queued-vs-poll-only signal (#39). The same union the burst's bell
    // asks over the pending set, and the one deliverNext gates delivery on, so the sender's
    // answer, the recipient's bell, and the actual push behavior cannot drift apart.
    //
    // Read push_after back from the row rather than reusing the value inserted above: the burst
    // just ran, and a push that hit the failure cap in it demotes this recipient's whole queued
    // backlog — this row included (#70). The inserted value would then claim a push that has
    // already been taken away, which is the one answer the sender must not be given.
    //
    // That read is only conclusive for attempts THIS request drove. If another request owns the
    // recipient's attempt, our deliverNext returned at the recipientsInFlight guard without
    // waiting, so the reading predates that attempt's outcome and a demotion may be moments away.
    // recipientsInFlight can only name a foreign attempt here — our own burst has settled, and
    // attemptDeliverNext clears the flag in its finally — so it is exactly the "cannot confirm"
    // signal, and reportedPollOnly turns it into an absent field rather than a confident guess.
    const contended = recipientsInFlight.has(body.to_id);
    const pollOnly = isPollOnly(body.to_id, readPushAfter(db, forwardedRowId, pushAfter));
    return { ok: true, delivery, poll_only: reportedPollOnly(pollOnly, contended) };
  }

  function handleGossip(body: GossipRequest): GossipResponse {
    if (body.protocol_version !== PROTOCOL_VERSION) {
      console.error(`[claude-peers broker] Warning: gossip protocol_version ${body.protocol_version}, expected ${PROTOCOL_VERSION}`);
    }
    mergeGossipPeers(db, body.peers, body.machine, body.tailscale_ip);
    // Remove remote peers from this machine that are no longer in the payload
    // (handles graceful shutdown sending empty list, and mid-session deregistrations)
    if (body.peers.length === 0) {
      db.run("DELETE FROM remote_peers WHERE machine = ?", [body.machine]);
    } else {
      const incomingIds = body.peers.map(p => p.id);
      const placeholders = incomingIds.map(() => "?").join(", ");
      db.run(
        `DELETE FROM remote_peers WHERE machine = ? AND id NOT IN (${placeholders})`,
        [body.machine, ...incomingIds]
      );
    }
    return { ok: true, protocol_version: PROTOCOL_VERSION };
  }

  // Non-consuming, recipient-scoped read of the caller's own backlog (issue #49). The read
  // equivalent of handlePollMessages minus markPolled: it reports the pending count and the
  // max pending id and never flips a row to delivered, so check_messages stays the single
  // consume path and the never-ack invariant holds. Token-gated to the caller's id (not in the
  // exempt set), so it goes through the same authenticated control plane as a send. A doorbell
  // can use this as its schema-decoupled poll fallback, and a session can call peek_messages to
  // learn its own id (echoed back) and the baseline to arm a watcher with.
  function handlePeek(body: PeekMessagesRequest): PeekMessagesResponse {
    const row = peekPending.get(body.id) as { count: number; max_id: number | null };
    return { id: body.id, count: row.count, max_id: row.max_id, doorbell: readDoorbellCounters(DB_PATH, body.id) };
  }

  function handlePollMessages(body: PollMessagesRequest): PollMessagesResponse {
    // A poll is proof of life that bypasses the tmux push path: check_messages is an MCP call
    // from a live Claude (a bare shell pane cannot make it), and it drains queued mail through
    // the floor. So a recipient that is polling is demonstrably alive and receiving its mail —
    // the opposite of the stuck-shell-pane case the deferral streak escalates. Clear its streak
    // here so deferrals it accrued before it recovered cannot carry over and trip a false
    // escalation on a later, unrelated shell-out (#42). deliverNext resets on a tmux delivery;
    // this resets on the poll path it never sees.
    deferralStreaks.delete(body.id);
    // Release queued mail in id order, but stop at the first 'delivering' row. That row is
    // older pending mail a tmux send still owns and may requeue on failure; releasing the
    // queued rows behind it would let the caller observe message n+1 before message n, breaking
    // the head-of-line ordering this delivery model guarantees. Only a contiguous queued prefix
    // whose older pending rows are all already delivered is safe to hand out. This handler runs
    // synchronously (no await), so the rows cannot change underneath the loop.
    const pending = selectPendingForPoll.all(body.id) as Message[];
    const messages: Message[] = [];
    for (const msg of releasableQueuedPrefix(pending)) {
      if (markPolled.run(msg.id).changes === 1) messages.push(msg);
    }
    // A queue-head snapshot would hide mail arriving between this poll and a
    // manual watcher launch. Record only the drained prefix; an in-flight head
    // must not acknowledge the still-unread signal behind it. An empty queue
    // also drains any older signal left by messages delivered through tmux.
    const lastRead = messages.at(-1)?.id ?? 0;
    writeDrainedDoorbell(DB_PATH, body.id, pending.length === messages.length
      ? Math.max(lastRead, readDoorbell(DB_PATH, body.id, 0)) : lastRead);
    return { messages, doorbell: readDoorbellCounters(DB_PATH, body.id) };
  }

  // --- Gossip loop ---
  const gossipFailureStates = new Map<string, GossipFailureState>();

  async function gossipToSiblings(peerList?: Peer[]) {
    // Project every peer through the federated allow-list before it crosses a machine boundary,
    // regardless of whether the caller passed an explicit list or we read the table. This keeps the
    // local-only delivery coordinates (tmux_pane/tmux_socket/delivery_kind) on this host.
    const peers = selectGossipPeers(peerList ?? selectAllPeers.all() as Peer[]);
    for (const sibling of config.siblings) {
      let succeeded = false;
      let errorMessage = "";
      try {
        const res = await fetch(`${sibling.url}/gossip`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            protocol_version: PROTOCOL_VERSION, machine: config.machine,
            tailscale_ip: config.tailscale_ip, peers,
          } satisfies GossipRequest),
          signal: AbortSignal.timeout(3000),
        });
        succeeded = true;
        // Only an answered gossip says what the sibling runs; an error reply (a retiring 503)
        // keeps the protocol learned before. A pre-11 sibling answers { ok } only, so it reads
        // as unable to deduplicate a retry.
        if (res.ok) {
          const reply = await res.json().catch(() => null) as GossipResponse | null;
          const protocol = typeof reply?.protocol_version === "number" ? reply.protocol_version : 0;
          siblingProtocols.set(sibling.machine.toLowerCase(), protocol);
          if (!retiring && protocol >= OUTBOX_PROTOCOL_VERSION) void flushOutbox(sibling);
        }
      } catch (e) {
        errorMessage = e instanceof Error ? e.message : String(e);
      }
      const prev = gossipFailureStates.get(sibling.machine) ?? null;
      const result = recordGossipResult(prev, succeeded, errorMessage, sibling.machine, Date.now(), GOSSIP_SUMMARY_INTERVAL_MS);
      if (result.state === null) gossipFailureStates.delete(sibling.machine);
      else gossipFailureStates.set(sibling.machine, result.state);
      if (result.logLine !== null) console.error(`[claude-peers broker] ${result.logLine}`);
    }
  }

  let gossipInFlight = false;
  const gossipTimer = setInterval(async () => {
    if (gossipInFlight) return;
    gossipInFlight = true;
    try {
      await gossipToSiblings();
    } finally {
      gossipInFlight = false;
    }
  }, GOSSIP_INTERVAL_MS);
  const cleanupTimer = setInterval(cleanStalePeers, CLEANUP_INTERVAL_MS);

  // --- Idle self-exit (opt-in; see IDLE_EXIT_MS) ---
  // Exits only when there are zero recoverable local peers, zero in-flight deliveries, and the
  // idle window has elapsed since the last POST. Disabled (idleTimer null) when IDLE_EXIT_MS<=0.
  // Runs on its own timer rather than piggybacking the 15s peer sweep so a short window is
  // observable and reaping is timely; the cadence is clamped so production (a multi-minute
  // window) checks coarsely while a sub-second test window checks promptly.
  function maybeIdleExit(): void {
    if (IDLE_EXIT_MS <= 0 || retiring) return;
    if (hasWorkInFlight()) return;
    // A kept message is accepted work: stay up so the next successful gossip can send it.
    if (outboxHasAnyRows.get()) return;
    cleanStalePeers();
    if (hasRecoverableLocalPeer()) return;
    if (Date.now() - lastActivityAt <= IDLE_EXIT_MS) return;
    console.error("[claude-peers broker] idle with no peers; exiting");
    // Route through retire() rather than duplicating teardown here: retire() announces an empty
    // peer list to siblings (so they drop this broker's peers instead of carrying them stale until
    // their own sweep), clears the same timers, and is idempotent. maybeIdleExit already bailed on
    // `retiring`, so a re-entrant idle tick during the retire window is a no-op.
    void retire();
  }
  const idleTimer = IDLE_EXIT_MS > 0
    ? setInterval(maybeIdleExit, Math.max(1_000, Math.min(IDLE_EXIT_MS, CLEANUP_INTERVAL_MS)))
    : null;

  // --- Graceful shutdown ---
  // SIGINT/SIGTERM share the retire path: it drains in-flight deliveries (up to 3s) before
  // closing the DB, so a tmux send-keys that is mid-spawn at signal time finishes and resolves
  // its lease instead of being stranded in 'delivering'. A plain close mid-spawn would leave a
  // row that only a future broker's resetDeliveringOnStart could requeue — and an unmanaged,
  // idle-exiting broker may never restart, so the message would be invisible to check_messages
  // indefinitely. retire() is idempotent, so a double signal (or a /retire already in flight)
  // is a no-op.
  process.on("SIGINT", () => { void retire(); });
  process.on("SIGTERM", () => { void retire(); });

  // --- HTTP Server ---
  httpServer = Bun.serve({
    port: PORT,
    hostname: "0.0.0.0",
    async fetch(req, server) {
      const socketInfo = server.requestIP(req);
      const clientIp = socketInfo?.address ?? "unknown";
      if (!isAllowedIp(clientIp, config.allowed_ips)) {
        console.error(`[claude-peers broker] Rejected connection from ${clientIp}`);
        return Response.json({ error: "forbidden" }, { status: 403 });
      }

      const url = new URL(req.url);
      const path = url.pathname;

      if (req.method !== "POST") {
        if (path === "/health") {
          return Response.json({
            status: "ok", peers: (selectAllPeers.all() as unknown[]).length,
            machine: config.machine, remote_peer_count: (selectAllRemotePeers.all() as unknown[]).length,
            protocol_version: PROTOCOL_VERSION,
            capabilities: { drainedCounter: true },
          });
        }
        return new Response("claude-peers broker (federated)", { status: 200 });
      }

      // Control plane is loopback-only; the federation allowlist authorizes only /gossip and
      // /forward-message. Every other POST drives a local session (registers delivery targets,
      // injects into a tmux pane via deliverNext, drains a queue, retires the broker), so a
      // remote allowlisted sibling must not reach it directly — it reaches local peers only
      // through /forward-message, which this broker originates after resolving the target.
      // Gate before parsing the body and before bumping the idle window: an unauthorized
      // request is neither trusted input nor real traffic.
      if (!isFederationRoute(path) && !isLoopback(clientIp)) {
        console.error(`[claude-peers broker] rejected non-loopback control-plane ${path} from ${clientIp}`);
        return Response.json({ error: "forbidden" }, { status: 403 });
      }

      try {
        // Loopback-gated control plane, single trusted client (our MCP server) — see
        // ControlPlaneRequest. The cast restores the per-route field types from `unknown`.
        const rawBody = await req.json();
        const bodyFields = rawBody && typeof rawBody === "object"
          ? rawBody as Record<string, unknown>
          : {};
        // Per-session capability auth, before the idle bump (an unauthorized request is neither
        // trusted input nor real traffic, like the loopback gate above). Every mutating control-
        // plane call binds to the session that registered it: the presented Authorization: Bearer
        // token must equal the stored token for the call's principal — from_id for /send-message,
        // which is what blocks forging a sender; id otherwise. Exempt: /register (mints the token),
        // /retire (a broker-lifecycle call from a NEW server that never registered here, so it
        // holds no token), /list-peers (read-only browsing, and it must strip the token column it
        // would otherwise return), and federation routes (cross-machine, IP-gated; the token never
        // crosses a machine boundary). A missing token 401s unless ALLOW_UNSIGNED AND the principal
        // is a genuine pre-v3 NULL-token row (see below); a wrong token always 401s.
        const tokenExempt = path === "/register" || path === "/retire" || path === "/list-peers" || isFederationRoute(path);
        if (!tokenExempt) {
          const principal = path === "/send-message" ? bodyFields.from_id : bodyFields.id;
          const auth = req.headers.get("authorization") ?? "";
          const presented = auth.startsWith("Bearer ") ? auth.slice(7) : null;
          const row = typeof principal === "string" && principal.length > 0
            ? tokenForPeer.get(principal) as { token: string | null } | null
            : null;
          const valid = presented !== null && row?.token != null && row.token === presented;
          // The unsigned grace covers exactly one principal: a genuine pre-v3 row whose token is
          // still NULL — a legacy client that registered before tokens existed and cannot present
          // one yet. A principal that already minted a token must ALWAYS present it, or mere header
          // omission would reopen the from_id forgery for the whole upgrade window; an unknown
          // principal (no row) is not a legacy peer either, so it gets no pass.
          const legacyUnsigned = ALLOW_UNSIGNED && presented === null && row != null && row.token == null;
          if (!valid && !legacyUnsigned) {
            return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
          }
        }
        const validationError = validateControlPlaneBody(path, rawBody);
        if (validationError) return validationError;
        const body = rawBody as ControlPlaneRequest;
        // Refresh the idle window only for traffic that represents local work — see
        // bumpsIdleWindow for which paths do not (sibling federation, and read-only /list-peers
        // browsing). Self-exit reaps a broker with no LOCAL work; a federated broker otherwise
        // gets its idle clock reset forever by a sibling's periodic gossip and never reaps
        // itself. (/health is a GET handled above and never reaches here.)
        if (bumpsIdleWindow(path)) lastActivityAt = Date.now();
        // While retiring, refuse every path that creates new persistent work or can
        // start a delivery — /heartbeat drives deliverNext, so it must be refused too,
        // or a heartbeat at a drain-loop yield could start a send the broker then exits under.
        // /heartbeat-probe mutates liveness and must not extend a retiring broker's lifetime.
        if (retiring && (path === "/register" || path === "/send-message" || path === "/forward-message" || path === "/heartbeat" || path === "/heartbeat-probe")) {
          return Response.json({ ok: false, error: "broker retiring" }, { status: 503 });
        }
        switch (path) {
          case "/register":
            // Loopback-only (gated above), so the pane/socket coordinates are trusted here.
            return Response.json(await handleRegister(body));
          case "/heartbeat-probe":
            updateLastSeen.run(new Date().toISOString(), body.id);
            return Response.json({ ok: true });
          case "/heartbeat": {
            updateLastSeen.run(new Date().toISOString(), body.id);
            // Drain this recipient's queued backlog in id order (serial per recipient),
            // continuing only while each attempt delivers. A non-delivery (no backend,
            // or a failed/blocked head-of-line) stops the drain: under FIFO nothing
            // behind a blocked head can go first, and stopping avoids re-spawning
            // against a failing pane on every iteration. Burst-scoped so the bell rings once,
            // after the last lease of the drain, rather than between two of them.
            let drained = 0;
            await withDeliveryBurst(body.id, async () => {
              for (; drained < MAX_HEARTBEAT_DRAIN; drained++) {
                const d = await deliverNext(body.id);
                if (d !== "accepted") break; // only a successful inject continues the drain
              }
            });
            if (drained === MAX_HEARTBEAT_DRAIN) {
              console.error(`[claude-peers broker] heartbeat drain hit the ${MAX_HEARTBEAT_DRAIN}-attempt cap for ${body.id}; backlog continues next heartbeat`);
            }
            return Response.json({ ok: true, doorbell: readDoorbellCounters(DB_PATH, body.id) });
          }
          case "/set-summary":
            updateSummary.run(body.summary, body.id);
            return Response.json({ ok: true });
          case "/list-peers": return Response.json(handleListPeers(body));
          case "/send-message": return Response.json(await handleSendMessage(body));
          case "/poll-messages": return Response.json(handlePollMessages(body));
        case "/peek": return Response.json(handlePeek(body));
          case "/unregister":
            // Remove the departing peer and its now-unreachable mail. A peer id is ephemeral
            // (a fresh id per session, never reused), so a graceful exit's undelivered mail is
            // addressed to an id nothing will poll again — deleting it is the documented model,
            // not loss. Routed through removePeerOrDefer so an in-flight delivery resolves
            // against a peer that still exists instead of orphaning its row; list-peers filters
            // dead pids, so the session disappears from listings immediately regardless.
            removePeerOrDefer(body.id);
            return Response.json({ ok: true });
          case "/gossip": return Response.json(handleGossip(body));
          case "/forward-message": return Response.json(await handleForwardMessage(body));
          case "/retire": {
            // Loopback-gated above with the rest of the control plane: only a local caller may
            // retire the broker, so a remote allowlisted sibling cannot DoS the sessions it serves.
            void retire();
            return Response.json({ ok: true });
          }
          default: return Response.json({ error: "not found" }, { status: 404 });
        }
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        console.error(`[claude-peers broker] ${path} failed: ${message}`);
        return Response.json({ error: message }, { status: 500 });
      }
    },
  });

  console.error(`[claude-peers broker] listening on 0.0.0.0:${PORT} (machine: ${config.machine}, db: ${DB_PATH})`);

  // Startup reconcile. resetDeliveringOnStart requeued whatever a dead broker left mid-lease,
  // so those recipients' queued prefixes are releasable again — but any ring that broker
  // withheld while the lease was open died with it: the re-ring is owed by a burst that ended
  // with the process. Nothing else would ever write those markers, because a poll-only row is
  // never pushed and so no future settle is guaranteed. Ring for every recipient still holding
  // poll-only mail, so a crash inside the lease window costs a wake rather than a message.
  // Idempotent: a row that already rang re-rings the same max-pending id, which is no advance
  // and so no spurious wake.
  //
  // After the bind, deliberately, and this is the only ring that needs saying so: every other
  // one is behind an HTTP request and so cannot happen before the port is ours. ensureBroker()
  // probes /health and then spawns, so two sessions racing that gap both start and both open the
  // db; only the port bind picks one. Ringing first meant the loser wrote markers on its way out
  // of a process that never served, and worse, wrote them concurrently with the winner --
  // writeDoorbell's clamp is a read-then-write, and two of those interleaving tear the count
  // ("10" over "9" leaves "90"; O_TRUNC lands at open, not at write). Bun.serve throws on a taken
  // port and nothing catches it, so past this line the loser is gone and the clamp has the single
  // writer it needs. Anything ringing before this line reopens that race.
  // Ring exactly where no future settle will, which is ringDoorbellAfterSettle's own rule and
  // needs no help here: it withholds from any recipient with a push still queued, so a
  // recipient whose backlog resetDeliveringOnStart just requeued is skipped and gets its bell
  // from that push's own withDeliveryBurst instead. This loop only has to say which recipients
  // to offer, because the reconcile is the one ring path with no burst to fire on its behalf.
  for (const r of selectQueuedRecipients.all() as { to_id: string }[]) {
    ringDoorbellAfterSettle(r.to_id);
  }
}
