// `cli.ts check <id>`: read a session's peer mail from a script (#143).
//
// The broker's /poll-messages route is the single consume path. check_messages calls it with the
// capability token the MCP server holds in memory; this reads the same token from the broker's
// own SQLite row, read-only, and never prints it. Anyone who can read that file can already read
// the token, so this adds no access. The owner-PID check stops a script from draining another
// session's mail by mistake: the PID comes from that session's own peek_messages recipe.
import { Database } from "bun:sqlite";

export type OwnedToken =
  | { ok: true; token: string }
  | { ok: false; reason: string; fix: string };

const FIX = "Call peek_messages in your session and pass its id and the --owner-pid from its doorbell recipe.";

/** The capability token of peer `id`, when that row belongs to the MCP server with `ownerPid`. */
export function readOwnedToken(dbPath: string, id: string, ownerPid: number | undefined): OwnedToken {
  if (ownerPid === undefined) {
    return { ok: false, reason: "check needs --owner-pid to show that the id belongs to this session", fix: FIX };
  }
  let row: { pid: number; token: string | null } | null;
  try {
    const db = new Database(dbPath, { readonly: true });
    try {
      row = db.query("SELECT pid, token FROM peers WHERE id = ?").get(id) as typeof row;
    } finally {
      db.close();
    }
  } catch (error) {
    return {
      ok: false,
      reason: `cannot read the broker database at ${dbPath}: ${error instanceof Error ? error.message : String(error)}`,
      fix: "Pass --db-path with the path from your doorbell recipe.",
    };
  }
  if (!row) return { ok: false, reason: `peer ${id} is not registered with this broker`, fix: FIX };
  if (row.pid !== ownerPid) {
    return { ok: false, reason: `peer ${id} belongs to MCP server PID ${row.pid}, not --owner-pid ${ownerPid}`, fix: FIX };
  }
  if (!row.token) {
    return { ok: false, reason: `peer ${id} has no capability token`, fix: "Restart the session so it registers again." };
  }
  return { ok: true, token: row.token };
}
