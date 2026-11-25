import { type APIBan, type APIGuildMember, type APIRole, PermissionFlagsBits as P, Routes } from "discord-api-types/v10";
import * as z from "zod";
import { auditReason, ToolError } from "../discord.js";
import { assertConfirmed } from "../guards.js";
import { confirm, defineTool, id, reason, type ToolContext } from "./define.js";

const MAX_TIMEOUT_MIN = 28 * 24 * 60;

async function roleNames(guildId: string, ctx: ToolContext): Promise<Map<string, string>> {
  const roles = (await ctx.rest.get(Routes.guildRoles(guildId))) as APIRole[];
  return new Map(roles.map((r) => [r.id, r.name]));
}

function formatMember(m: APIGuildMember, names?: Map<string, string>): string {
  const u = m.user;
  const parts = [`${m.nick ?? u.global_name ?? u.username} (@${u.username}, id ${u.id})${u.bot ? " [bot]" : ""}`];
  if (m.roles.length) parts.push(`roles: ${m.roles.map((r) => (names ? `@${names.get(r) ?? r}` : r)).join(", ")}`);
  if (m.joined_at) parts.push(`joined ${m.joined_at.slice(0, 10)}`);
  if (m.communication_disabled_until && Date.parse(m.communication_disabled_until) > Date.now()) {
    parts.push(`timed out until ${m.communication_disabled_until}`);
  }
  return parts.join("; ");
}

const MEMBERS_INTENT_HINT =
  "Listing members needs Server Members Intent: Developer Portal → Bot → Privileged Gateway Intents. search_members and get_member work without it.";

export const getMember = defineTool({
  name: "get_member",
  title: "Get member",
  description: "Look up one server member: nickname, roles, join date, timeout.",
  input: { guild_id: id("Guild"), user_id: id("User") },
  kind: "read",
  async run({ guild_id, user_id }, ctx) {
    ctx.guards.assertGuild(guild_id);
    const member = (await ctx.rest.get(Routes.guildMember(guild_id, user_id))) as APIGuildMember;
    return formatMember(member, await roleNames(guild_id, ctx));
  },
});

export const searchMembers = defineTool({
  name: "search_members",
  title: "Search members",
  description: "Find server members whose username or nickname starts with some text.",
  input: {
    guild_id: id("Guild"),
    query: z.string().min(1).max(100),
    limit: z.number().int().min(1).max(100).default(20),
  },
  kind: "read",
  async run({ guild_id, query, limit }, ctx) {
    ctx.guards.assertGuild(guild_id);
    const found = (await ctx.rest.get(Routes.guildMembersSearch(guild_id), {
      query: new URLSearchParams({ query, limit: String(limit) }),
    })) as APIGuildMember[];
    if (found.length === 0) return `No members match ${JSON.stringify(query)}.`;
    const names = await roleNames(guild_id, ctx);
    return found.map((m) => `- ${formatMember(m, names)}`).join("\n");
  },
});

export const listMembers = defineTool({
  name: "list_members",
  title: "List members",
  description: `List server members in ID order, up to 1000 per page; use after to page. ${MEMBERS_INTENT_HINT}`,
  input: {
    guild_id: id("Guild"),
    limit: z.number().int().min(1).max(1000).default(100),
    after: id("User").optional().describe("Only members with a higher user ID (for paging)"),
  },
  kind: "read",
  async run({ guild_id, limit, after }, ctx) {
    ctx.guards.assertGuild(guild_id);
    const query = new URLSearchParams({ limit: String(limit) });
    if (after) query.set("after", after);
    let list: APIGuildMember[];
    try {
      list = (await ctx.rest.get(Routes.guildMembers(guild_id), { query })) as APIGuildMember[];
    } catch (err) {
      if ((err as { status?: number }).status === 403) throw new ToolError(MEMBERS_INTENT_HINT);
      throw err;
    }
    if (list.length === 0) return "No members.";
    const names = await roleNames(guild_id, ctx);
    const lines = list.map((m) => `- ${formatMember(m, names)}`);
    if (list.length === limit) lines.push(`(more: pass after=${list.at(-1)!.user.id})`);
    return lines.join("\n");
  },
});

export const setNickname = defineTool({
  name: "set_nickname",
  title: "Set nickname",
  description: "Change a member's nickname in a server, or the bot's own (user_id = the bot). Empty or null clears it.",
  input: {
    guild_id: id("Guild"),
    user_id: id("User"),
    nickname: z.string().max(32).nullable().describe("New nickname; null or empty clears it"),
    reason,
  },
  kind: "write",
  async run({ guild_id, user_id, nickname, reason }, ctx) {
    ctx.guards.assertGuild(guild_id);
    const actor = ctx.access.actor;
    if (actor.kind === "member" && actor.id === user_id) {
      await ctx.access.require(guild_id, null, P.ChangeNickname, "change their own nickname");
    } else {
      await ctx.access.require(guild_id, null, P.ManageNicknames, "change nicknames");
      await ctx.access.requireOutranks(guild_id, user_id, "change that nickname");
    }
    const me = (await ctx.rest.get(Routes.user())) as { id: string };
    // Routes.guildMember would URL-encode "@me"; the bot's own member route needs it literal.
    const route = user_id === me.id ? (`/guilds/${guild_id}/members/@me` as const) : Routes.guildMember(guild_id, user_id);
    await ctx.rest.patch(route, { body: { nick: nickname || null }, reason: auditReason(reason) });
    return nickname ? `Set <@${user_id}>'s nickname to ${JSON.stringify(nickname)}.` : `Cleared <@${user_id}>'s nickname.`;
  },
});

