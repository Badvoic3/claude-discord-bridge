import {
  type APIAuditLog,
  type APIEmoji,
  type APIGuild,
  type APIGuildScheduledEvent,
  type APIInvite,
  type APISticker,
  AuditLogEvent,
  ChannelType,
  GuildScheduledEventEntityType,
  GuildScheduledEventPrivacyLevel,
  GuildScheduledEventStatus,
  OverwriteType,
  PermissionFlagsBits as P,
  Routes,
} from "discord-api-types/v10";
import * as z from "zod";
import { auditReason, ToolError } from "../discord.js";
import { fileSpec, loadFile, toDataUri } from "../files.js";
import { assertConfirmed } from "../guards.js";
import { confirm, defineTool, id, permissionBits, permissionNames, reason } from "./define.js";
import { filesRoot } from "./messages.js";

// ---------- server info & audit log ----------

const UPLOAD_LIMIT_MB: Record<number, number> = { 0: 10, 1: 10, 2: 50, 3: 100 };

export const getGuild = defineTool({
  name: "get_guild",
  title: "Get server info",
  description: "Server details: owner, member counts, boost level, upload size limit, features.",
  input: { guild_id: id("Guild") },
  kind: "read",
  async run({ guild_id }, { rest, guards }) {
    guards.assertGuild(guild_id);
    const g = (await rest.get(Routes.guild(guild_id), { query: new URLSearchParams({ with_counts: "true" }) })) as APIGuild;
    return [
      `${g.name} (id ${g.id})`,
      `owner: <@${g.owner_id}>`,
      `members: ~${g.approximate_member_count ?? "?"} (${g.approximate_presence_count ?? "?"} online)`,
      `boost level ${g.premium_tier} (${g.premium_subscription_count ?? 0} boosts), upload limit ${UPLOAD_LIMIT_MB[g.premium_tier] ?? 10} MB`,
      `roles: ${g.roles.length}, emojis: ${g.emojis.length}, stickers: ${g.stickers?.length ?? 0}`,
      g.description ? `description: ${JSON.stringify(g.description)}` : "",
      g.features.length ? `features: ${g.features.join(", ")}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  },
});

const ACTIONS = Object.fromEntries(Object.entries(AuditLogEvent).filter(([, v]) => typeof v === "number")) as Record<string, number>;
const ACTION_NAMES = new Map(Object.entries(ACTIONS).map(([k, v]) => [v, k]));

export const readAuditLog = defineTool({
  name: "read_audit_log",
  title: "Read audit log",
  description: "Recent moderation and admin actions in a server, newest first. Filter by who did it or by action (e.g. MemberBanAdd, ChannelDelete, MessageDelete).",
  input: {
    guild_id: id("Guild"),
    user_id: id("User who did it").optional(),
    action: z.enum(Object.keys(ACTIONS) as [string, ...string[]]).optional(),
    limit: z.number().int().min(1).max(100).default(25),
  },
  kind: "read",
  async run({ guild_id, user_id, action, limit }, { rest, guards, access }) {
    guards.assertGuild(guild_id);
    await access.require(guild_id, null, P.ViewAuditLog, "read the audit log");
    const query = new URLSearchParams({ limit: String(limit) });
    if (user_id) query.set("user_id", user_id);
    if (action) query.set("action_type", String(ACTIONS[action]));
    const log = (await rest.get(Routes.guildAuditLog(guild_id), { query })) as APIAuditLog;
    if (log.audit_log_entries.length === 0) return "No matching entries.";
    const users = new Map(log.users.map((u) => [u.id, u.username]));
    return log.audit_log_entries
      .map((e) => {
        const when = new Date(Number((BigInt(e.id) >> 22n) + 1420070400000n)).toISOString().slice(0, 16).replace("T", " ");
        const who = e.user_id ? (users.get(e.user_id) ?? e.user_id) : "system";
        const target = e.target_id ? ` → ${users.get(e.target_id) ?? e.target_id}` : "";
        return `- ${when} ${who}: ${ACTION_NAMES.get(e.action_type) ?? e.action_type}${target}${e.reason ? ` (${JSON.stringify(e.reason)})` : ""}`;
      })
      .join("\n");
  },
});

// ---------- channel permission overwrites ----------

export const setChannelPermissions = defineTool({
  name: "set_channel_permissions",
  title: "Set channel permissions",
  description:
    "Allow or deny permissions for a role or member in one channel or category (a permission overwrite). Replaces any existing overwrite for that role/member. Use the server ID as target_id for @everyone, e.g. to make a channel private: deny ViewChannel for @everyone, allow it for a role.",
  input: {
    channel_id: id("Channel or category"),
    target_id: id("Role or user"),
    target_type: z.enum(["role", "member"]),
    allow: permissionNames.optional().describe('e.g. ["ViewChannel", "SendMessages"]'),
    deny: permissionNames.optional(),
    reason,
  },
  kind: "write",
  async run(args, { rest, guards, access }) {
    const guildId = await guards.assertChannel(args.channel_id);
    const allow = permissionBits(args.allow);
    const deny = permissionBits(args.deny);
    if ((allow & deny) !== 0n) throw new ToolError("A permission can't be both allowed and denied.");
    await access.require(guildId, args.channel_id, P.ViewChannel | P.ManageRoles | allow | deny, "change permissions there");
    await rest.put(Routes.channelPermission(args.channel_id, args.target_id), {
      body: { type: args.target_type === "role" ? OverwriteType.Role : OverwriteType.Member, allow: String(allow), deny: String(deny) },
      reason: auditReason(args.reason),
    });
    const who = args.target_id === guildId ? "@everyone" : args.target_type === "role" ? `<@&${args.target_id}>` : `<@${args.target_id}>`;
    return `Set permissions for ${who} in <#${args.channel_id}>: allow ${args.allow?.join(", ") || "nothing"}; deny ${args.deny?.join(", ") || "nothing"}.`;
  },
});

export const removeChannelPermissions = defineTool({
  name: "remove_channel_permissions",
  title: "Remove channel permissions",
  description: "Remove a role's or member's permission overwrite from a channel, so it goes back to their server-wide permissions.",
  input: { channel_id: id("Channel or category"), target_id: id("Role or user"), reason },
  kind: "write",
  async run({ channel_id, target_id, reason }, { rest, guards, access }) {
    const guildId = await guards.assertChannel(channel_id);
    await access.require(guildId, channel_id, P.ViewChannel | P.ManageRoles, "change permissions there");
    await rest.delete(Routes.channelPermission(channel_id, target_id), { reason: auditReason(reason) });
    return `Removed the overwrite for ${target_id} in <#${channel_id}>.`;
  },
});

// ---------- invites ----------

function formatInvite(i: APIInvite & { uses?: number; max_uses?: number; max_age?: number; temporary?: boolean }): string {
  const limits = [
    i.max_uses ? `${i.uses ?? 0}/${i.max_uses} uses` : i.uses !== undefined ? `${i.uses} uses` : "",
    i.max_age ? `expires ${i.expires_at ?? `after ${i.max_age / 3600}h`}` : i.max_age === 0 ? "never expires" : "",
    i.temporary ? "temporary membership" : "",
  ].filter(Boolean);
  return `https://discord.gg/${i.code} → #${i.channel?.name ?? "?"}${i.inviter ? ` by ${i.inviter.username}` : ""}${limits.length ? ` (${limits.join(", ")})` : ""}`;
}

export const createInvite = defineTool({
  name: "create_invite",
  title: "Create invite",
  description: "Create an invite link to a channel.",
  input: {
    channel_id: id("Channel"),
    max_age_hours: z.number().min(0).max(168).default(24).describe("Hours until it expires; 0 = never (max 168 = 7 days)"),
    max_uses: z.number().int().min(0).max(100).default(0).describe("0 = unlimited"),
    temporary: z.boolean().default(false).describe("Members who join are removed when they go offline, unless given a role"),
    unique: z.boolean().default(true).describe("Always make a new link instead of reusing a similar one"),
    reason,
  },
  kind: "write",
  async run(args, { rest, guards, access }) {
    const guildId = await guards.assertChannel(args.channel_id);
    await access.require(guildId, args.channel_id, P.ViewChannel | P.CreateInstantInvite, "create invites there");
    const invite = (await rest.post(Routes.channelInvites(args.channel_id), {
      body: { max_age: Math.round(args.max_age_hours * 3600), max_uses: args.max_uses, temporary: args.temporary, unique: args.unique },
      reason: auditReason(args.reason),
    })) as APIInvite;
    return `Created invite ${formatInvite(invite)}.`;
  },
});

export const listInvites = defineTool({
  name: "list_invites",
  title: "List invites",
  description: "List a channel's active invite links with their use counts.",
  input: { channel_id: id("Channel") },
  kind: "read",
  async run({ channel_id }, { rest, guards, access }) {
    const guildId = await guards.assertChannel(channel_id);
    await access.require(guildId, channel_id, P.ViewChannel | P.ManageChannels, "see that channel's invites");
    const invites = (await rest.get(Routes.channelInvites(channel_id))) as APIInvite[];
    return invites.length ? invites.map((i) => `- ${formatInvite(i)}`).join("\n") : "No invites.";
  },
});

export const deleteInvite = defineTool({
  name: "delete_invite",
  title: "Delete invite",
  description: "Revoke an invite link so it stops working. Pass the code (the part after discord.gg/). Requires confirm: true.",
  input: { code: z.string().regex(/^[\w-]{2,32}$/, "an invite code like AbC123"), confirm, reason },
  kind: "destructive",
  async run({ code, confirm, reason }, { rest, guards, access }) {
    const invite = (await rest.get(Routes.invite(code))) as APIInvite;
    if (!invite.guild || !invite.channel) throw new ToolError("That invite isn't for a server channel.");
    guards.assertGuild(invite.guild.id);
    await access.require(invite.guild.id, invite.channel.id, P.ManageChannels, "revoke invites there");
    assertConfirmed(confirm, `revoke invite ${code}`);
    await rest.delete(Routes.invite(code), { reason: auditReason(reason) });
    return `Revoked invite ${code}.`;
  },
});

// ---------- scheduled events ----------

const STATUS = { scheduled: 1, active: 2, completed: 3, canceled: 4 } as const;

function formatEvent(e: APIGuildScheduledEvent): string {
  const where = e.entity_type === GuildScheduledEventEntityType.External ? (e.entity_metadata?.location ?? "?") : `<#${e.channel_id}>`;
  const status = Object.entries(STATUS).find(([, v]) => v === e.status)?.[0] ?? e.status;
  return `${e.name} (id ${e.id}) [${status}] ${e.scheduled_start_time}${e.scheduled_end_time ? ` → ${e.scheduled_end_time}` : ""} at ${where}${e.user_count !== undefined ? `, ${e.user_count} interested` : ""}`;
}

const when = z.iso.datetime({ offset: true }).describe("ISO 8601 time with timezone, e.g. 2026-12-01T19:00:00+07:00");
const eventImage = fileSpec.describe("Cover image (path or URL)");

export const listEvents = defineTool({
  name: "list_events",
  title: "List events",
  description: "List a server's scheduled events.",
  input: { guild_id: id("Guild") },
  kind: "read",
  async run({ guild_id }, { rest, guards }) {
    guards.assertGuild(guild_id);
    const events = (await rest.get(Routes.guildScheduledEvents(guild_id), {
      query: new URLSearchParams({ with_user_count: "true" }),
    })) as APIGuildScheduledEvent[];
    return events.length ? events.map((e) => `- ${formatEvent(e)}`).join("\n") : "No scheduled events.";
  },
});

export const createEvent = defineTool({
  name: "create_event",
  title: "Create event",
  description:
    "Schedule a server event: in a voice or stage channel (channel_id), or somewhere else (location, which also needs end).",
  input: {
    guild_id: id("Guild"),
    name: z.string().min(1).max(100),
    start: when,
    end: when.optional(),
    description: z.string().max(1000).optional(),
    channel_id: id("Voice or stage channel").optional(),
    location: z.string().min(1).max(100).optional().describe("For events outside Discord voice, e.g. a URL or a place"),
    image: eventImage.optional(),
    reason,
  },
  kind: "write",
  async run(args, ctx) {
    ctx.guards.assertGuild(args.guild_id);
    if (!args.channel_id === !args.location) throw new ToolError("Pass channel_id (voice/stage) or location, not both.");
    if (args.location && !args.end) throw new ToolError("Events with a location need an end time.");
    let entityType: GuildScheduledEventEntityType = GuildScheduledEventEntityType.External;
    if (args.channel_id) {
      const channel = await ctx.guards.fetchAllowedChannel(args.channel_id);
      if (!("guild_id" in channel) || channel.guild_id !== args.guild_id) throw new ToolError("That channel is in another server.");
      if (channel.type === ChannelType.GuildVoice) entityType = GuildScheduledEventEntityType.Voice;
      else if (channel.type === ChannelType.GuildStageVoice) entityType = GuildScheduledEventEntityType.StageInstance;
      else throw new ToolError("Events can only be in voice or stage channels; use location for anything else.");
    }
    await ctx.access.require(args.guild_id, args.channel_id ?? null, P.CreateEvents, "create events");
    const image = args.image ? toDataUri(await loadFile(args.image, ctx.access.actor, filesRoot(ctx))) : undefined;
    const event = (await ctx.rest.post(Routes.guildScheduledEvents(args.guild_id), {
      body: {
        name: args.name,
        scheduled_start_time: args.start,
        ...(args.end && { scheduled_end_time: args.end }),
        ...(args.description && { description: args.description }),
        privacy_level: GuildScheduledEventPrivacyLevel.GuildOnly,
        entity_type: entityType,
        ...(args.channel_id && { channel_id: args.channel_id }),
        ...(args.location && { entity_metadata: { location: args.location } }),
        ...(image && { image }),
      },
      reason: auditReason(args.reason),
    })) as APIGuildScheduledEvent;
    return `Created event ${formatEvent(event)}.`;
  },
});

export const editEvent = defineTool({
  name: "edit_event",
  title: "Edit event",
  description: "Change an event's details, or start, end, or cancel it with status.",
  input: {
    guild_id: id("Guild"),
    event_id: id("Event"),
    name: z.string().min(1).max(100).optional(),
    start: when.optional(),
    end: when.optional(),
    description: z.string().max(1000).optional(),
    location: z.string().min(1).max(100).optional(),
    image: eventImage.optional(),
    status: z.enum(["active", "completed", "canceled"]).optional().describe("active starts it, completed ends it, canceled cancels a scheduled one"),
    reason,
  },
  kind: "write",
  async run(args, ctx) {
    ctx.guards.assertGuild(args.guild_id);
    const event = (await ctx.rest.get(Routes.guildScheduledEvent(args.guild_id, args.event_id))) as APIGuildScheduledEvent;
    const own = ctx.access.actor.kind === "member" && event.creator_id === ctx.access.actor.id;
    await ctx.access.require(args.guild_id, event.channel_id ?? null, own ? P.CreateEvents : P.ManageEvents, "edit that event");
    const image = args.image ? toDataUri(await loadFile(args.image, ctx.access.actor, filesRoot(ctx))) : undefined;
    const body = {
      ...(args.name && { name: args.name }),
      ...(args.start && { scheduled_start_time: args.start }),
      ...(args.end && { scheduled_end_time: args.end }),
      ...(args.description !== undefined && { description: args.description }),
      ...(args.location && { entity_metadata: { location: args.location } }),
      ...(image && { image }),
      ...(args.status && { status: STATUS[args.status] as GuildScheduledEventStatus }),
    };
    if (Object.keys(body).length === 0) throw new ToolError("Nothing to change.");
    const updated = (await ctx.rest.patch(Routes.guildScheduledEvent(args.guild_id, args.event_id), {
      body,
      reason: auditReason(args.reason),
    })) as APIGuildScheduledEvent;
    return `Updated event ${formatEvent(updated)}.`;
  },
});

export const deleteEvent = defineTool({
  name: "delete_event",
  title: "Delete event",
  description: "Permanently delete a scheduled event. Requires confirm: true.",
  input: { guild_id: id("Guild"), event_id: id("Event"), confirm },
  kind: "destructive",
  async run({ guild_id, event_id, confirm }, ctx) {
    ctx.guards.assertGuild(guild_id);
    const event = (await ctx.rest.get(Routes.guildScheduledEvent(guild_id, event_id))) as APIGuildScheduledEvent;
    const own = ctx.access.actor.kind === "member" && event.creator_id === ctx.access.actor.id;
    await ctx.access.require(guild_id, event.channel_id ?? null, own ? P.CreateEvents : P.ManageEvents, "delete that event");
    assertConfirmed(confirm, `delete event ${event.name}`);
    await ctx.rest.delete(Routes.guildScheduledEvent(guild_id, event_id));
    return `Deleted event ${event.name}.`;
  },
});

// ---------- emojis & stickers ----------

export const listEmojis = defineTool({
  name: "list_emojis",
  title: "List emojis and stickers",
  description: "List a server's custom emojis (use as name:id in messages and reactions) and stickers (sticker_ids in send_message).",
  input: { guild_id: id("Guild") },
  kind: "read",
  async run({ guild_id }, { rest, guards }) {
    guards.assertGuild(guild_id);
    const [emojis, stickers] = (await Promise.all([rest.get(Routes.guildEmojis(guild_id)), rest.get(Routes.guildStickers(guild_id))])) as [
      APIEmoji[],
      APISticker[],
    ];
    const lines = [`Emojis (${emojis.length}):`];
    for (const e of emojis) lines.push(`- ${e.animated ? "<a:" : "<:"}${e.name}:${e.id}> name ${e.name}, id ${e.id}${e.animated ? " (animated)" : ""}`);
    lines.push(`Stickers (${stickers.length}):`);
    for (const s of stickers) lines.push(`- ${s.name} (id ${s.id})${s.description ? `: ${s.description}` : ""}`);
    return lines.join("\n");
  },
});

export const createEmoji = defineTool({
  name: "create_emoji",
  title: "Create emoji",
  description: "Add a custom emoji from an image (PNG, JPEG, GIF or WebP, under 256 KB).",
  input: {
    guild_id: id("Guild"),
    name: z.string().regex(/^\w{2,32}$/, "2–32 letters, numbers or underscores"),
    image: fileSpec.describe("The emoji image: path or URL"),
    reason,
  },
  kind: "write",
  async run(args, ctx) {
    ctx.guards.assertGuild(args.guild_id);
    await ctx.access.require(args.guild_id, null, P.CreateGuildExpressions, "add emojis");
    const file = await loadFile(args.image, ctx.access.actor, filesRoot(ctx));
    if (file.data.length > 256 * 1024) throw new ToolError(`Emoji images must be under 256 KB; this one is ${Math.round(file.data.length / 1024)} KB.`);
    const emoji = (await ctx.rest.post(Routes.guildEmojis(args.guild_id), {
      body: { name: args.name, image: toDataUri(file) },
      reason: auditReason(args.reason),
    })) as APIEmoji;
    return `Added emoji <:${emoji.name}:${emoji.id}> (use ${emoji.name}:${emoji.id}).`;
  },
});

export const deleteEmoji = defineTool({
  name: "delete_emoji",
  title: "Delete emoji",
  description: "Permanently delete a custom emoji. Requires confirm: true.",
  input: { guild_id: id("Guild"), emoji_id: id("Emoji"), confirm, reason },
  kind: "destructive",
  async run({ guild_id, emoji_id, confirm, reason }, ctx) {
    ctx.guards.assertGuild(guild_id);
    const emoji = (await ctx.rest.get(Routes.guildEmoji(guild_id, emoji_id))) as APIEmoji & { user?: { id: string } };
    const own = ctx.access.actor.kind === "member" && emoji.user?.id === ctx.access.actor.id;
    await ctx.access.require(guild_id, null, own ? P.CreateGuildExpressions : P.ManageGuildExpressions, "delete that emoji");
    assertConfirmed(confirm, `delete emoji ${emoji.name}`);
    await ctx.rest.delete(Routes.guildEmoji(guild_id, emoji_id), { reason: auditReason(reason) });
    return `Deleted emoji ${emoji.name}.`;
  },
});
