import {
  type APIChannel,
  ChannelFlags,
  ChannelType,
  PermissionFlagsBits as P,
  type RESTPostAPIChannelThreadsJSONBody,
  type RESTPostAPIGuildForumThreadsJSONBody,
  Routes,
} from "discord-api-types/v10";
import * as z from "zod";
import { auditReason, ToolError } from "../discord.js";
import { formatChannel } from "../format.js";
import { allowedMentions } from "../guards.js";
import { defineTool, id, reason } from "./define.js";
import { AUTO_ARCHIVE, autoArchive, isForum, resolveTags, tagNameMap } from "./forums.js";

export const createThread = defineTool({
  name: "create_thread",
  title: "Create thread",
  description:
    "Start a thread. In a text/announcement channel: from an existing message (message_id) or standalone. In a forum/media channel: creates a post; `content` is required as its first message and `tags` sets its tags.",
  input: {
    channel_id: id("Parent channel"),
    name: z.string().trim().min(1).max(100).describe("Thread / post title"),
    message_id: id("Message to start the thread from").optional(),
    content: z.string().max(2000).optional().describe("First message (required for forum/media posts)"),
    tags: z
      .array(z.string().trim().min(1).max(32))
      .max(5)
      .optional()
      .describe("Forum/media posts only: tag names or IDs (required if the forum requires a tag)"),
    private: z.boolean().default(false).describe("Private thread (text channels only, standalone only)"),
    auto_archive: autoArchive.default("1d").describe("Archive after this much inactivity"),
    reason,
  },
  kind: "write",
  async run(args, { rest, guards, channels, access }) {
    const parent = await guards.fetchAllowedChannel(args.channel_id);
    const guildId = await guards.assertChannel(args.channel_id);
    const needed = isForum(parent)
      ? P.ViewChannel | P.SendMessages
      : args.private
        ? P.ViewChannel | P.CreatePrivateThreads
        : P.ViewChannel | P.CreatePublicThreads;
    await access.require(guildId, parent.id, needed, isForum(parent) ? "post in that forum" : "create threads there");
    const auto_archive_duration = AUTO_ARCHIVE[args.auto_archive];
    const opts = { reason: auditReason(args.reason) };
    let thread: APIChannel;

    if (isForum(parent)) {
      if (!args.content?.trim()) throw new ToolError("Forum/media posts need `content` for the first message.");
      if (args.message_id) throw new ToolError("message_id is not valid for forum/media posts.");
      const applied_tags = resolveTags(parent, args.tags ?? []);
      if (applied_tags.length === 0 && ((parent.flags ?? 0) & ChannelFlags.RequireTag) !== 0) {
        const names = (parent.available_tags ?? []).map((t) => t.name).join(", ");
        throw new ToolError(`#${parent.name} requires at least one tag. Available: ${names}`);
      }
      const body: RESTPostAPIGuildForumThreadsJSONBody = {
        name: args.name,
        auto_archive_duration,
        message: { content: args.content, allowed_mentions: allowedMentions("none", false) },
        ...(applied_tags.length > 0 && { applied_tags }),
      };
      thread = (await rest.post(Routes.threads(parent.id), { body, ...opts })) as APIChannel;
      channels.remember(thread);
      return `Created forum post.\n${formatChannel(thread, tagNameMap(parent))}`;
    }
    if (args.tags?.length) throw new ToolError("tags only apply to forum/media posts.");

    if (parent.type === ChannelType.GuildText || parent.type === ChannelType.GuildAnnouncement) {
      if (args.message_id) {
        if (args.private) throw new ToolError("Threads started from a message are always public.");
        thread = (await rest.post(Routes.threads(parent.id, args.message_id), {
          body: { name: args.name, auto_archive_duration },
          ...opts,
        })) as APIChannel;
      } else {
        if (args.private && parent.type === ChannelType.GuildAnnouncement) {
          throw new ToolError("Announcement channels do not support private threads.");
        }
        const type =
          parent.type === ChannelType.GuildAnnouncement
            ? ChannelType.AnnouncementThread
            : args.private
              ? ChannelType.PrivateThread
              : ChannelType.PublicThread;
        const body: RESTPostAPIChannelThreadsJSONBody = { name: args.name, auto_archive_duration, type };
        thread = (await rest.post(Routes.threads(parent.id), { body, ...opts })) as APIChannel;
      }
      if (args.content?.trim()) {
        await rest.post(Routes.channelMessages(thread.id), {
          body: { content: args.content, allowed_mentions: allowedMentions("none", false) },
        });
      }
    } else {
      throw new ToolError("Threads can only be created in text, announcement, forum, or media channels.");
    }

    channels.remember(thread);
    return `Created thread.\n${formatChannel(thread)}`;
  },
});