export const timeoutMember = defineTool({
  name: "timeout_member",
  title: "Time out member",
  description: "Stop a member from chatting, reacting, and joining voice for a while (up to 28 days). minutes: 0 lifts a timeout.",
  input: {
    guild_id: id("Guild"),
    user_id: id("User"),
    minutes: z.number().int().min(0).max(MAX_TIMEOUT_MIN).describe("How long; 0 removes the timeout"),
    reason,
  },
  kind: "write",
  async run({ guild_id, user_id, minutes, reason }, ctx) {
    ctx.guards.assertGuild(guild_id);
    await ctx.access.require(guild_id, null, P.ModerateMembers, "time people out");
    await ctx.access.requireOutranks(guild_id, user_id, "time that person out");
    const until = minutes === 0 ? null : new Date(Date.now() + minutes * 60_000).toISOString();
    await ctx.rest.patch(Routes.guildMember(guild_id, user_id), {
      body: { communication_disabled_until: until },
      reason: auditReason(reason),
    });
    return until ? `Timed out <@${user_id}> until ${until}.` : `Lifted <@${user_id}>'s timeout.`;
  },
});

export const kickMember = defineTool({
  name: "kick_member",
  title: "Kick member",
  description: "Remove a member from the server. They can rejoin with an invite. Requires confirm: true.",
  input: { guild_id: id("Guild"), user_id: id("User"), confirm, reason },
  kind: "destructive",
  async run({ guild_id, user_id, confirm, reason }, ctx) {
    ctx.guards.assertGuild(guild_id);
    await ctx.access.require(guild_id, null, P.KickMembers, "kick people");
    await ctx.access.requireOutranks(guild_id, user_id, "kick that person");
    assertConfirmed(confirm, `kick <@${user_id}>`);
    await ctx.rest.delete(Routes.guildMember(guild_id, user_id), { reason: auditReason(reason) });
    return `Kicked <@${user_id}>.`;
  },
});

export const banMember = defineTool({
  name: "ban_member",
  title: "Ban member",
  description:
    "Ban someone from the server (works even if they're not in it). Optionally delete their recent messages. Requires confirm: true.",
  input: {
    guild_id: id("Guild"),
    user_id: id("User"),
    delete_message_hours: z.number().int().min(0).max(168).default(0).describe("Delete their messages from the last N hours (max 168 = 7 days)"),
    confirm,
    reason,
  },
  kind: "destructive",
  async run({ guild_id, user_id, delete_message_hours, confirm, reason }, ctx) {
    ctx.guards.assertGuild(guild_id);
    await ctx.access.require(guild_id, null, P.BanMembers, "ban people");
    await ctx.access.requireOutranks(guild_id, user_id, "ban that person");
    assertConfirmed(confirm, `ban <@${user_id}>`);
    await ctx.rest.put(Routes.guildBan(guild_id, user_id), {
      body: { delete_message_seconds: delete_message_hours * 3600 },
      reason: auditReason(reason),
    });
    return `Banned <@${user_id}>${delete_message_hours ? ` and deleted their last ${delete_message_hours}h of messages` : ""}.`;
  },
});

export const unbanMember = defineTool({
  name: "unban_member",
  title: "Unban member",
  description: "Lift a ban so the person can rejoin.",
  input: { guild_id: id("Guild"), user_id: id("User"), reason },
  kind: "write",
  async run({ guild_id, user_id, reason }, ctx) {
    ctx.guards.assertGuild(guild_id);
    await ctx.access.require(guild_id, null, P.BanMembers, "unban people");
    await ctx.rest.delete(Routes.guildBan(guild_id, user_id), { reason: auditReason(reason) });
    return `Unbanned <@${user_id}>.`;
  },
});

export const listBans = defineTool({
  name: "list_bans",
  title: "List bans",
  description: "List banned users and the reasons given.",
  input: { guild_id: id("Guild"), limit: z.number().int().min(1).max(1000).default(100) },
  kind: "read",
  async run({ guild_id, limit }, ctx) {
    ctx.guards.assertGuild(guild_id);
    await ctx.access.require(guild_id, null, P.BanMembers, "see the ban list");
    const bans = (await ctx.rest.get(Routes.guildBans(guild_id), { query: new URLSearchParams({ limit: String(limit) }) })) as APIBan[];
    if (bans.length === 0) return "No bans.";
    return bans.map((b) => `- ${b.user.username} (id ${b.user.id})${b.reason ? `: ${JSON.stringify(b.reason)}` : ""}`).join("\n");
  },
});
