// tests/outbox.test.ts: the cross-machine outbox (#147) at the broker boundary.
//
// Broker A forwards to sibling "out-b" through a proxy P that it treats as broker B. P passes
// every request through to the real broker B, and a test can stop P (the link is down) or make
// it drop the reply after B stored the forward. A second sibling, "old-m", is a stub that
// answers gossip the way a pre-11 broker does.

import { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe as bunDescribe, expect, it } from "bun:test";
import { chmodSync, closeSync, constants, existsSync, mkdtempSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const describe = bunDescribe.skipIf(process.platform === "win32");

const A_PORT = 17970;
const B_PORT = 17971;
const P_PORT = 17972;
const OLD_PORT = 17973;
const A_DB = "/tmp/broker-outbox-a.db";
const B_DB = "/tmp/broker-outbox-b.db";
// Gossip runs every 5 s, so a flush can wait up to one interval after the link returns.
const WAIT_MS = 8_000;
const TEST_TIMEOUT_MS = 20_000;

// B runs a tmux stub whose send-keys parks on a fifo, so a test can hold a push in flight.
const stubDir = mkdtempSync(join(tmpdir(), "outbox-tmux-"));
const fifo = join(stubDir, "gate.fifo");
const pushStarted = join(stubDir, "started");

function writeTmuxStub(): void {
  Bun.spawnSync(["mkfifo", fifo]);
  const readyPane = readFileSync(new URL("./fixtures/claude-dialogs/question-closed.txt", import.meta.url), "utf8");
  writeFileSync(join(stubDir, "tmux"),
    `#!/usr/bin/env bash\n` +
    `if [ "$1" = "-V" ]; then echo "tmux 3.4"; exit 0; fi\n` +
    `if [ "$1" = "display-message" ]; then echo node; exit 0; fi\n` +
    `if [ "$1" = "capture-pane" ]; then printf '%s\\n' '${readyPane}'; exit 0; fi\n` +
    `echo started > "${pushStarted}"\n` +
    `cat "${fifo}" > /dev/null\n` +
    `exit 0\n`);
  chmodSync(join(stubDir, "tmux"), 0o755);
}

async function post(port: number, path: string, body: unknown, token?: string): Promise<any> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${path} failed: ${res.status} ${text}`);
  return JSON.parse(text);
}

async function until<T>(read: () => Promise<T> | T, done: (v: T) => boolean, what: string): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await read();
    if (done(v)) return v;
    if (Date.now() - start > WAIT_MS) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

function outboxRows(): number {
  const db = new Database(A_DB, { readonly: true });
  try {
    return (db.query("SELECT COUNT(*) AS n FROM outbox").get() as { n: number }).n;
  } finally {
    db.close();
  }
}

let proxy: ReturnType<typeof Bun.serve> | null = null;
let dropNextForwardReply = false;
// While set, every forward gets a 503 without reaching B, so a kept row stays kept.
let holdForwards = false;
// Set holdForwards when the next reply is dropped, so the retry waits for the test.
let holdAfterDrop = false;
let gossipThroughProxy = 0;
let forwardIds: string[] = [];

function startProxy(): void {
  proxy = Bun.serve({
    port: P_PORT,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const body = await req.text();
      if (holdForwards && path === "/forward-message") return new Response("held", { status: 503 });
      const res = await fetch(`http://127.0.0.1:${B_PORT}${path}`, {
        method: req.method, headers: { "Content-Type": "application/json" },
        body: req.method === "POST" ? body : undefined,
      });
      const text = await res.text();
      if (path === "/gossip") gossipThroughProxy++;
      if (path === "/forward-message") {
        forwardIds.push(JSON.parse(body).forward_id);
        if (dropNextForwardReply) {
          // B stored the forward; the reply is lost on the way back to A.
          dropNextForwardReply = false;
          holdForwards = holdAfterDrop;
          return new Response("bad gateway", { status: 502 });
        }
      }
      return new Response(text, { status: res.status, headers: { "Content-Type": "application/json" } });
    },
  });
}

function stopProxy(): void {
  proxy?.stop(true);
  proxy = null;
}

// Wait until A has had a gossip reply from B through the proxy, so A knows B's protocol.
async function linkUp(): Promise<void> {
  const seen = gossipThroughProxy;
  await until(() => gossipThroughProxy, (n) => n > seen, "a gossip through the proxy");
  await new Promise((r) => setTimeout(r, 100));
}

const procs: any[] = [];

function spawnBroker(cfg: string, db: string, path: string | undefined): any {
  return Bun.spawn(["bun", "broker.ts"], {
    env: { ...process.env, CLAUDE_PEERS_CONFIG: cfg, CLAUDE_PEERS_DB: db, PATH: path },
    stdout: "ignore", stderr: "ignore",
  });
}

