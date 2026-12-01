// The text check_messages returns for polled mail. The MCP tool and `cli.ts check` share it (#143).
import type { Message } from "./types.ts";

export type MailRow = Pick<Message, "from_id" | "sent_at" | "urgency" | "text">;

/** check_messages text for polled mail; the MCP tool and the CLI print the same thing. */
export function formatMessages(messages: MailRow[]): string {
  if (messages.length === 0) return "No new messages.";
  const lines = messages.map(
    (m) => `From ${m.from_id} (${m.sent_at})${m.urgency === "fyi" ? " [fyi - no reply expected]" : ""}:\n${m.text}`,
  );
  return `${messages.length} new message(s):\n\n${lines.join("\n\n---\n\n")}`;
}

/** The --json projection: the fields check_messages shows, one object per message. */
export function messagesJson(messages: MailRow[]): string {
  return JSON.stringify({
    messages: messages.map(({ from_id, sent_at, urgency, text }) => ({ from_id, sent_at, urgency, text })),
  });
}
