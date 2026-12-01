import { type APIMessage, Routes } from "discord-api-types/v10";
import * as z from "zod";
import { ToolError } from "../discord.js";
import { chunkContent } from "../format.js";
import { defineTool, id } from "../tools/define.js";

export const reply = defineTool({
  name: "reply",
  title: "Reply on Discord",
  description:
    "Reply to a Discord message that reached you as a <channel> event. Pass chat_id and message_id from the tag as chat_id and reply_to. This is where your full answer goes: the person only sees what you send here, so don't repeat it in the terminal. Text over 2000 characters is split into several messages.",
  input: {
    chat_id: id("chat_id from the <channel> tag"),
    text: z.string().min(1).max(16000).describe("Reply text (Discord markdown), up to 16000 chars"),
    reply_to: id("message_id from the <channel> tag").optional().describe("Message to reply to (threads the reply under it)"),
  },
  kind: "write",
  async run({ chat_id, text, reply_to }, { rest, bridge }) {
    if (!bridge) throw new ToolError("reply is only available in channel mode.");
    // Only chats an owner or member talked to the bot in. Posting elsewhere goes
    // through send_message, which checks the requester's Discord permissions.
    if (!bridge.isConversation(chat_id)) {
      throw new ToolError("reply only works in a chat someone messaged the bot in. Use send_message (with requested_by) to post elsewhere.");
    }

    const parts = chunkContent(text);
    const ids: string[] = [];
    for (const [i, part] of parts.entries()) {
      const sent = (await rest.post(Routes.channelMessages(chat_id), {
        body: {
          content: part,
          ...(i === 0 &&
            reply_to && { message_reference: { message_id: reply_to, fail_if_not_exists: false } }),
          // Ping the person being answered, nobody else.
          allowed_mentions: { parse: [], replied_user: i === 0 },
        },
      })) as APIMessage;
      ids.push(sent.id);
    }
    if (reply_to) await bridge.clearSeen(chat_id, reply_to);
    return ids.length === 1 ? `sent (message ${ids[0]})` : `sent ${ids.length} messages (${ids.join(", ")})`;
  },
});
