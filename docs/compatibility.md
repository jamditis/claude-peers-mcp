# Compatibility and support contract

[Documentation index](README.md) · [Setup](getting-started.md) · [Operations](operations.md)

Work tracking: [claude-peers-mcp Project](https://github.com/users/jamditis/projects/27).

This document records the contract that the public beta must prove before
version 1.0 can freeze it. It is a beta baseline, not a claim that 1.0 is ready.
The remaining release gates are tracked in [roadmap #85](https://github.com/jamditis/claude-peers-mcp/issues/85)
and [the stable-contract epic](https://github.com/jamditis/claude-peers-mcp/issues/83).

## Contract status

The 0.x package manifest still has `private: true`. During 0.x:

- patch releases do not intentionally break a working tool or wire contract;
- minor releases can make breaking changes when the changelog gives the
  migration path;
- only upgrade paths with a mixed-version test are supported;
- downgrades after a broker protocol or database migration are unsupported.

Version 1.0 must replace this beta baseline with the tested release matrix from
the install study. Open [federation-authentication #80](https://github.com/jamditis/claude-peers-mcp/issues/80),
[durable-identity #81](https://github.com/jamditis/claude-peers-mcp/issues/81),
[public-beta #82](https://github.com/jamditis/claude-peers-mcp/issues/82), and
[release-blocker #83](https://github.com/jamditis/claude-peers-mcp/issues/83)
issues remain release gates. They cannot be converted into support claims by
documentation.

## MCP tool contract

The executable tool manifest is in
[`shared/mcp-contract.ts`](../shared/mcp-contract.ts). The compatibility test
pins tool names, required inputs, property types, enums, and the server version.
Descriptions and exact result prose can improve without a version bump.

Every tool returns an MCP `CallToolResult` with one text content block. An error
sets `isError: true`; callers must not parse the human-readable error sentence
as a machine code.

| Tool | Input | Success meaning |
| --- | --- | --- |
| `list_peers` | Required `scope`: `machine`, `directory`, or `repo` | A formatted peer list, or a no-peers sentence. It is a liveness-filtered view, not a durable directory. |
| `send_message` | Required `to_id` and `message`; optional `urgency`: `interrupt`, `normal`, or `fyi` | The broker accepted the message and reports pushed or queued transport state. It does not prove that the recipient model processed it. |
| `set_summary` | Required `summary` string | The current registration now advertises that summary. |
| `check_messages` | No input | Pending readable messages were returned and transport-settled, or no mail was pending. This call consumes the returned rows. |
| `peek_messages` | No input | The caller's peer ID and pending count were read without consuming mail. |

Adding an optional input is backward compatible. Renaming a tool, removing an
input, changing an enum, adding a required input, changing success versus error
classification, or changing the result from one text block is breaking after
1.0.

## Executable result and broker envelopes

[`tests/tool-results.test.ts`](../tests/tool-results.test.ts) exercises the live
handler in `shared/tool-results.ts` through an injected broker fetch, without
starting a server. All five tools return exactly one text block. Success omits
`isError`; failure sets it to `true`. Transport exceptions preserve actionable
broker guidance. Invalid scope or target fails before dispatch; send, summary,
poll, and peek also reject an unregistered caller. A send response with `ok:
false` is a tool error. Other successful HTTP responses use these envelopes:

| Tool | Broker response fields used by the public result |
| --- | --- |
| `list_peers` | Array of peers: `id`, `machine`, `cwd`, `git_root`, `last_seen`, `summary`, optional `name` and `is_remote`. Absent/false `is_remote` means no remote marker; absent/null name means unnamed. |
| `send_message` | `ok`, failure `error`, optional `delivery`, `routed`, `poll_only`. Accepted delivery means pushed transport only. Remote queued `poll_only: true` means poll-only; false means push-eligible; absent means unknown, never false. Missing delivery keeps the legacy queued description. |
| `set_summary` | No response-body fields are consumed; successful HTTP completion updates the cached registration summary. |
| `check_messages` | `messages` array, each with `from_id`, `sent_at`, `text`, optional `urgency`. Only `fyi` adds the no-reply hint; absent urgency does not. |
| `peek_messages` | `id`, `count`, `max_id`; zero count has null max ID; positive count reports the highest pending ID without consuming. MCP results also expose these fields in `structuredContent` with `doorbell: {peer_id, state: "requires_host_launch", argv}`. The recipe is a startup handoff, not proof of arming or delivery; see [host integration](delivery.md#session-startup-handoff). |

Exact prose is not a wire format. Adding ignored broker fields is compatible.
Removing a consumed field, changing its type or optional-field meaning, or
changing transport classification requires a broker protocol transition with a
mixed-version test. A public result-shape or success/error classification break
requires a package major release after 1.0 (during 0.x, a documented minor
migration), even if the broker protocol also changes.

## Delivery terms

The transport uses these terms:

1. **Send:** the sending server asks its broker to route a message.
2. **Receive:** the destination broker stores the row for a live peer.
3. **Process:** the recipient client or model acts on the message. The broker
   cannot observe this state.
4. **Settle:** the broker hands the row to a client path and removes it from the
   pending queue. A tmux push settles after the guarded write and liveness
   confirmation. A poll settles when `check_messages` returns the row.

The SQLite `delivered` state means transport-settled. It does not mean read,
understood, answered, or completed. The product does not promise exactly-once
model processing.

Urgency changes the transport path:

| Urgency and target | Current behavior |
| --- | --- |
| Local `interrupt` with a ready tmux pane | Push now. |
| Local `normal` with a ready tmux pane | Queue until a poll or the configured push deadline. |
| `fyi` | Poll-only. |
| Local peer without tmux | Queue for `check_messages`; the doorbell can wake an attached harness. |
| Remote peer with the default floor | Queue on the remote broker as poll-only. |
| Remote peer with remote push enabled | The remote broker can push when due; the sending broker never types into a pane on another host. |
| Channel or other transport | Unsupported/planned. This package has no channel adapter, so there is no channel delivery path to test. |

### Remote urgency during old-broker upgrades

The CLI warning probes only the local broker. A current local broker cannot
confirm that a remote sibling predating protocol 4 honors `normal` or `fyi`:
gossip does not retain each sibling's protocol version. Such a sibling can ignore
the forwarded urgency and push immediately, without a CLI warning. This is an
accepted legacy federation degradation ([#60](https://github.com/jamditis/claude-peers-mcp/issues/60)),
not a promise of quiet delivery. Message acceptance is unaffected by ignoring
urgency, but recipient interruption timing changes. Upgrade the receiving broker
before relying on delayed or poll-only remote delivery. The default remote floor
on current brokers does not establish what an older sibling supports. The client
does not add a racy per-send health probe or claim remote protocol knowledge.

## Identity, resume, and retention

- A peer ID and its capability token identify one live MCP server
  registration. A friendly session name is an addressable label, not a durable
  identity. Duplicate names are rejected as ambiguous.
- A live server that restarts its broker can prove its stored registration and
  keep the same ID and queued mail. A new MCP server registration gets a new ID.
- Local peers become stale after 45 seconds without a heartbeat and receive one
  further 45-second prune grace. A dead process can be removed immediately.
  Remote peer advertisements expire after 30 seconds.
- A delivery lease lasts 5 seconds. An expired or holderless lease returns to
  the queue.
- Transport-settled rows are pruned after 60 seconds. Queued rows have a
  24-hour lossy backstop. Removing a peer removes its mail.
- The queue is coordination mail, not archival storage. There is no supported
  live-backup or cross-version restore path in the beta.

## Protocol and upgrade rules

The current broker protocol is 11. A current server retires a local broker below
the required protocol. Protocol 9 to 10 has tests for legacy registrations and
stored rows without `repo_key`.

Protocol 11 adds the cross-machine outbox. Each mix of sibling brokers works:

| Sender | Receiver | Result when the receiver does not answer |
| --- | --- | --- |
| 11 | 11 | The sender keeps the message and sends it after the next successful gossip. The receiver inserts it once. |
| 11 | 10 or older | The sender reports "Remote broker unreachable" and keeps nothing, as before. The old receiver has no `protocol_version` in its gossip reply, so it cannot deduplicate a retry. |
| 10 or older | 11 | The forward has no `forward_id`. The receiver inserts it as before. |
| 10 or older | 10 or older | No change. |

A protocol-11 sender also keeps nothing for a sibling that has not answered a
gossip since the sender started. `tests/outbox.test.ts` covers a lost reply, a
link that goes down and returns, an ended recipient, an old receiver, and a peer
that is no longer listed.

The drained-counter improvement keeps protocol 10 and adds
`capabilities: { drainedCounter: true }` to `/health`. A default manual watcher
uses the drained baseline only when this capability is advertised. An absent,
false or unavailable capability keeps the queue-head baseline and emits one
stderr note per launch. An old client ignores the additional health field and
keeps its existing behavior. Explicit `--since` watchers and managed recipes
use their supplied baseline without capability negotiation.

`tests/doorbell-startup.test.ts` covers all four pairs of old/new watcher and
old/new broker. The old broker is faked at the health/marker boundary; the old
client is faked with its queue-head startup baseline. New brokers run as isolated
processes, including authenticated polling and remote forwards. These pairs
support [one-node-at-a-time updates](operations.md#upgrading) without a fleet stop.

The supported rolling-upgrade rule is:

- upgrade the broker before relying on a new protocol feature;
- keep old and new binaries mixed only when that transition has a named
  compatibility test;
- migrate the SQLite schema forward automatically and additively;
- back up the stopped database before starting an upgraded broker;
- roll back with the old binary and its pre-upgrade database copy. Running an
  old binary against a migrated database is not supported.

The protocol number is an internal broker-server negotiation value. It does not
match the package major version. A protocol bump can ship in a compatible
package release when the tested rolling path preserves existing behavior.

## Current support evidence

| Surface | Beta status | Evidence and limit |
| --- | --- | --- |
| Bun | Supported on the current stable release used by CI | CI follows `latest`; a minimum version is not yet pinned. |
| Single-host setup | Supported without a config file | With no default file and no `CLAUDE_PEERS_CONFIG`, startup uses a loopback-only default on port `7899`. A present or explicitly selected config must be valid. |
| Ubuntu | Supported | Full typecheck, lint, unit, integration, and broker tests run on `ubuntu-latest`. |
| Windows | Partial | Typecheck, lint, and platform-independent tests run on `windows-latest`. POSIX tmux and shell-stub integration tests skip. |
| macOS | Best effort | The code uses POSIX paths for tmux delivery, but no macOS CI or release test exists. |
| tmux | Supported push transport on POSIX systems | Exact minimum and maximum tmux versions are not yet release-pinned. |
| Headless or non-tmux client | Supported polling transport | Uses `check_messages`; the doorbell is an optional wake signal. |
| Claude Code over stdio MCP | Supported beta client | This is the client exercised by the repository and deployment. |
| Codex CLI over stdio MCP | Peer discovery exercised on Linux | A live Codex CLI session exercised peer discovery on 2026-09-25; send and poll were not exercised in that harness. |
| Claude Code channels | Unsupported/planned | This package has no channel adapter. Channels remain a research-preview Claude Code feature with organization-level availability controls and are not a portable delivery guarantee. |
| Other MCP clients | Generic stdio client tested on Ubuntu | The round trip in `tests/stdio-client.test.ts` covers two SDK clients; named non-Claude harnesses still need their own tests. |
| Federation | Experimental security boundary | Source-IP allowlists protect broker routes, but broker-to-broker authentication remains a release gate in issue #80. |

The 1.0 release notes must replace every partial, best-effort, or experimental
row with a supported tier or an explicit out-of-scope statement.

## Client and delivery matrix

**Supported** means the named path was exercised on that client and platform, either in CI or in a live session as stated in the row. **Expected to work** means the protocol path exists but that client and delivery path have not been exercised together. **Unsupported** names a known missing path. The platform rows above summarize beta evidence; this matrix separates client and delivery paths. Federation has the separate limits above.

| Client | Platform | Status | Tmux push | Doorbell watcher | `check_messages` | Limit |
| --- | --- | --- | --- | --- | --- | --- |
| Claude Code | Linux | Supported | Supported with the standard framed input box | Manual watcher supported | Supported | Screen-reader mode, `fyi` and default-floored remote mail require polling. |
| Codex CLI | Linux | Expected to work for messaging | Input layout unverified | Manual watcher expected to work | Expected to work | Peer discovery was exercised in a live Linux session on 2026-09-25; Codex send, poll, and tmux delivery were not tested. |
| Generic MCP stdio client | Ubuntu CI | Supported | Input layout unverified | Manual watcher expected to work | Supported | CI exercises two SDK clients without tmux. |
| Gemini CLI | Linux | Expected to work | Input layout unverified | Manual watcher expected to work | Expected to work | No Gemini session has been exercised. |
| Any client above | macOS | Expected to work | Input layout unverified | Manual watcher expected to work | Expected to work | No macOS CI run. |
| Any client above | Native Windows | Expected to work for polling | Unsupported without tmux | Not exercised | Expected to work | Native broker tests run in CI, but [#57](https://github.com/jamditis/claude-peers-mcp/issues/57) records an unresolved Bun SQLite prune fault. The stdio smoke test does not run there. |

The Ubuntu smoke test starts an isolated broker and two minimal MCP SDK clients. It verifies tool and peer discovery, a queued `fyi` send, one read by `check_messages`, and an empty second read. It does not start Claude Code, Codex CLI, or Gemini CLI. Other spec-conforming stdio clients are expected to use the same tools; their lifecycle behavior is unverified.

For a flat or unverified layout, [register for polling and the doorbell](delivery.md#tmux-push) by launching with `TMUX_PANE=`.

### Delivery and fallback

- **Tmux push.** A valid `TMUX_PANE` selects the pane. `TMUX` supplies an optional socket path. Without a valid pane ID, the server registers for polling. Push requires the framed Claude Code input box and checks the foreground for a shell. After five consecutive unverified-layout deferrals of the same queue head, the backlog moves to polling and the doorbell rings. `interrupt` is due immediately, `normal` waits for its configured deadline, and `fyi` never pushes.
- **Doorbell watcher:** `bun cli.ts doorbell <peer-id>` signals pending mail that will not push. Learn the ID with `peek_messages`. With `drainedCounter`, call `check_messages`, then start or re-arm the default watcher; its drained baseline catches mail arriving before launch. Without the capability, the watcher prints a stderr note and keeps the queue-head baseline: arm before checking, or pass the last watcher mark with `--since` to cover the launch gap. Explicit `--since` watchers and managed recipes re-arm before checking. The watcher does not read or clear mail; the client must run it or poll at task boundaries.
- **No tmux or watcher:** Messages stay queued. `check_messages` reads and clears them; `peek_messages` reports a count without clearing it. There is no automatic wake for a client with neither a pushable pane nor a watcher.
- **No config file:** With no `CLAUDE_PEERS_CONFIG` and no `~/.claude-peers.json`, the server uses a loopback-only single-host default. An explicitly named missing config file fails at startup. A config file is needed for a different port, identity, or federation setup.

### Client assumptions

The MCP handshake, tools, broker registration, urgency, and polling are client-neutral. Pane discovery and injected text depend on the host terminal and a prompt that accepts pasted text. A friendly session name comes from `CLAUDE_PEERS_SESSION_NAME` or tmux; a client outside tmux can remain unnamed. The server instructions describe peer etiquette, but each client decides whether to follow them, arm a watcher, and poll. There is no MCP notification path that forces an idle client to wake.

## Security, data, and incidents

- The listener binds to all interfaces and filters requests by source IP.
  Control-plane POST routes are loopback-only; allowlisted siblings can read
  health and use federation routes. Each session gets a 256-bit capability
  token for principal-bound local mutations.
- Peer tokens and message bodies live in the SQLite database. The file must be
  readable only by the service account and must not be committed or copied into
  diagnostics.
- Federation routes do not accept session capability tokens. Their current
  source-IP allowlist is not the final 1.0 authentication boundary.
- To revoke one local capability, stop that MCP server and remove its
  registration. To revoke all local capabilities, stop the clients and broker,
  preserve evidence if needed, replace the database, and restart the clients.
  Replacing the database discards queued mail.
- For a suspected broker compromise, isolate the federation port, stop routing,
  preserve the database and logs as sensitive evidence, rotate affected
  credentials, upgrade or repair the broker, and verify with `doctor` before
  reconnecting peers.

Security reports now follow the [private reporting policy](../SECURITY.md).
The 1.0 contract must still define a supported-version window, signed
federation-key rotation, and a tested recovery procedure.

## Deprecation policy for 1.0

After 1.0, a public tool, input, result shape, config field, or supported wire
behavior gets:

1. an operator-visible warning in the affected tool, broker, CLI, or `doctor`
   path;
2. a changelog entry and a migration path;
3. at least one minor release and 90 days of notice, whichever is longer;
4. removal only in the next major release.

An actively unsafe behavior can be disabled sooner. That exception requires a
security notice, a safe replacement or shutdown path, and a clear statement of
which versions are affected.

## Out of scope for the stable core

The stable contract does not imply model-processing acknowledgments, exactly-once
processing, a task board, terminal management, durable channels, or permanent
message history. Optional coordination features stay outside the 1.0 core until
they have separate research and compatibility evidence.
