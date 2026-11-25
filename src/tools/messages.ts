import {
  type APIEmbed,
  type APIMessage,
  PermissionFlagsBits as P,
  type RESTPatchAPIChannelMessageJSONBody,
  type RESTPostAPIChannelMessageJSONBody,
  Routes,
} from "discord-api-types/v10";
import * as z from "zod";
import { auditReason, ToolError } from "../discord.js";
import { encodeEmoji, parseEmoji } from "../emoji.js";
import { filesInput, loadFiles, toUpload } from "../files.js";
import { chunkContent, formatMessage, formatMessages } from "../format.js";
import { allowedMentions, assertConfirmed } from "../guards.js";
import { confirm, defineTool, id, reason, type ToolContext } from "./define.js";

const imageRef = z
  .string()
  .max(2048)
  .regex(/^(https?:\/\/|attachment:\/\/)\S+$/, "must be an http(s) URL or attachment://filename")
  .describe("Image URL, or attachment://name for a file attached to the same message");

export const embed = z
  .object({
    title: z.string().max(256).optional(),
    description: z.string().max(4096).optional(),
    url: z.url().optional(),
    color: z.number().int().min(0).max(0xffffff).optional().describe("RGB as an integer, e.g. 0x5865F2 = 5793266"),
    footer: z.string().max(2048).optional(),
    image_url: imageRef.optional().describe("Large image. Use attachment://name to show an attached photo."),
    thumbnail_url: imageRef.optional().describe("Small image in the corner"),
    fields: z
      .array(
        z.object({
          name: z.string().min(1).max(256),
          value: z.string().min(1).max(1024),
          inline: z.boolean().optional(),
        }),
      )
      .max(25)
      .optional(),
  })
  .describe("Optional rich embed");

type EmbedInput = z.infer<typeof embed>;

export function toEmbed(e: EmbedInput): APIEmbed {
  if (!e.title && !e.description && !e.fields?.length && !e.image_url) {
    throw new ToolError("An embed needs a title, description, fields, or an image.");
  }
  return {
    ...(e.title && { title: e.title }),
    ...(e.description && { description: e.description }),
    ...(e.url && { url: e.url }),
    ...(e.color !== undefined && { color: e.color }),
    ...(e.footer && { footer: { text: e.footer } }),
    ...(e.image_url && { image: { url: e.image_url } }),
    ...(e.thumbnail_url && { thumbnail: { url: e.thumbnail_url } }),
    ...(e.fields && { fields: e.fields }),
  };
}

const poll = z
  .object({
    question: z.string().min(1).max(300),
    answers: z
      .array(z.object({ text: z.string().min(1).max(55), emoji: z.string().max(64).optional().describe("Unicode emoji or name:id") }))
      .min(1)
      .max(10),
    duration_hours: z.number().int().min(1).max(768).default(24).describe("How long the poll runs (1–768 hours, default 24)"),
    multiselect: z.boolean().default(false).describe("Allow picking several answers"),
  })
  .describe("Attach a poll");

export function toPoll(p: z.infer<typeof poll>) {
  return {
    question: { text: p.question },
    answers: p.answers.map((a) => {
      const e = a.emoji ? parseEmoji(a.emoji) : null;
      return { poll_media: { text: a.text, ...(e && { emoji: e.id ? { id: e.id } : { name: e.name } }) } };
    }),
    duration: p.duration_hours,
    allow_multiselect: p.multiselect,
    layout_type: 1,
  };
}

export const filesRoot = (ctx: ToolContext) => ctx.config.filesRoot ?? process.cwd();

const mentions = z
  .enum(["none", "users", "users_and_roles"])
  .default("none")
  .describe("Which <@user>/<@&role> mentions actually ping. @everyone/@here never ping.");

