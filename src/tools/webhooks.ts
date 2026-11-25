import { type APIMessage, type APIWebhook, PermissionFlagsBits as P, Routes, WebhookType } from "discord-api-types/v10";
import * as z from "zod";
import { auditReason, snowflake, ToolError } from "../discord.js";
import { fileSpec, filesInput, loadFile, loadFiles, toDataUri, toUpload } from "../files.js";
import { allowedMentions, assertConfirmed } from "../guards.js";
import { confirm, defineTool, id, reason, type ToolContext } from "./define.js";
import { embed, filesRoot, toEmbed } from "./messages.js";

const TYPES: Record<number, string> = {
  [WebhookType.Incoming]: "incoming",
  [WebhookType.ChannelFollower]: "channel follower",
  [WebhookType.Application]: "application",
};

/** Never includes the token or URL: anyone holding those can post as the webhook. */
function formatWebhook(w: APIWebhook): string {
  const by = w.user ? `, made by ${w.user.username}` : "";
  return `${w.name ?? "(no name)"} (id ${w.id}) in <#${w.channel_id}> [${TYPES[w.type] ?? w.type}${by}]`;
}

/** Fetch a webhook, check its guild is allowed, and register its token with the secret guard. */
async function fetchWebhook(webhookId: string, ctx: ToolContext): Promise<APIWebhook & { guild_id: string }> {
  const hook = (await ctx.rest.get(Routes.webhook(snowflake(webhookId, "webhook_id")))) as APIWebhook;
  if (!hook.guild_id) throw new ToolError("That webhook isn't in a server.");
  ctx.guards.assertGuild(hook.guild_id);
  ctx.secrets.add(hook.token);
  return hook as APIWebhook & { guild_id: string };
}

const avatar = fileSpec.describe("Avatar image: a path, URL or (rarely) text file. Must be an image.");

export const listWebhooks = defineTool({
  name: "list_webhooks",
  title: "List webhooks",
  description: "List the webhooks in a channel, or in a whole server. Tokens are never shown.",
  input: {
    channel_id: id("Channel").optional(),
    guild_id: id("Guild").optional(),
  },
  kind: "read",
  async run({ channel_id, guild_id }, { rest, guards, access }) {
    if (!channel_id === !guild_id) throw new ToolError("Pass channel_id or guild_id, not both.");
    let hooks: APIWebhook[];
    if (channel_id) {
      const gid = await guards.assertChannel(channel_id);
      await access.require(gid, channel_id, P.ManageWebhooks, "see that channel's webhooks");
      hooks = (await rest.get(Routes.channelWebhooks(channel_id))) as APIWebhook[];
    } else {
      guards.assertGuild(guild_id!);
      await access.require(guild_id!, null, P.ManageWebhooks, "see the server's webhooks");
      hooks = (await rest.get(Routes.guildWebhooks(guild_id!))) as APIWebhook[];
    }
    if (hooks.length === 0) return "No webhooks.";
    return hooks.map((h) => `- ${formatWebhook(h)}`).join("\n");
  },
});

export const createWebhook = defineTool({
  name: "create_webhook",
  title: "Create webhook",
  description:
    "Create a webhook in a text, announcement or forum channel. Use send_webhook_message to post through it with a custom name and avatar. The token stays hidden.",
  input: {
    channel_id: id("Channel"),
    name: z.string().min(1).max(80).describe("Default display name (can't contain 'discord' or 'clyde')"),
    avatar: avatar.optional(),
    reason,
  },
  kind: "write",
  async run(args, ctx) {
    const guildId = await ctx.guards.assertChannel(args.channel_id);
    await ctx.access.require(guildId, args.channel_id, P.ManageWebhooks, "create webhooks there");
    const image = args.avatar ? toDataUri(await loadFile(args.avatar, ctx.access.actor, filesRoot(ctx))) : undefined;
    const hook = (await ctx.rest.post(Routes.channelWebhooks(args.channel_id), {
      body: { name: args.name, ...(image && { avatar: image }) },
      reason: auditReason(args.reason),
    })) as APIWebhook;
    ctx.secrets.add(hook.token);
    return `Created webhook ${formatWebhook(hook)}.`;
  },
});

