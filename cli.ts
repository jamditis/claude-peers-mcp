#!/usr/bin/env bun

/**
 * claude-peers CLI
 *
 * Utility commands for managing the broker and inspecting peers.
 *
 * Use `bun cli.ts <command>` from a source checkout.
 *
 * Usage:
 *   bunx --no-install claude-peers-mcp cli status          — Show broker status and all peers
 *   bunx --no-install claude-peers-mcp cli peers           — List all peers
 *   bunx --no-install claude-peers-mcp cli send <id> [--urgency <tier>] <msg> — Send a message to a peer
 *   bunx --no-install claude-peers-mcp cli check <id> --owner-pid <pid> [--json] — Read and consume a session's mail
 *   bunx --no-install claude-peers-mcp cli doctor [--json] — Diagnose broker, backend, and queue health
 *   bunx --no-install claude-peers-mcp cli ping-siblings   — Ping all sibling brokers and report latency
 *   bunx --no-install claude-peers-mcp cli kill-broker     — Stop the broker daemon
 */

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { watchDoorbell } from "./shared/watch-doorbell.ts";
import { readOwnedToken } from "./shared/check-mail.ts";
import { formatMessages, type MailRow, messagesJson } from "./shared/format-messages.ts";
import {
  buildPaneCommandArgs, classifyPaneReadiness, 
  isPidDead, makeSpawnTmuxQuery,pidProbe, resolveChannelPushCap,
} from "./delivery.ts";
import type { PeersConfig } from "./shared/config.ts";
import { DEFAULT_PUSH_DELAY_MS, loadConfig } from "./shared/config.ts";
import {
  buildDoctorReport, type ConfigFacts, doctorExitCode, formatDoctorReport,
  partitionSiblings, probeBroker, probeSiblings, readStoredPeers, readStoreFacts, resolveDoctorDbPath, resolvePeerFacts,
  type StoreFacts,
} from "./shared/doctor.ts";
import { describeSendOutcome } from "./shared/format-send.ts";
import { FORWARD_TIMEOUT_MS, PROTOCOL_VERSION, type SendResult } from "./shared/types.ts";
import { urgencyDegradesWarning } from "./shared/urgency.ts";

// Load config once; CLI may run without it for basic commands
let config: PeersConfig | null = null;
try {
  config = loadConfig();
} catch {
  // Config is optional — commands that need it will handle the null case
}

const BROKER_PORT = config?.port ?? parseInt(process.env.CLAUDE_PEERS_PORT ?? "7899", 10);
const BROKER_URL = `http://127.0.0.1:${BROKER_PORT}`;

async function brokerFetch<T>(path: string, body?: unknown, token?: string, base = BROKER_URL, timeoutMs = 3000): Promise<T> {
  const headers: Record<string, string> = {};
  if (body) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  const opts: RequestInit = body
    ? { method: "POST", headers, body: JSON.stringify(body) }
    : Object.keys(headers).length ? { headers } : {};
  const res = await fetch(`${base}${path}`, {
    ...opts,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`${res.status}: ${await res.text()}`);
  }
  return res.json() as Promise<T>;
}

const cmd = process.argv[2];

const helpArgs = cmd === "send" ? process.argv.slice(2, 4) : process.argv.slice(2);
if (helpArgs.some((arg) => arg === "--help" || arg === "-h")) {
  printUsage();
  process.exit(0);
}

