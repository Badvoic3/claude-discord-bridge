import {
  type APIChannel,
  ChannelType,
  type GuildChannelType,
  PermissionFlagsBits as P,
  type RESTPatchAPIChannelJSONBody,
  type RESTPostAPIGuildChannelJSONBody,
  Routes,
} from "discord-api-types/v10";
import * as z from "zod";
import { auditReason, type RestLike, snowflake, ToolError } from "../discord.js";
import { formatChannel, formatChannelList, type GuildChannel, typeName } from "../format.js";
import { assertConfirmed } from "../guards.js";
import { confirm, defineTool, id, reason } from "./define.js";
import { isForum, isThread, tagNameMap } from "./forums.js";

const creatableType = z.enum(["text", "voice", "category", "announcement", "forum", "stage"]);

const CREATABLE_TYPES: Record<z.infer<typeof creatableType>, GuildChannelType> = {
  text: ChannelType.GuildText,
  voice: ChannelType.GuildVoice,
  category: ChannelType.GuildCategory,
  announcement: ChannelType.GuildAnnouncement,
  forum: ChannelType.GuildForum,
  stage: ChannelType.GuildStageVoice,
};

const name = z.string().trim().min(1).max(100).describe("Channel name (1–100 chars)");
const topic = z.string().max(1024).describe("Channel topic / description (text, announcement, forum)");
const slowmode = z.number().int().min(0).max(21600).describe("Slowmode in seconds per user (0–21600)");

async function guildChannels(rest: RestLike, guildId: string) {
  return (await rest.get(Routes.guildChannels(guildId))) as GuildChannel[];
}

export const listChannels = defineTool({
  name: "list_channels",
  title: "List channels",
  description: "List all channels in a server, grouped by category, with IDs, types, and topics.",
  input: { guild_id: id("Server (guild)") },
  kind: "read",
  async run({ guild_id }, { rest, guards, channels, access }) {
    guards.assertGuild(guild_id);
    const list = await access.visible(guild_id, await guildChannels(rest, guild_id));
    for (const c of list) channels.remember(c as unknown as APIChannel);
    return formatChannelList(list);
  },
});

