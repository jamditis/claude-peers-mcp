// `cli.ts check <id>` consumes a session's mail the way check_messages does (#143).
import { afterAll, beforeAll, describe as bunDescribe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { formatMessages, messagesJson } from "../shared/format-messages.ts";

const describe = bunDescribe.skipIf(process.platform === "win32");
const PORT = 17931;
const root = resolve(import.meta.dir, "..");

describe("cli check", () => {
  let work = "";
  let configPath = "";
  let dbPath = "";
  let broker: ReturnType<typeof Bun.spawn> | null = null;
  let recipient: { id: string; token: string };

  async function post(path: string, body: unknown, token?: string) {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`http://127.0.0.1:${PORT}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
    expect(res.ok).toBe(true);
    return res.json() as Promise<any>;
  }

  async function cli(args: string[], config = configPath) {
    const child = Bun.spawn([process.execPath, "cli.ts", ...args], {
      cwd: root, env: { ...process.env, CLAUDE_PEERS_CONFIG: config, CLAUDE_PEERS_DB: dbPath },
      stdout: "pipe", stderr: "pipe", timeout: 5000,
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    return { code, stdout, stderr };
  }

  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), "cli-check-"));
    configPath = join(work, "config.json");
    dbPath = join(work, "broker.db");
    writeFileSync(configPath, JSON.stringify({
      machine: "check-a", tailscale_ip: "127.0.0.1", port: PORT, id_prefix: "chk",
      siblings: [], allowed_ips: ["127.0.0.1"], db_path: dbPath,
    }));
    broker = Bun.spawn([process.execPath, "broker.ts"], {
      cwd: root, env: { ...process.env, CLAUDE_PEERS_CONFIG: configPath, CLAUDE_PEERS_DB: dbPath },
      stdout: "ignore", stderr: "ignore",
    });
    for (let i = 0; i < 30; i++) {
      try { if ((await fetch(`http://127.0.0.1:${PORT}/health`)).ok) break; } catch {}
      await Bun.sleep(200);
    }
    // This test process stands in for the session's MCP server: its PID is the owner PID.
    recipient = await post("/register", {
      pid: process.pid, cwd: work, git_root: null, tty: null, summary: "",
      machine: "check-a", tailscale_ip: "127.0.0.1", tmux_pane: null, tmux_socket: null,
    });
  });

  afterAll(() => {
    broker?.kill();
    rmSync(work, { recursive: true, force: true });
  });

  it("returns a message sent by send once, and check_messages then finds nothing", async () => {
    const sent = await cli(["send", recipient.id, "--urgency", "fyi", "status", "ready"]);
    expect(sent.code).toBe(0);
    const first = await cli(["check", recipient.id, "--owner-pid", String(process.pid), "--db-path", dbPath]);
    expect(first.code).toBe(0);
    expect(first.stdout).toContain("1 new message(s):");
    expect(first.stdout).toContain("[fyi - no reply expected]:\nstatus ready");
    expect(first.stdout).not.toContain(recipient.token);
    const again = await cli(["check", recipient.id, "--owner-pid", String(process.pid), "--json"]);
    expect(again.code).toBe(0);
    expect(JSON.parse(again.stdout)).toEqual({ messages: [] });
    // check_messages reads through the same route with the session's token.
    expect((await post("/poll-messages", { id: recipient.id }, recipient.token)).messages).toEqual([]);
  });

  it("prints the check_messages fields as JSON", async () => {
    expect((await cli(["send", recipient.id, "--urgency", "normal", "second"])).code).toBe(0);
    const out = await cli(["check", recipient.id, "--owner-pid", String(process.pid), "--json"]);
    const [message] = JSON.parse(out.stdout).messages;
    expect(Object.keys(message).sort()).toEqual(["from_id", "sent_at", "text", "urgency"]);
    expect(message.text).toBe("second");
  });

  it("reaches the session's broker with --port when the script's config names another", async () => {
    const elsewhere = join(work, "elsewhere.json");
    writeFileSync(elsewhere, JSON.stringify({
      machine: "check-a", tailscale_ip: "127.0.0.1", port: PORT + 1, id_prefix: "chk",
      siblings: [], allowed_ips: ["127.0.0.1"], db_path: dbPath,
    }));
    expect((await cli(["send", recipient.id, "--urgency", "fyi", "via port"])).code).toBe(0);
    const owner = ["--owner-pid", String(process.pid), "--db-path", dbPath];
    const wrong = await cli(["check", recipient.id, ...owner], elsewhere);
    expect(wrong.code).toBe(1);
    expect(wrong.stderr).toContain(`The broker at http://127.0.0.1:${PORT + 1} does not serve ${dbPath}. Pass --port`);
    const right = await cli(["check", recipient.id, ...owner, "--port", String(PORT)], elsewhere);
    expect(right.code).toBe(0);
    expect(right.stdout).toContain("via port");
  });

  it("refuses an id this owner PID does not hold, and leaves its mail queued", async () => {
    expect((await cli(["send", recipient.id, "--urgency", "fyi", "kept"])).code).toBe(0);
    const wrong = await cli(["check", recipient.id, "--owner-pid", String(process.pid + 100000)]);
    expect(wrong.code).toBe(1);
    expect(wrong.stderr).toContain(`belongs to MCP server PID ${process.pid}`);
    expect(wrong.stderr).toContain("Call peek_messages");
    const missing = await cli(["check", recipient.id]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("check needs --owner-pid");
    const unknown = await cli(["check", "chk-nobody", "--owner-pid", String(process.pid)]);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain("is not registered");
    const kept = await post("/poll-messages", { id: recipient.id }, recipient.token);
    expect(kept.messages.map((m: { text: string }) => m.text)).toEqual(["kept"]);
  });
});

it("formats mail exactly as check_messages does", () => {
  const rows = [
    { from_id: "a", sent_at: "t1", urgency: "normal" as const, text: "one" },
    { from_id: "b", sent_at: "t2", urgency: "fyi" as const, text: "two" },
  ];
  expect(formatMessages([])).toBe("No new messages.");
  expect(formatMessages(rows)).toBe("2 new message(s):\n\nFrom a (t1):\none\n\n---\n\nFrom b (t2) [fyi - no reply expected]:\ntwo");
  expect(JSON.parse(messagesJson(rows)).messages[1]).toEqual(rows[1]);
});