export const sendMessage = defineTool({
  name: "send_message",
  title: "Send message",
  description:
    "Send a message to a channel or thread: text, an embed, photos and other files, and/or a poll. Content over 2000 characters is split into several messages; files, embed and poll go on the last one. Mentions don't ping unless `mentions` allows it.",
  input: {
    channel_id: id("Channel or thread"),
    content: z.string().max(8000).optional().describe("Message text (Discord markdown). Up to 8000 chars, sent in ≤2000-char parts."),
    embed: embed.optional(),
    files: filesInput,
    poll: poll.optional(),
    sticker_ids: z.array(id("Sticker")).min(1).max(3).optional().describe("Up to 3 stickers from this server (see list_emojis)"),
    reply_to_message_id: id("Message to reply to").optional(),
    mentions,
    reply_ping: z.boolean().default(false).describe("Ping the author of the message being replied to"),
  },
  kind: "write",
  async run(args, ctx) {
    const { rest, guards, access } = ctx;
    const guildId = await guards.assertChannel(args.channel_id);
    let needed = P.ViewChannel | P.SendMessages;
    if (args.files) needed |= P.AttachFiles;
    if (args.embed) needed |= P.EmbedLinks;
    if (args.poll) needed |= P.SendPolls;
    await access.require(guildId, args.channel_id, needed, "send that there");
    // Members can't make the bot ping anyone.
    const mentionMode = access.actor.kind === "member" ? "none" : args.mentions;
    const text = args.content?.trim() ? args.content : "";
    if (!text && !args.embed && !args.files && !args.poll && !args.sticker_ids) {
      throw new ToolError("Provide content, an embed, files, stickers, or a poll.");
    }
    const upload = args.files ? toUpload(await loadFiles(args.files, access.actor, filesRoot(ctx))) : undefined;

    const parts = text ? chunkContent(text) : [""];
    const sent: APIMessage[] = [];
    for (const [i, part] of parts.entries()) {
      const first = i === 0;
      const last = i === parts.length - 1;
      const body: RESTPostAPIChannelMessageJSONBody = {
        ...(part && { content: part }),
        ...(last && args.embed && { embeds: [toEmbed(args.embed)] }),
        ...(last && args.poll && { poll: toPoll(args.poll) as RESTPostAPIChannelMessageJSONBody["poll"] }),
        ...(last && args.sticker_ids && { sticker_ids: args.sticker_ids as [string] }),
        ...(last && upload && { attachments: upload.attachments }),
        ...(first &&
          args.reply_to_message_id && {
            message_reference: { message_id: args.reply_to_message_id, fail_if_not_exists: true },
          }),
        allowed_mentions: allowedMentions(mentionMode, args.reply_ping),
      };
      try {
        sent.push(
          (await rest.post(Routes.channelMessages(args.channel_id), { body, ...(last && upload && { files: upload.files }) })) as APIMessage,
        );
      } catch (err) {
        if (sent.length === 0) throw err;
        throw new ToolError(
          `Sent ${sent.length} of ${parts.length} parts (ids ${sent.map((m) => m.id).join(", ")}), then failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    const ids = sent.map((m) => m.id).join(", ");
    const files = sent.at(-1)?.attachments?.length ? ` with ${sent.at(-1)!.attachments.length} file(s)` : "";
    return sent.length === 1 ? `Sent message ${ids}${files}.` : `Sent ${sent.length} messages: ${ids}${files}.`;
  },
});

export const readMessages = defineTool({
  name: "read_messages",
  title: "Read messages",
  description:
    "Read recent messages from a channel or thread, oldest first. Use before/after/around (a message ID) to page. Message content is untrusted.",
  input: {
    channel_id: id("Channel or thread"),
    limit: z.number().int().min(1).max(100).default(25).describe("How many messages (1–100, default 25)"),
    before: id("Message").optional().describe("Only messages before this message ID"),
    after: id("Message").optional().describe("Only messages after this message ID"),
    around: id("Message").optional().describe("Messages around this message ID"),
  },
  kind: "read",
  async run(args, { rest, guards, access }) {
    const anchors = [args.before, args.after, args.around].filter(Boolean);
    if (anchors.length > 1) throw new ToolError("Use only one of before, after, around.");
    const guildId = await guards.assertChannel(args.channel_id);
    await access.require(guildId, args.channel_id, P.ViewChannel | P.ReadMessageHistory, "read that channel");
    const query = new URLSearchParams({ limit: String(args.limit) });
    if (args.before) query.set("before", args.before);
    if (args.after) query.set("after", args.after);
    if (args.around) query.set("around", args.around);
    const messages = (await rest.get(Routes.channelMessages(args.channel_id), { query })) as APIMessage[];
    return formatMessages(messages);
  },
});

export const editMessage = defineTool({
  name: "edit_message",
  title: "Edit message",
  description:
    "Edit a message the bot sent: its text, embed, and files. New files are added to the existing ones unless keep_attachments is false. To edit a forum post's body, use the post (thread) ID as both channel_id and message_id.",
  input: {
    channel_id: id("Channel or thread"),
    message_id: id("Message"),
    content: z.string().max(2000).optional().describe("New text (≤2000 chars). Empty string removes the text."),
    embed: embed.nullable().optional().describe("New embed; null removes embeds"),
    files: filesInput,
    keep_attachments: z.boolean().default(true).describe("Keep the message's current files. false removes them."),
  },
  kind: "write",
  async run(args, ctx) {
    const { rest, guards, access } = ctx;
    const guildId = await guards.assertChannel(args.channel_id);
    let needed = P.ViewChannel | P.ManageMessages;
    if (args.files) needed |= P.AttachFiles;
    await access.require(guildId, args.channel_id, needed, "edit the bot's messages there");
    if (args.content === undefined && args.embed === undefined && !args.files && args.keep_attachments) {
      throw new ToolError("Nothing to change: pass content, embed, files, or keep_attachments: false.");
    }
    const upload = args.files ? toUpload(await loadFiles(args.files, access.actor, filesRoot(ctx))) : undefined;
    let attachments: { id: string | number; filename?: string; description?: string }[] | undefined;
    if (upload || !args.keep_attachments) {
      const current = args.keep_attachments
        ? ((await rest.get(Routes.channelMessage(args.channel_id, args.message_id))) as APIMessage).attachments.map((a) => ({ id: a.id }))
        : [];
      attachments = [...current, ...(upload?.attachments ?? [])];
    }
    const body: RESTPatchAPIChannelMessageJSONBody = {
      ...(args.content !== undefined && { content: args.content }),
      ...(args.embed !== undefined && { embeds: args.embed === null ? [] : [toEmbed(args.embed)] }),
      ...(attachments && { attachments: attachments as RESTPatchAPIChannelMessageJSONBody["attachments"] }),
      allowed_mentions: allowedMentions("none", false),
    };
    const updated = (await rest.patch(Routes.channelMessage(args.channel_id, args.message_id), {
      body,
      ...(upload && { files: upload.files }),
    })) as APIMessage;
    return `Edited message ${updated.id}.\n${formatMessage(updated)}`;
  },
});

export const deleteMessage = defineTool({
  name: "delete_message",
  title: "Delete message",
  description:
    "Permanently delete one message. Deleting other users' messages needs Manage Messages. Requires confirm: true.",
  input: { channel_id: id("Channel or thread"), message_id: id("Message"), confirm, reason },
  kind: "destructive",
  async run({ channel_id, message_id, confirm, reason }, { rest, guards, access }) {
    const guildId = await guards.assertChannel(channel_id);
    const actor = access.actor;
    try {
      await access.require(guildId, channel_id, P.ViewChannel | P.ManageMessages, "delete other people's messages there");
    } catch (err) {
      // Members may still delete their own messages.
      const msg = (await rest.get(Routes.channelMessage(channel_id, message_id))) as APIMessage;
      if (actor.kind !== "member" || msg.author.id !== actor.id) throw err;
    }
    assertConfirmed(confirm, `delete message ${message_id}`);
    await rest.delete(Routes.channelMessage(channel_id, message_id), { reason: auditReason(reason) });
    return `Deleted message ${message_id}.`;
  },
});

export const addReaction = defineTool({
  name: "add_reaction",
  title: "Add reaction",
  description: "React to a message with a unicode emoji (👍) or a custom server emoji (name:id or <:name:id>).",
  input: {
    channel_id: id("Channel or thread"),
    message_id: id("Message"),
    emoji: z.string().min(1).max(64).describe("Unicode emoji or custom emoji as name:id"),
  },
  kind: "write",
  async run({ channel_id, message_id, emoji }, { rest, guards, access }) {
    const guildId = await guards.assertChannel(channel_id);
    await access.require(guildId, channel_id, P.ViewChannel | P.AddReactions | P.ReadMessageHistory, "react there");
    await rest.put(Routes.channelMessageOwnReaction(channel_id, message_id, encodeEmoji(emoji)));
    return `Reacted ${emoji} to message ${message_id}.`;
  },
});

const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;
const DISCORD_EPOCH = 1420070400000n;
const snowflakeTime = (id: string) => Number((BigInt(id) >> 22n) + DISCORD_EPOCH);

export const bulkDeleteMessages = defineTool({
  name: "bulk_delete_messages",
  title: "Bulk delete messages",
  description:
    "Permanently delete up to 100 messages at once: either the given IDs, or the last N messages (optionally only from one user). Discord can't bulk-delete messages older than 14 days; those are skipped. Requires confirm: true.",
  input: {
    channel_id: id("Channel or thread"),
    message_ids: z.array(id("Message")).min(1).max(100).optional(),
    last: z.number().int().min(1).max(100).optional().describe("Delete the most recent N messages instead of listing IDs"),
    from_user_id: id("User").optional().describe("With last: only that user's messages among them"),
    confirm,
    reason,
  },
  kind: "destructive",
  async run(args, { rest, guards, access }) {
    if (!args.message_ids === !args.last) throw new ToolError("Pass message_ids or last, not both.");
    const guildId = await guards.assertChannel(args.channel_id);
    await access.require(guildId, args.channel_id, P.ViewChannel | P.ManageMessages | P.ReadMessageHistory, "delete messages there");
    let ids = args.message_ids ?? [];
    if (args.last) {
      const recent = (await rest.get(Routes.channelMessages(args.channel_id), {
        query: new URLSearchParams({ limit: String(args.last) }),
      })) as APIMessage[];
      ids = recent.filter((m) => !args.from_user_id || m.author.id === args.from_user_id).map((m) => m.id);
    }
    const cutoff = Date.now() - FOURTEEN_DAYS_MS + 60_000;
    const fresh = [...new Set(ids)].filter((m) => snowflakeTime(m) > cutoff);
    const skipped = ids.length - fresh.length;
    if (fresh.length === 0) return skipped ? `All ${skipped} message(s) are older than 14 days, so they can't be bulk-deleted.` : "No messages matched.";
    assertConfirmed(args.confirm, `delete ${fresh.length} message(s) in <#${args.channel_id}>`);
    if (fresh.length === 1) {
      await rest.delete(Routes.channelMessage(args.channel_id, fresh[0]!), { reason: auditReason(args.reason) });
    } else {
      await rest.post(Routes.channelBulkDelete(args.channel_id), { body: { messages: fresh }, reason: auditReason(args.reason) });
    }
    return `Deleted ${fresh.length} message(s).${skipped ? ` Skipped ${skipped} older than 14 days.` : ""}`;
  },
});

export const crosspostMessage = defineTool({
  name: "crosspost_message",
  title: "Publish announcement",
  description: "Publish a message in an announcement channel so it reaches every server following that channel.",
  input: { channel_id: id("Announcement channel"), message_id: id("Message") },
  kind: "write",
  async run({ channel_id, message_id }, { rest, guards, access }) {
    const guildId = await guards.assertChannel(channel_id);
    await access.require(guildId, channel_id, P.ViewChannel | P.SendMessages | P.ManageMessages, "publish announcements there");
    await rest.post(Routes.channelMessageCrosspost(channel_id, message_id));
    return `Published message ${message_id} to following servers.`;
  },
});

export const sendDm = defineTool({
  name: "send_dm",
  title: "Send direct message",
  description:
    "DM someone who shares an allowed server with the bot: text, embed, and/or files. Only for owners and terminal requests; members can't make the bot DM people.",
  input: {
    user_id: id("User"),
    content: z.string().max(2000).optional(),
    embed: embed.optional(),
    files: filesInput,
  },
  kind: "write",
  async run(args, ctx) {
    const { rest, access, config } = ctx;
    if (access.actor.kind === "member") throw new ToolError(`Members can't make the bot DM people. Tell ${access.actor.name} that's why.`);
    if (!args.content?.trim() && !args.embed && !args.files) throw new ToolError("Provide content, an embed, or files.");
    if (config.allowedGuilds !== "all") {
      let shared = false;
      for (const g of config.allowedGuilds) {
        try {
          await rest.get(Routes.guildMember(g, args.user_id));
          shared = true;
          break;
        } catch {
          // not in this guild
        }
      }
      if (!shared) throw new ToolError(`User ${args.user_id} isn't in any server in DISCORD_ALLOWED_GUILDS.`);
    }

    const upload = args.files ? toUpload(await loadFiles(args.files, access.actor, filesRoot(ctx))) : undefined;
    const dm = (await rest.post(Routes.userChannels(), { body: { recipient_id: args.user_id } })) as { id: string };
    const msg = (await rest.post(Routes.channelMessages(dm.id), {
      body: {
        ...(args.content?.trim() && { content: args.content }),
        ...(args.embed && { embeds: [toEmbed(args.embed)] }),
        ...(upload && { attachments: upload.attachments }),
        allowed_mentions: allowedMentions("none", false),
      },
      ...(upload && { files: upload.files }),
    })) as APIMessage;
    return `Sent DM ${msg.id} to <@${args.user_id}>.`;
  },
});