export const findChannel = defineTool({
  name: "find_channel",
  title: "Find channel by name",
  description:
    "Find channels in a server whose name matches (case-insensitive; exact matches first, then partial). Use this instead of list_channels when you know the name.",
  input: {
    guild_id: id("Server (guild)"),
    query: z.string().trim().min(1).max(100).describe("Name or part of a name, with or without #"),
    type: creatableType.optional().describe("Only return channels of this type"),
  },
  kind: "read",
  async run({ guild_id, query, type }, { rest, guards, channels, access }) {
    guards.assertGuild(guild_id);
    const q = query.replace(/^#/, "").toLowerCase();
    const all = await access.visible(guild_id, await guildChannels(rest, guild_id));
    for (const c of all) channels.remember(c as unknown as APIChannel);
    const pool = type ? all.filter((c) => c.type === CREATABLE_TYPES[type]) : all;
    const exact = pool.filter((c) => c.name.toLowerCase() === q);
    const partial = pool.filter((c) => c.name.toLowerCase() !== q && c.name.toLowerCase().includes(q));
    const hits = [...exact, ...partial].slice(0, 25);
    if (hits.length === 0) return `No channel matching "${query}".`;
    const parentName = (pid?: string | null) => all.find((c) => c.id === pid)?.name;
    return hits
      .map((c) => {
        const parent = parentName(c.parent_id);
        return `- #${c.name} (${typeName(c.type)}, id ${c.id})${parent ? ` in ${parent}` : ""}`;
      })
      .join("\n");
  },
});

export const getChannel = defineTool({
  name: "get_channel",
  title: "Get channel details",
  description:
    "Get details of one channel, thread, or forum post: type, category, topic, slowmode, position. For forums also tags and defaults; for posts their applied tags and pinned/locked/archived state.",
  input: { channel_id: id("Channel") },
  kind: "read",
  async run({ channel_id }, { guards, channels, access }) {
    const channel = await guards.fetchAllowedChannel(channel_id);
    await access.require(await guards.assertChannel(channel_id), channel_id, P.ViewChannel, "see that channel");
    if (isThread(channel) && channel.applied_tags?.length && channel.parent_id) {
      const parent = await channels.fetch(channel.parent_id);
      if (isForum(parent)) return formatChannel(channel, tagNameMap(parent));
    }
    return formatChannel(channel);
  },
});

export const createChannel = defineTool({
  name: "create_channel",
  title: "Create channel",
  description:
    "Create a channel or category in a server. To put a channel in a category, pass the category's ID as parent_id.",
  input: {
    guild_id: id("Server (guild)"),
    name,
    type: creatableType.default("text").describe("Channel type (default text)"),
    parent_id: id("Category").optional().describe("Category to place the channel in"),
    topic: topic.optional(),
    nsfw: z.boolean().optional(),
    slowmode_seconds: slowmode.optional(),
    position: z.number().int().min(0).optional().describe("Sort position (0 = top)"),
    reason,
  },
  kind: "write",
  async run(args, { rest, guards, channels, access }) {
    guards.assertGuild(args.guild_id);
    if (args.type === "category" && args.parent_id) {
      throw new ToolError("A category cannot have a parent_id.");
    }
    await access.require(args.guild_id, args.parent_id ?? null, P.ManageChannels, "create channels");
    const body: RESTPostAPIGuildChannelJSONBody = {
      name: args.name,
      type: CREATABLE_TYPES[args.type],
      ...(args.parent_id && { parent_id: args.parent_id }),
      ...(args.topic !== undefined && { topic: args.topic }),
      ...(args.nsfw !== undefined && { nsfw: args.nsfw }),
      ...(args.slowmode_seconds !== undefined && { rate_limit_per_user: args.slowmode_seconds }),
      ...(args.position !== undefined && { position: args.position }),
    } as RESTPostAPIGuildChannelJSONBody;
    const created = (await rest.post(Routes.guildChannels(args.guild_id), {
      body,
      reason: auditReason(args.reason),
    })) as APIChannel;
    channels.remember(created);
    return `Created ${typeName(created.type)} channel.\n${formatChannel(created)}`;
  },
});

export const editChannel = defineTool({
  name: "edit_channel",
  title: "Edit channel",
  description:
    "Change a channel's name, topic, category, position, nsfw flag, or slowmode. Pass parent_id: null to move it out of its category.",
  input: {
    channel_id: id("Channel"),
    name: name.optional(),
    topic: topic.nullable().optional().describe("New topic; null clears it"),
    parent_id: id("Category").nullable().optional().describe("New category; null removes it from its category"),
    position: z.number().int().min(0).optional(),
    nsfw: z.boolean().optional(),
    slowmode_seconds: slowmode.optional(),
    reason,
  },
  kind: "write",
  async run(args, { rest, guards, channels, access }) {
    const guildId = await guards.assertChannel(args.channel_id);
    await access.require(guildId, args.channel_id, P.ManageChannels, "edit that channel");
    if (args.parent_id) await access.require(guildId, args.parent_id, P.ManageChannels, "move channels into that category");
    const body: RESTPatchAPIChannelJSONBody = {
      ...(args.name !== undefined && { name: args.name }),
      ...(args.topic !== undefined && { topic: args.topic }),
      ...(args.parent_id !== undefined && { parent_id: args.parent_id }),
      ...(args.position !== undefined && { position: args.position }),
      ...(args.nsfw !== undefined && { nsfw: args.nsfw }),
      ...(args.slowmode_seconds !== undefined && { rate_limit_per_user: args.slowmode_seconds }),
    };
    if (Object.keys(body).length === 0) throw new ToolError("Nothing to change: pass at least one field.");
    const updated = (await rest.patch(Routes.channel(snowflake(args.channel_id, "channel_id")), {
      body,
      reason: auditReason(args.reason),
    })) as APIChannel;
    channels.remember(updated);
    return `Updated channel.\n${formatChannel(updated)}`;
  },
});

export const deleteChannel = defineTool({
  name: "delete_channel",
  title: "Delete channel",
  description:
    "Permanently delete a channel, category, or thread and all its messages. Cannot be undone. Deleting a category leaves its channels uncategorized. Requires confirm: true.",
  input: { channel_id: id("Channel"), confirm, reason },
  kind: "destructive",
  async run({ channel_id, confirm, reason }, { rest, guards, channels, access }) {
    const channel = await guards.fetchAllowedChannel(channel_id);
    const needed = isThread(channel) ? P.ManageThreads : P.ManageChannels;
    await access.require(await guards.assertChannel(channel_id), channel_id, needed, "delete that channel");
    const label = `#${"name" in channel ? channel.name : channel_id} (${typeName(channel.type)}, id ${channel_id})`;
    assertConfirmed(confirm, `delete ${label}`);
    await rest.delete(Routes.channel(channel_id), { reason: auditReason(reason) });
    channels.forget(channel_id);
    const note = channel.type === ChannelType.GuildCategory ? " Its channels are now uncategorized." : "";
    return `Deleted ${label}.${note}`;
  },
});