export const editWebhook = defineTool({
  name: "edit_webhook",
  title: "Edit webhook",
  description: "Rename a webhook, change its avatar, or move it to another channel in the same server.",
  input: {
    webhook_id: id("Webhook"),
    name: z.string().min(1).max(80).optional(),
    avatar: avatar.nullable().optional().describe("New avatar image; null removes it"),
    channel_id: id("Channel to move it to").optional(),
    reason,
  },
  kind: "write",
  async run(args, ctx) {
    const hook = await fetchWebhook(args.webhook_id, ctx);
    await ctx.access.require(hook.guild_id, hook.channel_id, P.ManageWebhooks, "edit that webhook");
    if (args.channel_id) {
      const target = await ctx.guards.assertChannel(args.channel_id);
      if (target !== hook.guild_id) throw new ToolError("A webhook can only move within its server.");
      await ctx.access.require(target, args.channel_id, P.ManageWebhooks, "move webhooks into that channel");
    }
    if (args.name === undefined && args.avatar === undefined && !args.channel_id) {
      throw new ToolError("Nothing to change: pass name, avatar, and/or channel_id.");
    }
    const image =
      args.avatar === null ? null : args.avatar ? toDataUri(await loadFile(args.avatar, ctx.access.actor, filesRoot(ctx))) : undefined;
    const updated = (await ctx.rest.patch(Routes.webhook(hook.id), {
      body: {
        ...(args.name && { name: args.name }),
        ...(image !== undefined && { avatar: image }),
        ...(args.channel_id && { channel_id: args.channel_id }),
      },
      reason: auditReason(args.reason),
    })) as APIWebhook;
    return `Updated webhook ${formatWebhook(updated)}.`;
  },
});

export const deleteWebhook = defineTool({
  name: "delete_webhook",
  title: "Delete webhook",
  description: "Permanently delete a webhook. Anything using its URL stops working. Requires confirm: true.",
  input: { webhook_id: id("Webhook"), confirm, reason },
  kind: "destructive",
  async run(args, ctx) {
    const hook = await fetchWebhook(args.webhook_id, ctx);
    await ctx.access.require(hook.guild_id, hook.channel_id, P.ManageWebhooks, "delete that webhook");
    assertConfirmed(args.confirm, `delete webhook ${hook.name ?? hook.id}`);
    await ctx.rest.delete(Routes.webhook(hook.id), { reason: auditReason(args.reason) });
    return `Deleted webhook ${hook.name ?? ""} (${hook.id}).`;
  },
});

export const sendWebhookMessage = defineTool({
  name: "send_webhook_message",
  title: "Send webhook message",
  description:
    "Post through an incoming webhook, optionally with a one-off display name and avatar. In a forum channel's webhook, pass thread_name to start a new post, or thread_id to reply in one.",
  input: {
    webhook_id: id("Webhook"),
    content: z.string().max(2000).optional(),
    username: z.string().min(1).max(80).optional().describe("Display name for this message"),
    avatar_url: z.url().optional().describe("Avatar image URL for this message"),
    embed: embed.optional(),
    files: filesInput,
    thread_id: id("Thread or forum post to post in").optional(),
    thread_name: z.string().min(1).max(100).optional().describe("Forum webhooks only: create a new post with this title"),
    mentions: z.enum(["none", "users", "users_and_roles"]).default("none").describe("Which mentions ping. @everyone never does."),
  },
  kind: "write",
  async run(args, ctx) {
    const hook = await fetchWebhook(args.webhook_id, ctx);
    if (hook.type !== WebhookType.Incoming || !hook.token) {
      throw new ToolError("Only incoming webhooks can be posted through, and the bot needs Manage Webhooks to use them.");
    }
    let needed = P.ViewChannel | P.ManageWebhooks;
    if (args.files) needed |= P.AttachFiles;
    if (args.embed) needed |= P.EmbedLinks;
    await ctx.access.require(hook.guild_id, hook.channel_id, needed, "post through that webhook");
    if (args.thread_id && args.thread_name) throw new ToolError("Use thread_id or thread_name, not both.");
    if (!args.content?.trim() && !args.embed && !args.files) throw new ToolError("Provide content, an embed, or files.");

    const upload = args.files ? toUpload(await loadFiles(args.files, ctx.access.actor, filesRoot(ctx))) : undefined;
    const mentionMode = ctx.access.actor.kind === "member" ? "none" : args.mentions;
    const query = new URLSearchParams({ wait: "true" });
    if (args.thread_id) query.set("thread_id", args.thread_id);
    const msg = (await ctx.rest.post(Routes.webhook(hook.id, hook.token), {
      auth: false,
      query,
      body: {
        ...(args.content?.trim() && { content: args.content }),
        ...(args.username && { username: args.username }),
        ...(args.avatar_url && { avatar_url: args.avatar_url }),
        ...(args.embed && { embeds: [toEmbed(args.embed)] }),
        ...(args.thread_name && { thread_name: args.thread_name }),
        ...(upload && { attachments: upload.attachments }),
        allowed_mentions: allowedMentions(mentionMode, false),
      },
      ...(upload && { files: upload.files }),
    })) as APIMessage;
    return `Posted message ${msg.id} through webhook ${hook.name ?? hook.id} in <#${msg.channel_id}>.`;
  },
});
