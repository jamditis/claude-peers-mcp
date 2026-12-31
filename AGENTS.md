# claude-peers

Peer discovery and messaging over stdio MCP for client sessions. There is no channel adapter. `broker.ts` is the local HTTP and SQLite daemon that owns delivery, `server.ts` is the MCP server of one session, `cli.ts` is the operator tool.

## Product and deployment boundary

This repository is the canonical source for the reusable product and the planned `claude-peers-mcp` npm package. A maintainer's personal deployment will consume the released package; machine-specific configuration, service overrides, local policy, version pins, and private automation stay outside this repository, and secret values stay in a credential vault. Do not create a second core repository or long-lived private fork for personal use.

Before package or deployment work, read [Decision 0001](docs/decisions/0001-package-and-personal-deployment-boundary.md) and [roadmap #85](https://github.com/jamditis/claude-peers-mcp/issues/85). A private deployment repository is warranted only after executable deployment artifacts need their own version history, and it must consume the npm package rather than copy the broker.

Public beta install, delivery, and federation reports use the GitHub issue forms. Security reports use the private route in `SECURITY.md`.

## Read before you change

| Area | Read |
| --- | --- |
| Broker, server, doorbell, delivery, doctor, CLI | [docs/architecture.md](docs/architecture.md), the section for that file |
| Message delivery and urgency | [docs/delivery.md](docs/delivery.md) |
| Cross-machine messages | [docs/federation.md](docs/federation.md) |
| Config fields | [docs/configuration.md](docs/configuration.md) |
| Client and platform support | [docs/compatibility.md](docs/compatibility.md) |
| Running and contributing | [CONTRIBUTING.md](CONTRIBUTING.md) |

## Design rules

- Mail is consumed only by `check_messages` and `cli.ts check`. The doorbell only notifies; its marker files hold counters and classification, never message bodies.
- Every mutating control-plane call needs the peer's capability token. The exceptions are `/register`, `/retire`, `/gossip`, `/forward-message` and the `CLAUDE_PEERS_ALLOW_UNSIGNED=1` upgrade grace for a pre-v3 row. No read route returns a token.
- `doctor` is read-only and never prints a token, message text, lease token or environment value.
- The five MCP tools and their schemas are a public contract that `tests/compatibility.test.ts` pins.

## Code and tests

- Use Bun, not Node.js: `bun <file>`, `bun test`, `bun build`, `bun install`, `bun run <script>`, `bunx <package>`. Bun loads `.env`, so do not use dotenv.
- Use `Bun.serve()`, not express; `bun:sqlite`, not better-sqlite3; the built-in `WebSocket`, not ws; `Bun.$`, not execa.
- Prefer `Bun.file` over `node:fs` `readFile` and `writeFile`.
- Bun API docs are in `node_modules/bun-types/docs/**.mdx`.
- CI runs `bunx tsc --noEmit`, `bunx @biomejs/biome lint --error-on-warnings .`, `bun run check:docs:privacy` and `bun test`.

## Commits and attribution

No AI attribution in commits, PR bodies, issues, docs, or code. `.claude/settings.json` sets `attribution.sessionUrl` to false and blanks `attribution.commit` and `attribution.pr`, which stops Claude Code from appending a `Claude-Session:` trailer to commits, adding the session link to PR bodies, and emitting the "Generated with Claude Code" strings. Web and Remote Control sessions both emit these by default. The setting lives in the repo rather than `~/.claude/settings.json` because cloud sessions clone the repo and never read user-level config. Don't reintroduce any of it by hand.

No `Co-authored-by` trailers of any kind, including Joe's own aliases.

Git identity — set before committing, in every worktree and every agent session:

```sh
git config user.name "Joe Amditis"
git config user.email "6799804+jamditis@users.noreply.github.com"
```

Any other author email either trips GitHub's email-privacy push block (GH007) or makes a squash merge inject a `Co-authored-by` line into the merge body.
