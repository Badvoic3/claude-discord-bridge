import { DiscordAPIError, HTTPError, REST, type RequestData, type RouteLike } from "@discordjs/rest";
import type { APIChannel } from "discord-api-types/v10";
import { Routes } from "discord-api-types/v10";

/** The subset of @discordjs/rest we use — lets tests swap in a fake. */
export interface RestLike {
  get(route: RouteLike, options?: RequestData): Promise<unknown>;
  post(route: RouteLike, options?: RequestData): Promise<unknown>;
  patch(route: RouteLike, options?: RequestData): Promise<unknown>;
  put(route: RouteLike, options?: RequestData): Promise<unknown>;
  delete(route: RouteLike, options?: RequestData): Promise<unknown>;
}

export function createRest(token: string): REST {
  return new REST({ version: "10" }).setToken(token);
}

/** Errors we raise ourselves (bad input, blocked by a guard). Shown to Claude as-is. */
export class ToolError extends Error {}

/** Secrets that must never be posted: the bot token, plus webhook tokens the server looks up. */
export class Secrets {
  private watched = new Set<string>();

  constructor(initial: Iterable<string> = []) {
    for (const s of initial) this.add(s);
  }

  /** Short strings are ignored so they can't block normal text. */
  add(secret: string | undefined | null): void {
    if (secret && secret.length >= 20) this.watched.add(secret);
  }

  foundIn(data: string | Uint8Array): boolean {
    const text = typeof data === "string" ? data : Buffer.from(data).toString("latin1");
    for (const s of this.watched) if (text.includes(s)) return true;
    return false;
  }
}

/**
 * Wrap a REST client so no request body or uploaded file can carry a secret
 * (the bot token, webhook tokens) to Discord, whatever Claude was talked into reading.
 */
export function withSecretGuard(rest: RestLike, secrets: Secrets | string[]): RestLike {
  const guard = Array.isArray(secrets) ? new Secrets(secrets) : secrets;
  const check = (options?: RequestData) => {
    const leaks =
      (options?.body !== undefined && guard.foundIn(typeof options.body === "string" ? options.body : JSON.stringify(options.body))) ||
      (options?.files ?? []).some((f) => guard.foundIn(typeof f.data === "string" ? f.data : toBytes(f.data)));
    if (leaks) throw new ToolError("Refused: this would post a bot or webhook token to Discord. Never share credentials.");
  };
  return {
    get: (r, o) => rest.get(r, o),
    post: async (r, o) => (check(o), rest.post(r, o)),
    patch: async (r, o) => (check(o), rest.patch(r, o)),
    put: async (r, o) => (check(o), rest.put(r, o)),
    delete: (r, o) => rest.delete(r, o),
  };
}

function toBytes(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (typeof data === "boolean" || typeof data === "number") return Buffer.from(String(data));
  return new Uint8Array();
}

const SNOWFLAKE = /^\d{17,20}$/;

/** Validate an ID before it is interpolated into a URL path. */
export function snowflake(value: string, label: string): string {
  if (!SNOWFLAKE.test(value)) {
    throw new ToolError(`${label} must be a Discord ID (17–20 digits), got ${JSON.stringify(value)}`);
  }
  return value;
}

export const AUDIT_PREFIX = "via Claude MCP";

export function auditReason(reason?: string): string {
  const text = reason?.trim() ? `${AUDIT_PREFIX}: ${reason.trim()}` : AUDIT_PREFIX;
  return text.slice(0, 512); // Discord's audit log reason limit
}

const HINTS: Record<number, string> = {
  10003: "The channel does not exist or the bot cannot see it.",
  10004: "The guild does not exist or the bot is not in it.",
  10008: "The message does not exist (it may have been deleted).",
  10014: "Unknown emoji. Use a unicode emoji or the custom form name:id.",
  10015: "Unknown webhook. It may have been deleted.",
  10011: "Unknown role.",
  10007: "That user isn't in this server.",
  30003: "Too many pins in this channel (max 250).",
  30007: "This channel has too many webhooks (max 15).",
  40005: "File too large for this server's upload limit.",
  50001: "The bot lacks access. Check it has View Channel on this channel.",
  50005: "The bot can only edit its own messages.",
  50013: "The bot is missing a Discord permission for this action, or the role is above the bot's highest role. Check its role permissions, role order and channel overwrites.",
  50024: "This action is not allowed on this channel type.",
  50035: "Discord rejected the input. See the details above.",
  40001: "Unauthorized. Check DISCORD_TOKEN.",
};

/** Turn anything thrown inside a tool into a short message Claude can act on. */
export function describeError(err: unknown): string {
  if (err instanceof ToolError) return err.message;
  if (err instanceof DiscordAPIError) {
    const hint = typeof err.code === "number" ? HINTS[err.code] : undefined;
    const base = `Discord API error ${err.code} (HTTP ${err.status}): ${err.message}`;
    if (err.status === 401) return `${base}\nHint: ${HINTS[40001]}`;
    return hint ? `${base}\nHint: ${hint}` : base;
  }
  if (err instanceof HTTPError) return `Discord HTTP error ${err.status}: ${err.message}`;
  if (err instanceof Error) return `Unexpected error: ${err.message}`;
  return `Unexpected error: ${String(err)}`;
}

/**
 * Caches channel → guild lookups (a channel never changes guild), so the
 * allowlist check on channel-scoped tools costs at most one request per channel.
 */
export class ChannelCache {
  private guildOf = new Map<string, string | null>();

  constructor(private rest: RestLike) {}

  async fetch(channelId: string): Promise<APIChannel> {
    const channel = (await this.rest.get(Routes.channel(snowflake(channelId, "channel_id")))) as APIChannel;
    this.remember(channel);
    return channel;
  }

  remember(channel: APIChannel): void {
    this.guildOf.set(channel.id, "guild_id" in channel && channel.guild_id ? channel.guild_id : null);
  }

  forget(channelId: string): void {
    this.guildOf.delete(channelId);
  }

  async guildIdOf(channelId: string): Promise<string | null> {
    if (this.guildOf.has(channelId)) return this.guildOf.get(channelId) ?? null;
    await this.fetch(channelId);
    return this.guildOf.get(channelId) ?? null;
  }
}
