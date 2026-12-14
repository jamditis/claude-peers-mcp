---
description: Use Bun instead of Node.js, npm, pnpm, or vite.
globs: "*.ts, *.tsx, *.html, *.css, *.js, *.jsx, package.json"
alwaysApply: false
---

# claude-peers

Peer discovery and messaging over stdio MCP for client sessions. There is no channel adapter. Current user guides start at [docs/README.md](docs/README.md); the [compatibility contract](docs/compatibility.md) records client and platform evidence.

## Product and deployment boundary

This repository is the canonical source for the reusable product and the planned `claude-peers-mcp` npm package. A maintainer's personal deployment consumes the released package; machine-specific configuration, service overrides, local policy, version pins, and private automation stay outside this repository, and secret values stay in a credential vault. Do not create a second core repository or long-lived private fork for personal use.

Before package or deployment work, read [Decision 0001](docs/decisions/0001-package-and-personal-deployment-boundary.md) and [roadmap #85](https://github.com/jamditis/claude-peers-mcp/issues/85). A private deployment repository is warranted only after executable deployment artifacts need their own version history, and it must consume the npm package rather than copy the broker.

Public beta install, delivery, and federation reports use the GitHub issue forms. Security reports use the private route in `SECURITY.md`.

## Architecture

- Managed doorbell recipes initialize absent markers before host handoff without resetting counters. A watcher with `--owner-pid` never recreates a removed marker, including at startup, and exits `4` for an obsolete peer binding. Only legacy/manual watchers initialize their marker at launch. `/peek`, `/heartbeat` and `/poll-messages` return the broker's db_path with its mark and drained counters. When the MCP server's own db_path names a different file, it copies them (clamped) into its own marker, so the session still wakes (#146); on a shared file the broker stays the only writer.

- `shared/doorbell-session.ts` and `shared/watch-doorbell.ts` - Host-assisted startup handoff and CLI watcher. Initialization asks for `peek_messages`; its recipe pins the authenticated response ID, absolute paths, marker snapshot and MCP owner PID. With the recipe's explicit `--since`, the host launches one session-owned task, rearms before draining, and cancels on disconnect. Default manual watchers drain before re-arming. The CLI's optional exclusive lock refuses duplicates, reports local readiness separately from mail, and cleans up on ordinary completion/cancellation/owner exit. A re-arm takes over a lock whose recorded watcher PID has exited; a live or unreadable lock refuses and names the process and the command that inspects it. Each poll confirms the watcher still holds its own lock and exits `3` when another re-arm replaced it. This is not a host task API or automatic wake support; see [session startup handoff](docs/delivery.md#session-startup-handoff). No active runtime or host configuration is changed by this code.

- `broker.ts` — Singleton HTTP daemon on localhost:7899 + SQLite. Auto-launched by the MCP server. Owns delivery: it routes each message to the recipient's backend (tmux pane via `send-keys`, or none → leave queued for `check_messages`) and runs the lease state machine. Push is gated on urgency: a row is pushed only once its `push_after` deadline is due (`interrupt` = now, `normal` = after `push_delay_ms`, `fyi`/floored forward = never — NULL, poll-only); when one row comes due the rest of the recipient's pushable backlog is promoted to ride the same flush. `coalesce_pushes` is an off-by-default broker opt-in that claims up to eight queued rows and 64 KiB as one tmux paste; each row keeps its own reply tag, lease state, confirmation, and retry. `PROTOCOL_VERSION = 11`; a newer MCP server retires an older broker via a version handshake on `/health`. Cross-machine outbox (#147): a forward carries a `forward_id`; when a protocol-11 sibling does not answer, the sender keeps the forward in the `outbox` table, reports `delivery: "kept"`, and sends it oldest first after the next successful gossip to that sibling (one flush per sibling at a time; no timer). The receiver deduplicates by `forward_id` in `forward_seen` (written in the same transaction as the message, never pruned), checked before the live-recipient gate; a seen hit whose message row is gone answers ok when the recipient lives (delivered and pruned) and ok:false when it ended (deleted, perhaps unread). A refused kept forward is removed and the sender gets a `broker@<machine>` notice; if the sender has ended too, the broker logs the ids only. Owns per-session capability-token auth: mints a 256-bit token at `/register` (stored on the `peers.token` column) and gates every mutating control-plane call on `Authorization: Bearer <token>` matching the call principal (`from_id` for `/send-message`, `id` otherwise), so a forged `from_id` 401s. `/register`, `/retire`, `/list-peers`, and the federation routes (`/gossip`, `/forward-message`) are token-exempt; `/list-peers` strips the token column via `stripToken` so the read route never leaks the secret. `CLAUDE_PEERS_ALLOW_UNSIGNED=1` is an upgrade-window grace that accepts only a missing token on a genuine pre-v3 NULL-token row (a wrong token always 401s).
- `server.ts` — MCP stdio server, one per Claude Code instance. Registers with the broker, reporting its own tmux pane as a delivery target, and exposes the tools. Captures the capability token returned by `/register` and presents it as `Authorization: Bearer` on every subsequent control-plane call. If a live server loses its broker, a refused connection triggers one single-flight restart; the server proves its persisted registration with the liveness-only `/heartbeat-probe` route so the peer id and queued mail survive and stale liveness refreshes immediately without draining mail, or re-registers only when a replacement broker returns `401` for the old capability. The original operation retries once. No channel push — delivery is broker-side. The `peek_messages` tool calls `/peek` and reports the session's own id plus its pending count/max-id without consuming — how a session learns the id to arm the doorbell with.
- `shared/broker-fetch.ts` — Broker request recovery boundary: recognizes only side-effect-safe connection refusals and pre-dispatch `401` responses, shares one recovery across concurrent callers, rewrites caller principal fields to the new peer id, and caps every operation at one retry. A registered session sends one lightweight authenticated `/heartbeat-probe` before token-exempt `/list-peers`, so an empty replacement broker cannot return a misleading successful read while the session remains unregistered; a pre-9 broker returns `404` for that no-delivery route and is retired before the read. Concurrent late failures retain the peer id carried when their request was dispatched. Ambiguous transport failures pass through untouched.
- The doorbell (#49) — the near-real-time wake for mail that nothing will ever auto-push, which otherwise sits unseen until the recipient's next manual `check_messages`. The broker writes a per-recipient marker file (`shared/notify.ts`) holding the recipient's max pending row id (`ringDoorbell`, called after insert in `handleSendMessage`/`handleForwardMessage`). It rings for exactly the rows `isPollOnly` identifies — the single predicate the sender-facing `poll_only` report also uses, so the two cannot drift: a recipient this host can't push to at all (`delivery_kind='none'`, no pane, no tmux), **or** a row outside the push channel whatever the pane holds (`push_after IS NULL` — an `fyi`, or a forward floored by `floor_remote_forwards`). The second half is why a tmux recipient is not simply skipped: a floored remote forward to a peer that *has* a pane gets neither a push nor a bell, and used to strand. Pushable rows still ring nothing — they get the inject instead. The marker means "readable up to here", not "exists up to here": a poll releases only the contiguous queued prefix, so a ring is **withheld while a delivery lease is open** (and while a queued push is still waiting to take one) and re-rung by `ringDoorbellAfterSettle` from `deliverNext`'s `finally` once it resolves — otherwise the advance would be spent on mail the woken session can't read yet, and the row would strand until unrelated mail rang. What bounds that withhold is the push *leaving* the queue, so a pane whose `send-keys` keeps exiting non-zero used to hold it shut forever: the row was requeued still pushable, and the poll-only mail behind it was readable but never announced (#70). Demotion is the bound — `notePushFailure` counts consecutive failed capture/send attempts per row in the `push_failures` column (reset by a delivery) and, at `DEFAULT_PUSH_FAILURE_DEMOTION_CAP` (5, `decidePushDemotion`), clears `push_after` on the recipient's **whole queued pushable backlog** (`demoteQueuedPushable`), not just the row that tripped the cap: the streak is evidence about the *pane*, and demoting one row leaves the next one pushable, so the withhold would stay shut and each younger row would have to earn its own run. Nothing is dropped, the withhold opens, and that attempt's own settle announces the whole readable backlog; mail arriving afterward starts pushable again, so a recovered pane is retried and a broken one costs one cap-run per recovery attempt. Only one outcome counts toward the streak, and `countsAsPushFailure` is the single rule: a capture or send that ran and exited non-zero. `deliverViaTmux` reports the look-alikes through callbacks so the broker can exclude them — `onDefer` (a not-ready pane, which keeps its own #42 counter) and `onFault` (the attempt never reached the pane: the spawn rejected, or the capture/send outlived its deadline and `makeSpawnTmuxQuery`'s kill-timer ended it — a kill resolves as exit 128+signal, indistinguishable from a real failure unless the spawner says so). A host-side blip must not demote a healthy pane's mail, so a fault neither advances nor clears the run. Demoted `interrupt`s lose their push urgency, which is logged rather than done silently — counted over the whole demoted set (`demoteQueuedPushable` returns `{demoted, interrupts}`), since a `normal` head can carry interrupts behind it that a head-only log would drop. Because a bulk demotion can also catch a row inserted moments earlier, `handleForwardMessage` derives its sender-facing `poll_only` from the row's push_after read back after the burst (`readPushAfter`), never from the value it inserted: reporting the stale one would promise the sender a push the same request had just taken away. When another request owns the recipient's attempt, that read cannot be conclusive — the forward's own `deliverNext` returns at the in-flight guard without waiting — so `reportedPollOnly` omits the field instead of guessing, and `describeSendOutcome`'s absent-value wording (already there for pre-#39 brokers) holds either way; waiting on the foreign attempt was rejected because it can outlast the originating broker's 5s forward abort, turning a slightly optimistic flag into a false "unreachable". (The local send path reports only `delivery`, itself read post-attempt, so it has no such skew.) `bun cli.ts doorbell <id>` watches that marker (`fs.watch` + debounce + read-after-arm + slow poll fallback), treats it as level-triggered state (the counter only grows, so a missed event costs at most one poll interval, never a message), and exits when it is above the baseline. When /health advertises capabilities.drainedCounter=true, a default manual watcher uses the broker's last drained counter: the session calls `check_messages`, then starts or re-arms the watcher, so mail arriving in the launch gap still wakes it. Without that capability, the watcher retains the queue-head baseline with one stderr note; arm before draining or pass the last watcher mark with --since to cover the launch gap. Explicit `--since` watchers and managed recipes re-arm before draining. Notify-only: the marker remains a numeric counter. Local watchers may opt in to a mark-bound sidecar with classified kinds, urgency and opaque sender IDs. Neither source contains message bodies or requires a SQLite read, and nothing in this path marks a row delivered, so `check_messages` stays the single consume path. `/peek` is the authenticated (token-gated, recipient-scoped) non-consuming read behind `peek_messages`. A session with no watcher is unaffected (the write lands in an unwatched file) and degrades to today's poll-only floor.
- `shared/notify.ts` — Pure doorbell-marker helpers: `doorbellDir`/`doorbellPath` derive the signal path `${db_path}.doorbells/<id>.mark`; a filename-safe-id guard blocks path traversal. `writeDoorbell`/`readDoorbell` maintain the monotonic signal, and `writeDrainedDoorbell`/`readDrainedDoorbell` maintain the adjacent `.mark.drained` counter for default manual watchers. Both are best-effort counters. The adjacent `.mark.metadata` sidecar carries the bounded classification projection. The CLI reads it for opt-in watchers only and filters the drained prefix. `removeDoorbell` removes all three files when the peer is deleted.
- `delivery.ts` — Pure, testable delivery logic (lease state machine, tmux target resolution, bracketed-paste formatting + C0 stripping (urgency-aware: reply hint only on `interrupt`, `fyi` tag), ordered next-deliverable selection over the pushable channel, the urgency helpers (`pushAfterFor`, `hasDuePush`, `promoteQueuedForFlush`), the failed-push demotion rule (`decidePushDemotion`/`countsAsPushFailure` plus the `push_failures` storage helpers and `demoteQueuedPushable`), the timeout-reporting tmux seam (`makeSpawnTmuxQuery`), liveness probe, retention prune, `generateAuthToken` for the capability token). Delivery into a pane uses one stdout-capturing seam: `probePaneReadiness` (the defer signal — a clean probe that identifies a shell requeues the row and fires `onDefer`), then `capture-pane -p -J` checks the visible screen with `classifyPaneDialog` (push requires the framed Claude Code input box with no dialog hint below it; unreachable captures count toward failed-push demotion, while spawn faults and timeouts do not); finally the atomic inject `buildGuardedTmuxArgs` builds — one `tmux if-shell -F -t <pane> <buildPaneReadyFormat predicate> '<send-keys ...>'` process that re-checks the pane and types in the same uninterrupted server callback (tmux's `-F` branch is synchronous: format, `args_make_commands_now`, `cmdq_insert_after`, no `CMD_RETURN_WAIT`), so the window in which a session exiting between probe and send is pasted into shrinks from two client round-trips to microseconds — the floor tmux offers, since there is no compare-and-swap send (#44). Each branch prints a marker `classifyGuardedSend` reads (`if-shell` will not report the predicate in its exit code, and a `run-shell` else branch poisons the tmux server); a guard suppression is a defer, not a failed push, and a marker-less or non-shell answer still delivers, keeping the denylist fail-open. `broker.ts` composes these; tests import them directly.
- `shared/types.ts` — Shared types for the broker API, including `PROTOCOL_VERSION`, the `delivery_state` schema, and the per-session capability `token` field on `RegisterResponse`.
- `shared/repo-key.ts` — Derives the worktree display root and a canonical common-git-dir key. Repo-scoped discovery uses that key to group one repository's main checkout and linked worktrees, with compatible fallbacks for older Git. During a protocol-9-to-10 upgrade, the broker derives keys for keyless registrations and persisted rows so long-lived legacy sessions remain discoverable across worktrees.
- `shared/config.ts` — Config loader. `floor_remote_forwards` defaults true and leaves cross-machine forwards queued for `check_messages`; set it `false` to enable remote push eligibility. Local messages follow urgency and backend readiness. `coalesce_pushes` defaults false and enables bounded tmux paste batching when true. See [configuration](docs/configuration.md) and [delivery](docs/delivery.md).
- `shared/summarize.ts` — Git-context helpers (`getGitBranch`, `getRecentFiles`) and `buildAutoSummary`, which seeds a peer's summary at registration from git state (`[auto] <branch>; recent: <files>`, ≤140 chars, empty outside a git repo, never throws). `set_summary` overwrites the seed once the session knows its task.
- `shared/format-peers.ts` — Compact `list_peers` rendering: `formatPeerList` (one head line per peer + indented summary, 200-char display cap that keeps the head of the summary, newlines collapsed) and `formatAge` (relative ages, clock-skew clamp, null on unparseable).
- `shared/mcp-contract.ts` — The advertised MCP server identity and five public tool definitions. `tests/compatibility.test.ts` pins tool names, input schema shapes, enums, and server/package version alignment so an accidental public-contract change fails CI.
- `shared/doctor.ts` — Pure operator diagnostics behind `bun cli.ts doctor` (#73). Gathers facts through injected seams (a fetch, a read-only `Database`, a pid probe, a tmux pane query reusing `classifyPaneReadiness`) and turns them into structured checks, each with a stable code, an explanation, and a remediation; `cli.ts` renders text or `--json`. Two invariants: **read-only** (probes `/health` + `/list-peers`, opens `db_path` readonly, adds no broker route and does not touch `PROTOCOL_VERSION` — an older broker is *reported*, never retired, since a diagnostic that refuses to run against the fault it explains is useless), and **never leaks** (a deliberate column allow-list: no `peers.token`, no `messages.text`, no `lease_token`, no env values; queue state is counts and ages only, and `redact` scrubs token-shaped runs out of foreign error strings). Distinguishes broker-alive from broker-can-serve, a dead pid from a stale heartbeat from a live-but-unready pane, and stalled leases (reusing the broker's own `HOLDERLESS_DELIVERING` predicate, so a future-lease/null-token jam is not called healthy) / deferred panes / push-capped rows. Observation must not perturb: `bumpsIdleWindow` in `delivery.ts` keeps `/list-peers` from refreshing the broker's idle-exit window, so a monitor polling doctor cannot hold an otherwise-idle broker open. Legacy stores degrade rather than fail — both the peer and the message projections are built from `PRAGMA table_info`, down to a protocol-1 `delivered` column, since a read-only reader can never run the broker's migration. Backlog staleness scales with the node's `push_delay_ms`; every foreign string (peer names, `/health` `status`/`machine`, error text) goes through `redact` + `displaySessionName` so nothing can forge a check line; probes (siblings, panes) run concurrently and the store is read against a clock sampled *after* them, so a lease that expires mid-run is not missed. It refuses to fake a clean read: unread queue or peer data reports `QUEUE_UNAVAILABLE`/`PEERS_UNAVAILABLE` rather than an empty-and-green section, a failed peer read suppresses the peer-dependent queue verdicts instead of calling live recipients' mail orphaned, a `quick_check` corruption verdict survives the later query that trips over the same damage (recover-the-file, not check-permissions), the pushable and poll-only backlogs are aged separately so an ancient `fyi` cannot hide behind a not-yet-due row, and a host answering `/health` with an HTTP error is `BROKER_HEALTH_ERROR` / `SIBLING_HEALTH_ERROR` (alive, broken), never `*_UNREACHABLE` — the remediations differ, and sending an operator to check a working network is the failure mode a diagnostic is supposed to prevent. It equally refuses to invent faults: backlog staleness is judged against each row's STORED `push_after` (the column `hasDuePush` reads), so a row enqueued under a longer delay is not called stale while the broker correctly declines to push it; sibling machine names compare case-insensitively like `resolveTargetSibling`; and the supported zero-config single-host default reports ok, so a healthy default install can exit 0. Malformed config `siblings` (non-array, or entries missing machine/url) partition out via `partitionSiblings` so the good ones are still probed and `--json` still emits a complete report. Broker-down still reports queue state straight from SQLite. `tests/privacy.test.ts` pins the no-leak half.
- `cli.ts` — CLI utility for inspecting broker state and sending messages. `send` registers an ephemeral queued-only peer (no tmux pane, so never a delivery target), authenticates the send with that peer's token, and unregisters in a `finally`. `doorbell <id>` is the #49 watcher: it blocks on the recipient's marker file and exits when mail arrives (see the doorbell note above). `check <id> --owner-pid <pid>` reads that peer's capability token from the broker's SQLite row (read-only, never printed) when the row's `pid` matches, then consumes through `/poll-messages` and prints `formatMessages` output (`shared/format-messages.ts`, shared with `check_messages`) or `--json`. `doctor [--json]` runs the read-only health checks in `shared/doctor.ts` and exits 0 clean / 1 warnings / 2 failures.

## Running

The broker and MCP server use the loopback-only `singleHostDefault()` when `~/.claude-peers.json` is absent and `CLAUDE_PEERS_CONFIG` is unset. A config file is needed only for custom or federated deployments. A file that exists must include `machine`, `tailscale_ip`, `port`, `id_prefix`, `siblings`, and `allowed_ips`; an explicitly selected path must exist. Optional fields are `db_path`, `floor_remote_forwards`, `push_delay_ms` (default 120000 — how long a `normal`-urgency message waits queued before the broker pushes it anyway), `coalesce_pushes` (default false — batch a bounded pushable prefix into one tmux paste), and `auto_summary` (default true — seed each session's summary from git state at registration; false keeps summaries empty until `set_summary`). Per-host samples live under `deploy/configs/`.

```bash
# Plain MCP. Delivery into a session works when Claude
# runs inside a tmux pane; otherwise messages queue for check_messages.
# Add to .mcp.json:
# { "mcpServers": { "claude-peers": { "command": "bun", "args": ["/absolute/path/to/server.ts"] } } }

# CLI:
bun cli.ts status
bun cli.ts peers
bun cli.ts send <peer-id> <message>
bun cli.ts check <peer-id> --owner-pid <pid> [--json]   # read and consume that session's mail (#143)
bun cli.ts doorbell <peer-id>   # block until <peer-id> has mail, then exit (non-tmux wake, #49)
bun cli.ts doctor [--json]      # read-only broker/backend/queue diagnostics (#73)
bun cli.ts kill-broker
```

## Commits and attribution

No AI attribution in commits, PR bodies, issues, docs, or code. `.claude/settings.json` sets `attribution.sessionUrl` to false and blanks `attribution.commit` and `attribution.pr`, which stops Claude Code from appending a `Claude-Session:` trailer to commits, adding the session link to PR bodies, and emitting the "Generated with Claude Code" strings. Web and Remote Control sessions both emit these by default. The setting lives in the repo rather than `~/.claude/settings.json` because cloud sessions clone the repo and never read user-level config. Don't reintroduce any of it by hand.

No `Co-authored-by` trailers of any kind, including Joe's own aliases.

Git identity — set before committing, in every worktree and every agent session:

```sh
git config user.name "Joe Amditis"
git config user.email "6799804+jamditis@users.noreply.github.com"
```

Any other author email either trips GitHub's email-privacy push block (GH007) or makes a squash merge inject a `Co-authored-by` line into the merge body.

## Bun

Default to using Bun instead of Node.js.

- Use `bun <file>` instead of `node <file>` or `ts-node <file>`
- Use `bun test` instead of `jest` or `vitest`
- Use `bun build <file.html|file.ts|file.css>` instead of `webpack` or `esbuild`
- Use `bun install` instead of `npm install` or `yarn install` or `pnpm install`
- Use `bun run <script>` instead of `npm run <script>` or `yarn run <script>` or `pnpm run <script>`
- Use `bunx <package> <command>` instead of `npx <package> <command>`
- Bun automatically loads .env, so don't use dotenv.

## APIs

- `Bun.serve()` supports WebSockets, HTTPS, and routes. Don't use `express`.
- `bun:sqlite` for SQLite. Don't use `better-sqlite3`.
- `Bun.redis` for Redis. Don't use `ioredis`.
- `Bun.sql` for Postgres. Don't use `pg` or `postgres.js`.
- `WebSocket` is built-in. Don't use `ws`.
- Prefer `Bun.file` over `node:fs`'s readFile/writeFile
- Bun.$`ls` instead of execa.

## Testing

Use `bun test` to run tests.

```ts#index.test.ts
import { test, expect } from "bun:test";

test("hello world", () => {
  expect(1).toBe(1);
});
```

## Frontend

Use HTML imports with `Bun.serve()`. Don't use `vite`. HTML imports fully support React, CSS, Tailwind.

Server:

```ts#index.ts
import index from "./index.html"

Bun.serve({
  routes: {
    "/": index,
    "/api/users/:id": {
      GET: (req) => {
        return new Response(JSON.stringify({ id: req.params.id }));
      },
    },
  },
  // optional websocket support
  websocket: {
    open: (ws) => {
      ws.send("Hello, world!");
    },
    message: (ws, message) => {
      ws.send(message);
    },
    close: (ws) => {
      // handle close
    }
  },
  development: {
    hmr: true,
    console: true,
  }
})
```

HTML files can import .tsx, .jsx or .js files directly and Bun's bundler will transpile & bundle automatically. `<link>` tags can point to stylesheets and Bun's CSS bundler will bundle.

```html#index.html
<html>
  <body>
    <h1>Hello, world!</h1>
    <script type="module" src="./frontend.tsx"></script>
  </body>
</html>
```

With the following `frontend.tsx`:

```tsx#frontend.tsx
import React from "react";
import { createRoot } from "react-dom/client";

// import .css files directly and it works
import './index.css';

const root = createRoot(document.body);

export default function Frontend() {
  return <h1>Hello, world!</h1>;
}

root.render(<Frontend />);
```

Then, run index.ts

```sh
bun --hot ./index.ts
```

For more information, read the Bun API docs in `node_modules/bun-types/docs/**.mdx`.