async function healthy(port: number): Promise<void> {
  await until(async () => {
    try { return (await fetch(`http://127.0.0.1:${port}/health`)).ok; } catch { return false; }
  }, Boolean, `broker on ${port}`);
}
let oldStub: ReturnType<typeof Bun.serve> | null = null;
let oldGossip = 0;
let sender = { id: "", token: "" };
let recipient = { id: "", token: "" };
let quitter = { id: "", token: "" };
let quitterProc: any = null;

async function register(port: number, overrides: Record<string, unknown>): Promise<{ id: string; token: string }> {
  return post(port, "/register", {
    pid: process.pid, cwd: "/tmp/outbox", git_root: null, tty: null, summary: "",
    machine: "x", tailscale_ip: "127.0.0.1", tmux_pane: null, tmux_socket: null, ...overrides,
  });
}

async function poll(port: number, peer: { id: string; token: string }): Promise<any[]> {
  return (await post(port, "/poll-messages", { id: peer.id }, peer.token)).messages;
}

async function send(text: string, to = recipient.id): Promise<any> {
  return post(A_PORT, "/send-message", { from_id: sender.id, to_id: to, text, urgency: "normal" }, sender.token);
}

describe("cross-machine outbox", () => {
  beforeAll(async () => {
    for (const f of [A_DB, B_DB]) { try { unlinkSync(f); } catch {} }
    await Bun.write("/tmp/config-outbox-a.json", JSON.stringify({
      machine: "out-a", tailscale_ip: "127.0.0.1", port: A_PORT, id_prefix: "oua", allowed_ips: ["127.0.0.1"],
      siblings: [
        { machine: "out-b", url: `http://127.0.0.1:${P_PORT}` },
        { machine: "old-m", url: `http://127.0.0.1:${OLD_PORT}` },
      ],
    }));
    await Bun.write("/tmp/config-outbox-b.json", JSON.stringify({
      machine: "out-b", tailscale_ip: "127.0.0.1", port: B_PORT, id_prefix: "oub", allowed_ips: ["127.0.0.1"],
      siblings: [{ machine: "out-a", url: `http://127.0.0.1:${A_PORT}` }],
    }));
    // A pre-11 sibling: gossip gets { ok } with no protocol_version, and no forward is answered.
    oldStub = Bun.serve({
      port: OLD_PORT,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/forward-message") return new Response("down", { status: 503 });
        if (path === "/gossip") oldGossip++;
        return Response.json({ ok: true });
      },
    });
    startProxy();
    writeTmuxStub();
    for (const [cfg, db, path] of [
      ["/tmp/config-outbox-a.json", A_DB, process.env.PATH],
      ["/tmp/config-outbox-b.json", B_DB, `${stubDir}:${process.env.PATH}`],
    ] as const) {
      procs.push(spawnBroker(cfg, db, path));
    }
    for (const port of [A_PORT, B_PORT]) await healthy(port);
    sender = await register(A_PORT, { cwd: "/tmp/outbox-a" });
    recipient = await register(B_PORT, { cwd: "/tmp/outbox-b" });
    // A second live pid: a register with the recipient's pid would replace the recipient.
    quitterProc = Bun.spawn(["sleep", "60"]);
    quitter = await register(B_PORT, { cwd: "/tmp/outbox-q", pid: quitterProc.pid, tmux_pane: "%7" });
    // A lists the recipient once B gossips to it, and knows B's protocol once A gossips to B.
    await until(
      () => post(A_PORT, "/list-peers", { scope: "machine", cwd: "/", git_root: null }),
      (peers: any[]) => peers.some((p) => p.id === recipient.id) && peers.some((p) => p.id === quitter.id),
      "the recipients on A",
    );
    await linkUp();
  }, TEST_TIMEOUT_MS);

  // The suite outlives the 45 s local-peer TTL, and a stale peer is not live: refresh each one.
  beforeEach(async () => {
    for (const [port, peer] of [[A_PORT, sender], [B_PORT, recipient], [B_PORT, quitter]] as const) {
      await fetch(`http://127.0.0.1:${port}/heartbeat-probe`, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${peer.token}` },
        body: JSON.stringify({ id: peer.id }),
      }).catch(() => {});
    }
  });

  afterAll(() => {
    for (const p of procs) p.kill();
    quitterProc?.kill();
    stopProxy();
    oldStub?.stop(true);
    // Free a push a failed test left parked; with no reader, the nonblocking open throws.
    try { closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK)); } catch {}
    for (const f of [A_DB, B_DB, "/tmp/config-outbox-a.json", "/tmp/config-outbox-b.json"]) { try { unlinkSync(f); } catch {} }
  });

  it("delivers once when the reply is lost after the remote stored the forward", async () => {
    forwardIds = [];
    dropNextForwardReply = true;
    const result = await send("reply lost");
    expect(result).toMatchObject({ ok: true, routed: "remote", delivery: "kept" });
    await until(() => outboxRows(), (n) => n === 0, "the outbox to empty");
    // The retry carried the first attempt's id, and B inserted the message once.
    expect(forwardIds).toHaveLength(2);
    expect(forwardIds[1]).toBe(forwardIds[0]);
    const messages = await poll(B_PORT, recipient);
    expect(messages.map((m) => m.text)).toEqual(["reply lost"]);
  }, TEST_TIMEOUT_MS);

  it("keeps sends while the link is down and delivers them in order when it returns", async () => {
    stopProxy();
    expect(await send("first")).toMatchObject({ ok: true, delivery: "kept" });
    expect(await send("second")).toMatchObject({ ok: true, delivery: "kept" });
    expect(outboxRows()).toBe(2);
    startProxy();
    await until(() => outboxRows(), (n) => n === 0, "the outbox to empty");
    const messages = await poll(B_PORT, recipient);
    expect(messages.map((m) => m.text)).toEqual(["first", "second"]);
  }, TEST_TIMEOUT_MS);

  it("keeps kept rows ahead of a new send after the sender's broker restarts", async () => {
    await linkUp();
    stopProxy();
    expect(await send("before restart")).toMatchObject({ ok: true, delivery: "kept" });
    procs[0].kill();
    await procs[0].exited;
    startProxy();
    procs[0] = spawnBroker("/tmp/config-outbox-a.json", A_DB, process.env.PATH);
    await healthy(A_PORT);
    // The new broker has not had a gossip reply yet, so it does not know B's protocol. The new
    // send still waits behind the kept row.
    expect(await send("after restart")).toMatchObject({ ok: true, delivery: "kept" });
    await until(() => outboxRows(), (n) => n === 0, "the outbox to empty");
    const messages = await poll(B_PORT, recipient);
    expect(messages.map((m) => m.text)).toEqual(["before restart", "after restart"]);
  }, TEST_TIMEOUT_MS);

  it("tells the sender when the reply was lost and the recipient ended unread", async () => {
    await linkUp();
    // B stores the forward; the 502 keeps it on A. The retry waits until the recipient ends.
    dropNextForwardReply = true;
    holdAfterDrop = true;
    expect(await send("stored, reply lost", quitter.id)).toMatchObject({ ok: true, delivery: "kept" });
    holdAfterDrop = false;
    // A local push to the recipient parks in tmux, so its unregister is a deferred delete: the
    // stored forward row still exists, unread, while the peer is gone.
    const local = await register(B_PORT, { cwd: "/tmp/outbox-bs", pid: 7_300_001 });
    const parked = post(B_PORT, "/send-message", { from_id: local.id, to_id: quitter.id, text: "parked", urgency: "interrupt" }, local.token);
    await until(() => existsSync(pushStarted), Boolean, "the parked push");
    await post(B_PORT, "/unregister", { id: quitter.id }, quitter.token);
    holdForwards = false;
    await until(() => outboxRows(), (n) => n === 0, "the outbox to empty");
    writeFileSync(fifo, "go");
    await parked;
    const notices = await until(() => poll(A_PORT, sender), (m: any[]) => m.length > 0, "a notice to the sender");
    expect(notices).toHaveLength(1);
    expect(notices[0].text).toContain(`Your message to ${quitter.id}`);
    expect(notices[0].text).toContain("may not have been delivered: that peer has ended");
  }, TEST_TIMEOUT_MS);

  it("removes a kept message whose recipient ended and tells the sender", async () => {
    await linkUp();
    stopProxy();
    expect(await send("too late")).toMatchObject({ ok: true, delivery: "kept" });
    await post(B_PORT, "/unregister", { id: recipient.id }, recipient.token);
    startProxy();
    await until(() => outboxRows(), (n) => n === 0, "the outbox to empty");
    const notices = await until(() => poll(A_PORT, sender), (m: any[]) => m.length > 0, "a notice to the sender");
    expect(notices).toHaveLength(1);
    expect(notices[0].from_id).toBe("broker@out-a");
    expect(notices[0].text).toContain(`Your message to ${recipient.id}`);
    expect(notices[0].text).toContain("may not have been delivered: that peer has ended");
  }, TEST_TIMEOUT_MS);

  it("does not keep a send to a sibling on the previous protocol", async () => {
    await post(A_PORT, "/gossip", {
      protocol_version: 10, machine: "old-m", tailscale_ip: "127.0.0.1",
      peers: [{ id: "old-peer01", pid: 1, cwd: "/tmp/old", git_root: null, tty: null, summary: "", registered_at: new Date().toISOString() }],
    });
    // A has read the old stub's version-less gossip reply.
    await until(() => oldGossip, (n) => n > 0, "a gossip to the old stub");
    await new Promise((r) => setTimeout(r, 100));
    const result = await send("to an old broker", "old-peer01");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("not kept");
    expect(outboxRows()).toBe(0);
  }, TEST_TIMEOUT_MS);

  it("does not keep a send to a peer this broker no longer lists", async () => {
    const result = await send("nobody", "oub-gone0000");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("not listed on this broker; the message was not kept");
    expect(outboxRows()).toBe(0);
  }, TEST_TIMEOUT_MS);
});
