import {
  type APIChannel,
  type APIGuild,
  type APIGuildMember,
  type APIOverwrite,
  ChannelType,
  PermissionFlagsBits,
  Routes,
} from "discord-api-types/v10";
import type { ChannelCache, RestLike } from "../discord.js";

export const ALL_PERMISSIONS = (1n << 64n) - 1n;
const P = PermissionFlagsBits;

/** Names as Discord's UI shows them, for every permission flag. */
const UI_NAMES: Partial<Record<keyof typeof P, string>> = {
  SendPolls: "Create Polls",
  ModerateMembers: "Timeout Members",
  ManageGuild: "Manage Server",
  ManageGuildExpressions: "Manage Expressions",
  CreateGuildExpressions: "Create Expressions",
  CreateInstantInvite: "Create Invite",
  ViewGuildInsights: "View Server Insights",
};

export const PERMISSION_NAMES: [bigint, string][] = (Object.entries(P) as [keyof typeof P, bigint][]).map(([key, bit]) => [
  bit,
  UI_NAMES[key] ?? key.replace(/([a-z])([A-Z])/g, "$1 $2"),
]);

export function describePermissions(bits: bigint): string {
  return PERMISSION_NAMES.filter(([b]) => (bits & b) === b).map(([, n]) => n).join(", ");
}

const THREAD_TYPES = new Set([ChannelType.PublicThread, ChannelType.PrivateThread, ChannelType.AnnouncementThread]);

/** Discord's documented permission algorithm (base role permissions, then channel overwrites). */
export function computeBasePermissions(guild: Pick<APIGuild, "id" | "owner_id" | "roles">, memberId: string, memberRoles: string[]): bigint {
  if (guild.owner_id === memberId) return ALL_PERMISSIONS;
  const roles = new Map(guild.roles.map((r) => [r.id, BigInt(r.permissions)]));
  let perms = roles.get(guild.id) ?? 0n; // @everyone role has the guild's ID
  for (const id of memberRoles) perms |= roles.get(id) ?? 0n;
  if ((perms & P.Administrator) === P.Administrator) return ALL_PERMISSIONS;
  return perms;
}

export function applyOverwrites(
  base: bigint,
  guildId: string,
  memberId: string,
  memberRoles: string[],
  overwrites: APIOverwrite[],
): bigint {
  if (base === ALL_PERMISSIONS) return base;
  let perms = base;
  const everyone = overwrites.find((o) => o.id === guildId);
  if (everyone) perms = (perms & ~BigInt(everyone.deny)) | BigInt(everyone.allow);
  let allow = 0n;
  let deny = 0n;
  for (const o of overwrites) {
    if (o.type === 0 && memberRoles.includes(o.id)) {
      allow |= BigInt(o.allow);
      deny |= BigInt(o.deny);
    }
  }
  perms = (perms & ~deny) | allow;
  const own = overwrites.find((o) => o.type === 1 && o.id === memberId);
  if (own) perms = (perms & ~BigInt(own.deny)) | BigInt(own.allow);
  // Without View Channel, no other channel permission applies.
  if ((perms & P.ViewChannel) === 0n) return 0n;
  return perms;
}

interface Cached<T> {
  value: T;
  at: number;
}

/**
 * Resolves a Discord user's effective permissions in a guild or channel, so
 * members can only make Claude do what they could do themselves.
 */
export class PermissionResolver {
  private guilds = new Map<string, Cached<APIGuild>>();
  private members = new Map<string, Cached<APIGuildMember | null>>();

  constructor(
    private rest: RestLike,
    private channels: ChannelCache,
    private ttlMs = 60_000,
    private now = () => Date.now(),
  ) {}

  private fresh<T>(entry: Cached<T> | undefined): entry is Cached<T> {
    return entry !== undefined && this.now() - entry.at < this.ttlMs;
  }

  private async guild(guildId: string): Promise<APIGuild> {
    const hit = this.guilds.get(guildId);
    if (this.fresh(hit)) return hit.value;
    const value = (await this.rest.get(Routes.guild(guildId))) as APIGuild;
    this.guilds.set(guildId, { value, at: this.now() });
    return value;
  }

  /** null when the user isn't in the guild. */
  private async member(guildId: string, userId: string): Promise<APIGuildMember | null> {
    const key = `${guildId}:${userId}`;
    const hit = this.members.get(key);
    if (this.fresh(hit)) return hit.value;
    let value: APIGuildMember | null;
    try {
      value = (await this.rest.get(Routes.guildMember(guildId, userId))) as APIGuildMember;
    } catch {
      value = null;
    }
    this.members.set(key, { value, at: this.now() });
    return value;
  }

  /** Like permissions(), for a channel object already in hand (saves a fetch per channel when filtering lists). */
  async permissionsWithOverwrites(userId: string, guildId: string, overwrites: APIOverwrite[]): Promise<bigint> {
    const [guild, member] = await Promise.all([this.guild(guildId), this.member(guildId, userId)]);
    if (!member) return 0n;
    return applyOverwrites(computeBasePermissions(guild, userId, member.roles), guildId, userId, member.roles, overwrites);
  }

  /** Position of the user's highest role; Infinity for the guild owner, -1 if not in the guild. */
  async topRolePosition(userId: string, guildId: string): Promise<number> {
    const [guild, member] = await Promise.all([this.guild(guildId), this.member(guildId, userId)]);
    if (!member) return -1;
    if (guild.owner_id === userId) return Number.POSITIVE_INFINITY;
    const positions = new Map(guild.roles.map((r) => [r.id, r.position]));
    return Math.max(0, ...member.roles.map((id) => positions.get(id) ?? 0));
  }

  /** Effective permissions; channelId null means guild-level. 0n if not in the guild. */
  async permissions(userId: string, guildId: string, channelId: string | null): Promise<bigint> {
    const [guild, member] = await Promise.all([this.guild(guildId), this.member(guildId, userId)]);
    if (!member) return 0n;
    const base = computeBasePermissions(guild, userId, member.roles);
    if (!channelId) return base;

    let channel: APIChannel = await this.channels.fetch(channelId);
    // Threads inherit their parent channel's overwrites.
    if (THREAD_TYPES.has(channel.type) && "parent_id" in channel && channel.parent_id) {
      channel = await this.channels.fetch(channel.parent_id);
    }
    const overwrites = "permission_overwrites" in channel ? (channel.permission_overwrites ?? []) : [];
    return applyOverwrites(base, guildId, userId, member.roles, overwrites);
  }
}
