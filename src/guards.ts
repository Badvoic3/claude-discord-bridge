import { AllowedMentionsTypes, type APIAllowedMentions, type APIChannel } from "discord-api-types/v10";
import type { Config } from "./config.js";
import { type ChannelCache, snowflake, ToolError } from "./discord.js";

export class Guards {
  constructor(
    private config: Config,
    private channels: ChannelCache,
  ) {}

  isGuildAllowed(guildId: string): boolean {
    return this.config.allowedGuilds === "all" || this.config.allowedGuilds.has(guildId);
  }

  assertGuild(guildId: string): string {
    snowflake(guildId, "guild_id");
    if (!this.isGuildAllowed(guildId)) {
      throw new ToolError(
        `Guild ${guildId} is not in DISCORD_ALLOWED_GUILDS. The bot will not act there.`,
      );
    }
    return guildId;
  }

  /** Fetch a channel (always fresh) and check its guild is allowed. */
  async fetchAllowedChannel(channelId: string): Promise<APIChannel> {
    const channel = await this.channels.fetch(channelId);
    const guildId = "guild_id" in channel ? channel.guild_id : undefined;
    if (!guildId) {
      throw new ToolError(`Channel ${channelId} is not in a guild (DMs are not supported).`);
    }
    this.assertGuild(guildId);
    return channel;
  }

  /** Resolve the channel's guild (cached) and check it is allowed. DMs are refused. */
  async assertChannel(channelId: string): Promise<string> {
    snowflake(channelId, "channel_id");
    const guildId = await this.channels.guildIdOf(channelId);
    if (!guildId) {
      throw new ToolError(`Channel ${channelId} is not in a guild (DMs are not supported).`);
    }
    this.assertGuild(guildId);
    return guildId;
  }
}

/** Destructive tools take `confirm: true`; anything else is refused. */
export function assertConfirmed(confirm: boolean | undefined, action: string): void {
  if (confirm !== true) {
    throw new ToolError(
      `Refusing to ${action} without confirm: true. Make sure the user wants this, then call again with confirm: true.`,
    );
  }
}

export type MentionMode = "none" | "users" | "users_and_roles";

/** @everyone/@here are never pinged. */
export function allowedMentions(mode: MentionMode, replyPing: boolean): APIAllowedMentions {
  const parse =
    mode === "users"
      ? [AllowedMentionsTypes.User]
      : mode === "users_and_roles"
        ? [AllowedMentionsTypes.User, AllowedMentionsTypes.Role]
        : [];
  return { parse, replied_user: replyPing };
}