switch (cmd) {
  case "status": {
    try {
      const health = await brokerFetch<{
        status: string;
        peers: number;
        machine?: string;
        remote_peer_count?: number;
      }>("/health");
      const machinePart = health.machine ? ` — ${health.machine}` : "";
      const remotePart =
        health.remote_peer_count !== undefined
          ? `, ${health.remote_peer_count} remote peer(s)`
          : "";
      console.log(
        `Broker: ${health.status}${machinePart} (${health.peers} local peer(s)${remotePart})`
      );
      console.log(`URL: ${BROKER_URL}`);

      const totalPeers = (health.peers ?? 0) + (health.remote_peer_count ?? 0);
      if (totalPeers > 0) {
        const peers = await brokerFetch<
          Array<{
            id: string;
            pid: number;
            cwd: string;
            git_root: string | null;
            tty: string | null;
            summary: string;
            last_seen: string;
            machine?: string;
            is_remote?: boolean;
          }>
        >("/list-peers", {
          scope: "machine",
          cwd: "/",
          git_root: null,
        });

        console.log("\nPeers:");
        for (const p of peers) {
          const remoteTag = p.is_remote ? " [remote]" : "";
          const machineTag = p.machine ? ` (${p.machine})` : "";
          console.log(`  ${p.id}${remoteTag}${machineTag}  PID:${p.pid}  ${p.cwd}`);
          if (p.summary) console.log(`         ${p.summary}`);
          if (p.tty) console.log(`         TTY: ${p.tty}`);
          console.log(`         Last seen: ${p.last_seen}`);
        }
      }
    } catch {
      console.log("Broker is not running.");
    }
    break;
  }

  case "peers": {
    try {
      const peers = await brokerFetch<
        Array<{
          id: string;
          pid: number;
          cwd: string;
          git_root: string | null;
          tty: string | null;
          summary: string;
          last_seen: string;
          machine?: string;
          is_remote?: boolean;
        }>
      >("/list-peers", {
        scope: "machine",
        cwd: "/",
        git_root: null,
        repo_key: null,
      });

      if (peers.length === 0) {
        console.log("No peers registered.");
      } else {
        for (const p of peers) {
          const remoteTag = p.is_remote ? " [remote]" : "";
          const machineTag = p.machine ? ` (${p.machine})` : "";
          const parts = [`${p.id}${remoteTag}${machineTag}  PID:${p.pid}  ${p.cwd}`];
          if (p.summary) parts.push(`  Summary: ${p.summary}`);
          console.log(parts.join("\n"));
        }
      }
    } catch {
      console.log("Broker is not running.");
    }
    break;
  }

  case "send": {
    const toId = process.argv[3];
    if (toId?.startsWith("-")) {
      printUsage();
      process.exit(2);
    }
    let rest = process.argv.slice(4);
    // The CLI keeps push-on-send as its default: existing scripts (wake announcements,
    // ops nudges) rely on the message landing in the pane now. The flag opts into the
    // cheaper tiers; agents going through the MCP tool default to "normal" instead.
    let urgency: "interrupt" | "normal" | "fyi" = "interrupt";
    if (rest[0] === "--urgency") {
      const tier = rest[1];
      if (tier !== "interrupt" && tier !== "normal" && tier !== "fyi") {
        console.error("--urgency must be interrupt, normal, or fyi");
        process.exit(1);
      }
      urgency = tier;
      rest = rest.slice(2);
    }
    const msg = rest.join(" ");
    if (!toId || !msg) {
      console.error("Usage: bunx --no-install claude-peers-mcp cli send <peer-id> [--urgency interrupt|normal|fyi] <message> (or bun cli.ts send from a checkout)");
      process.exit(1);
    }
    // A broker older than the urgency tiers ignores the field and keeps its old
    // push-on-send behavior, so a non-interrupt send there silently lands as an
    // interrupt. Probe once and warn
    // (do not fail closed) so the operator sees the degradation during a rolling
    // upgrade. Only for non-interrupt urgency, so the default push-on-send path keeps
    // its single round trip. (#30)
    if (urgency !== "interrupt") {
      let brokerProtocol: number | null = null;
      try {
        const h = await brokerFetch<{ protocol_version?: number }>("/health");
        // A reachable broker that reports no protocol_version predates the version
        // field entirely (protocol 1), so resolve it to 1 rather than unknown; that
        // is the oldest broker and it will ignore urgency. Only a thrown probe (the
        // broker is unreachable) leaves this null and stays silent, since the send
        // below surfaces that failure on its own. This matches server.ts, which
        // treats a versionless /health as a stale broker to retire.
        brokerProtocol = typeof h.protocol_version === "number" ? h.protocol_version : 1;
      } catch { /* unreachable; stay silent, the send below surfaces the error */ }
      const warning = urgencyDegradesWarning(urgency, brokerProtocol);
      if (warning) console.error(warning);
    }
    // The control plane authenticates the sender, so the CLI registers an ephemeral
    // queued-only peer (no tmux pane -> never a delivery target), sends as that id with its
    // token, then unregisters. Dead-pid filtering hides the row the moment this process exits,
    // so a crash before the finally cannot leave a visible ghost.
    let reg: { id: string; token: string } | null = null;
    try {
      reg = await brokerFetch<{ id: string; token: string }>("/register", {
        pid: process.pid,
        cwd: process.cwd(),
        git_root: null,
        repo_key: null,
        tty: null,
        summary: "",
        machine: config?.machine ?? "cli",
        tailscale_ip: config?.tailscale_ip ?? "127.0.0.1",
        tmux_pane: null,
        tmux_socket: null,
      });
      // Wait past the broker's own forward deadline, so a forward it keeps is reported as kept,
      // not as a failure the user would retry into a duplicate.
      const result = await brokerFetch<SendResult>("/send-message", {
        from_id: reg.id,
        to_id: toId,
        text: msg,
        urgency,
      }, reg.token, BROKER_URL, FORWARD_TIMEOUT_MS + 5_000);
      if (result.ok) {
        // A kept message is not delivered yet; say so instead of "sent".
        console.log(result.delivery === "kept" ? describeSendOutcome(toId, result) : `Message sent to ${toId}`);
      } else {
        console.error(`Failed: ${result.error}`);
      }
    } catch (e) {
      console.error(`Error: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      if (reg) {
        try { await brokerFetch("/unregister", { id: reg.id }, reg.token); } catch {}
      }
    }
    break;
  }

  // Operator diagnostics (issue #73). Strictly read-only: it probes /health and /list-peers,
  // opens db_path readonly, and asks tmux what a pane is running. It registers nothing, marks
  // nothing delivered, and reads no message text — every queue answer below is a count or an age.
  //
  // It also deliberately does NOT refuse an older broker the way server.ts does: a diagnostic
  // that bails on the exact fault it is meant to explain is useless, so an old broker is reported
  // as a check, not treated as fatal.
  case "doctor": {
    const asJson = process.argv.slice(3).includes("--json");
    const configPath = process.env.CLAUDE_PEERS_CONFIG || `${homedir()}/.claude-peers.json`;
    // loadConfig validates that the required keys are PRESENT, not that they hold the right
    // shape, so `"siblings": {}`, `[null]`, and `[{"machine":"b"}]` all load and then throw in
    // the first loop that iterates them. Doctor must survive a broken config — reporting one is
    // half its job — so the entries are partitioned here: the probeable ones are probed, and the
    // rest become a check instead of an unhandled throw that would leave --json emitting nothing.
    const { valid: siblings, invalid: siblingsInvalid } = partitionSiblings(config?.siblings);
    const configFacts: ConfigFacts = {
      path: configPath,
      loaded: config !== null,
      // loadConfig falls back to the zero-config single-host default only when no path was
      // explicitly requested AND the default file is absent — reproduce that test here so the
      // report says which of the two states this host is in.
      defaulted: config !== null && process.env.CLAUDE_PEERS_CONFIG === undefined && !existsSync(configPath),
      siblings_invalid: config === null ? [] : siblingsInvalid,
      error: config === null ? "config could not be loaded (missing, unreadable, or invalid JSON)" : null,
    };

    const doctorFetch = async (url: string, body?: unknown) => {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(3000),
        ...(body === undefined
          ? {}
          : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
      });
      return { ok: res.ok, status: res.status, json: () => res.json() as Promise<unknown> };
    };
    // The network probes come first and can take seconds (a sibling on a dead tailnet burns the
    // full timeout), so the store is read against a clock sampled AFTER them, not before. With a
    // stale timestamp a lease that expired during those seconds still reads as live, and doctor
    // would report QUEUE_LEASE_OK over a jam that was already stuck by the time it looked.
    const [broker, siblingProbes] = await Promise.all([
      probeBroker(doctorFetch, BROKER_URL),
      probeSiblings(doctorFetch, siblings, () => Date.now()),
    ]);

    const observedMs = Date.now();
    // SQLite is read directly, and on purpose: it is the one source that still answers when the
    // broker is down, which is exactly when an operator wants to know what is stuck in the queue.
    const dbPath = resolveDoctorDbPath(config?.db_path, process.env.CLAUDE_PEERS_DB, `${homedir()}/.claude-peers.db`);
    let store: StoreFacts = {
      path: dbPath, integrity: "missing", integrity_detail: "no store file",
      queues_read: false, read_error: null, queues: [], stalled_leases: [], push_capped: [],
    };
    let peers: Awaited<ReturnType<typeof resolvePeerFacts>> = [];
    // An absent store has no peer table to read, and that is a reading, not a failure: it means
    // no session has ever registered here. Only a store that exists and could not be read leaves
    // this false (see checkPeers).
    let peersRead = !existsSync(dbPath);
    if (existsSync(dbPath)) {
      let db: Database | null = null;
      try {
        db = new Database(dbPath, { readonly: true });
        store = readStoreFacts(db, dbPath, observedMs, resolveChannelPushCap(process.env.CLAUDE_PEERS_CHANNEL_PUSH_CAP));
        const stored = readStoredPeers(db);
        // The readiness classifier the broker itself uses (classifyPaneReadiness), so doctor
        // reports exactly the state that would gate a real push. Unlike probePaneReadiness,
        // a faulted probe throws here instead of failing open: delivery must fail open, but a
        // diagnostic must say "unknown" rather than claim a pane it never read is ready.
        const query = makeSpawnTmuxQuery(2000);
        peers = await resolvePeerFacts(stored, {
          nowMs: observedMs,
          isPidAlive: (pid) => !isPidDead(pidProbe(pid)),
          probePane: async (pane, socket) => {
            const { exitCode, stdout } = await query(buildPaneCommandArgs(pane, socket));
            if (exitCode !== 0) throw new Error(`tmux probe exited ${exitCode}`);
            return classifyPaneReadiness(stdout);
          },
        });
        peersRead = true;
      } catch (e) {
        store = {
          ...store, integrity: "unreadable",
          integrity_detail: e instanceof Error ? e.message : String(e),
        };
      } finally {
        db?.close();
      }
    }

    const report = buildDoctorReport({
      now_ms: observedMs,
      expected_protocol: PROTOCOL_VERSION,
      push_delay_ms: config?.push_delay_ms ?? DEFAULT_PUSH_DELAY_MS,
      config: configFacts,
      broker,
      siblings: siblingProbes,
      peers,
      peers_read: peersRead,
      store,
    });
    console.log(asJson ? JSON.stringify(report, null, 2) : formatDoctorReport(report));
    // 0 clean, 1 warnings only, 2 any failure — so a monitor can alert on 2 alone.
    process.exit(doctorExitCode(report));
    break; // unreachable past process.exit; kept so the case cannot fall through if that changes
  }

  case "ping-siblings": {
    if (!config) {
      console.log("No config loaded — cannot determine siblings.");
      break;
    }
    if (config.siblings.length === 0) {
      console.log("No siblings configured.");
      break;
    }
    for (const sibling of config.siblings) {
      try {
        const start = Date.now();
        const res = await fetch(`${sibling.url}/health`, {
          signal: AbortSignal.timeout(5000),
        });
        const latency = Date.now() - start;
        if (!res.ok) {
          console.log(`  ${sibling.machine} (${sibling.url}): error ${res.status}`);
          continue;
        }
        const health = (await res.json()) as {
          status: string;
          peers: number;
          remote_peer_count?: number;
        };
        const remotePart =
          health.remote_peer_count !== undefined
            ? `, ${health.remote_peer_count} remote`
            : "";
        console.log(
          `  ${sibling.machine} (${sibling.url}): ok (${latency}ms, ${health.peers} local peer(s)${remotePart})`
        );
      } catch {
        console.log(`  ${sibling.machine} (${sibling.url}): unreachable`);
      }
    }
    break;
  }

  case "kill-broker": {
    try {
      const health = await brokerFetch<{ status: string; peers: number }>("/health");
      console.log(`Broker has ${health.peers} peer(s). Shutting down...`);
      // Find and kill the broker process listening on the port. lsof is POSIX-only,
      // so branch on platform: netstat -ano on Windows, lsof elsewhere. Without this,
      // `kill-broker` silently reports "not running" on Windows (lsof throws -> catch)
      // even though it is the recovery command server.ts points users to for a stale broker.
      let pids: number[] = [];
      if (process.platform === "win32") {
        // No -p filter: `netstat -p TCP` lists only IPv4 TCP and would miss a broker
        // bound to IPv6 ([::]:port); plain `netstat -ano` includes both. The regex
        // accepts a "TCP" or "TCPv6" proto label and a v4 or bracketed-v6 address.
        const out = new TextDecoder().decode(
          Bun.spawnSync(["netstat", "-ano"]).stdout,
        );
        const seen = new Set<number>();
        for (const line of out.split(/\r?\n/)) {
          // "  TCP    0.0.0.0:7899   0.0.0.0:0   LISTENING   1234"
          // "  TCP    [::]:7899      [::]:0      LISTENING   1234"
          const m = line.match(/^\s*TCP(?:v6)?\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)/i);
          if (m && Number(m[1]) === BROKER_PORT) seen.add(Number(m[2]));
        }
        pids = [...seen];
      } else {
        const out = new TextDecoder().decode(
          Bun.spawnSync(["lsof", "-ti", `:${BROKER_PORT}`]).stdout,
        );
        pids = out
          .trim()
          .split("\n")
          .map((p) => parseInt(p, 10))
          .filter((n) => Number.isFinite(n) && n > 0);
      }
      if (pids.length === 0) {
        // /health just succeeded, so the broker IS running — we simply could not
        // locate its PID on the port. Never claim "stopped" when nothing was killed.
        console.log(
          `Broker is running but its PID could not be found on port ${BROKER_PORT}; nothing was killed. ` +
            (process.platform === "win32"
              ? `Check: netstat -ano | findstr :${BROKER_PORT}`
              : `Check: lsof -i :${BROKER_PORT}`),
        );
      } else {
        // Signal each PID on its own. process.kill can throw ESRCH (the PID exited
        // between the netstat/lsof probe and now) or EPERM (owned by another user).
        // /health already succeeded, so a kill failure is not "broker not running" —
        // report it here instead of letting it fall through to the outer catch.
        const failures: string[] = [];
        let signaled = 0;
        for (const pid of pids) {
          try {
            process.kill(pid, "SIGTERM");
            signaled++;
          } catch (e) {
            failures.push(`PID ${pid}: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
        if (signaled > 0) console.log("Broker stopped.");
        if (failures.length > 0) {
          console.error(
            `Could not signal ${failures.length} broker process(es): ${failures.join("; ")}.` +
              (signaled === 0
                ? " The broker responded to /health but no process could be signaled; " +
                  "it may be owned by another user or exiting on its own."
                : ""),
          );
        }
      }
    } catch {
      console.log("Broker is not running.");
    }
    break;
  }

  // The doorbell watcher (issue #49): block until peer <id> has mail, then print one line and
  // exit so the calling harness re-invokes the session — which reads via check_messages and
  // re-arms. A delivery_kind='none' session has no pane to push into, so this is its
  // near-real-time wake instead of waiting for a manual check. It is notify-only: it reads the
  // broker's marker file (a content-free counter, never the SQLite store or message bodies) and
  // never marks anything delivered, so check_messages stays the single consume path.
  //
  // Mechanism: the marker holds the recipient's max pending id, which only grows. We watch it
  // with fs.watch (inotify/FSEvents — ~zero idle CPU) and treat it as level-triggered state: a
  // slow poll is a safety net for any coalesced/missed event, and we read-after-arm to catch a
  // write that landed during startup. So a dropped event costs at most one poll interval; it is
  // never a missed message.
  // Read and consume this session's mail from a script, as check_messages does (#143).
  case "check": {
    const rest = process.argv.slice(3);
    let id = "";
    let json = false;
    let dbOverride: string | undefined;
    let ownerPid: number | undefined;
    let port = BROKER_PORT;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === "--json") json = true;
      else if (a === "--port") {
        const raw = rest[++i];
        port = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
        if (!Number.isSafeInteger(port) || port < 1 || port > 65535) { console.error("--port requires a TCP port"); process.exit(1); }
      }
      else if (a === "--owner-pid") {
        const raw = rest[++i];
        ownerPid = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
        if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) { console.error("--owner-pid requires a positive PID"); process.exit(1); }
      } else if (a === "--db-path") {
        dbOverride = rest[++i];
        if (!dbOverride || dbOverride.startsWith("--")) { console.error("--db-path requires a path"); process.exit(1); }
      } else if (a?.startsWith("-") || id) {
        printUsage();
        process.exit(2);
      } else id = a ?? "";
    }
    if (!id) {
      console.error("Usage: bunx --no-install claude-peers-mcp cli check <peer-id> --owner-pid <pid> [--db-path <path>] [--port <port>] [--json] (or bun cli.ts check from a checkout)");
      process.exit(1);
    }
    const dbPath = dbOverride ?? resolveDoctorDbPath(config?.db_path, process.env.CLAUDE_PEERS_DB, `${homedir()}/.claude-peers.db`);
    const owned = readOwnedToken(dbPath, id, ownerPid);
    if (!owned.ok) {
      console.error(`check refused: ${owned.reason}. ${owned.fix}`);
      process.exit(1);
    }
    const base = `http://127.0.0.1:${port}`;
    try {
      const result = await brokerFetch<{ messages: MailRow[] }>("/poll-messages", { id }, owned.token, base);
      console.log(json ? messagesJson(result.messages) : formatMessages(result.messages));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // The database named this peer, so a refusal or no answer means another broker is listening.
      const fix = message.startsWith("401") || !/^\d{3}:/.test(message)
        ? ` The broker at ${base} does not serve ${dbPath}. Pass --port with the port your session's broker uses (the port in the config its MCP server loads).`
        : "";
      console.error(`check failed: ${message}.${fix}`);
      process.exitCode = 1;
    }
    break;
  }

  case "doorbell": {
    const rest = process.argv.slice(3);
    let id = "";
    let since: number | null = null;
    let pollMs = 3000;
    let timeoutSec: number | null = null;
    let persistent = false;
    let dbOverride: string | undefined;
    let ownerPid: number | undefined;
    let exclusive = false;
    // Parse a numeric flag value, erroring out on a missing/non-numeric arg rather than letting
    // a silent NaN fall through to a default — a mistyped --since would otherwise behave as "no
    // baseline", the opposite of the intent (and could reintroduce a missed wake).
    const numArg = (flag: string, raw: string | undefined): number => {
      const n = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isSafeInteger(n)) {
        console.error(`${flag} requires a number (got ${raw === undefined ? "nothing" : `"${raw}"`})`);
        process.exit(1);
      }
      return n;
    };
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === "--since") since = numArg("--since", rest[++i]);
      else if (a === "--poll-ms") pollMs = numArg("--poll-ms", rest[++i]);
      else if (a === "--timeout") timeoutSec = numArg("--timeout", rest[++i]);
      else if (a === "--watch") persistent = true;
      else if (a === "--exclusive") exclusive = true;
      else if (a === "--owner-pid") ownerPid = numArg(a, rest[++i]);
      else if (a === "--db-path") {
        dbOverride = rest[++i];
        if (!dbOverride || dbOverride.startsWith("--")) { console.error("--db-path requires a path"); process.exit(1); }
      }
      else if (a?.startsWith("-")) {
        printUsage();
        process.exit(2);
      }
      else if (!id && a) id = a;
    }
    if (!id) {
      console.error("Usage: bunx --no-install claude-peers-mcp cli doorbell <peer-id> [--since <id>] [--poll-ms <ms>] [--timeout <sec>] [--watch] [--db-path <path>] [--owner-pid <pid>] [--exclusive] (or bun cli.ts doorbell from a checkout)");
      process.exit(1);
    }
    const dbPath = dbOverride ?? config?.db_path;
    if (!dbPath || (ownerPid !== undefined && ownerPid <= 0)) {
      console.error("doorbell requires a database path and a positive owner PID when supplied");
      process.exit(1);
    }
    try {
      let drainedCounter = false;
      if (since === null) {
        try {
          const health = await brokerFetch<{ capabilities?: { drainedCounter?: boolean } }>("/health");
          drainedCounter = health.capabilities?.drainedCounter === true;
        } catch { /* An unavailable handshake keeps the queue-head baseline. */ }
        if (!drainedCounter) console.error("doorbell: broker does not advertise drainedCounter; using the queue-head marker. Re-arm before check_messages, or use --since with the last watcher mark to cover the launch gap.");
      }
      process.exitCode = await watchDoorbell({
        dbPath, id, since, pollMs, timeoutSec, persistent, ownerPid, exclusive, drainedCounter,
        metadata: process.env.CLAUDE_PEERS_DOORBELL_METADATA === "1",
      });
    } catch (error) {
      console.error(`doorbell failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
    break;
  }

  default:
    printUsage();
}

function printUsage() {
  console.log(`claude-peers CLI

Usage:
  Installed package: bunx --no-install claude-peers-mcp cli <command>
  Source checkout: bun cli.ts <command>
  Run from the directory whose node_modules contains the pinned package.

Commands:
  status          Show broker status and all peers
  peers           List peers
  send <id> [--urgency interrupt|normal|fyi] <msg>  Send a message to a peer
  check <id> --owner-pid <pid> [--db-path <path>] [--port <port>] [--json]  Read and consume this session's mail, as check_messages does
  doorbell <id> [--since <id>] [--timeout <sec>] [--watch] [--db-path <path>] [--owner-pid <pid>] [--exclusive]  Wait for mail that will not push
  doctor [--json]  Diagnose broker, backend, and queue health (exit 0 ok, 1 warnings, 2 failures)
  ping-siblings   Ping each sibling broker and report latency
  kill-broker     Stop the broker daemon`);
}
