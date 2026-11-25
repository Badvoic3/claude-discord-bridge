import { type APIRole, PermissionFlagsBits as P, Routes } from "discord-api-types/v10";
import * as z from "zod";
import { auditReason, ToolError } from "../discord.js";
import { assertConfirmed } from "../guards.js";
import { confirm, defineTool, id, permissionBits, permissionNames, reason, type ToolContext } from "./define.js";

export const listRoles = defineTool({
  name: "list_roles",
  title: "List roles",
  description: "List a server's roles, highest first, with their positions.",
  input: { guild_id: id("Guild") },
  kind: "read",
  async run({ guild_id }, { rest, guards }) {
    guards.assertGuild(guild_id);
    const roles = (await rest.get(Routes.guildRoles(guild_id))) as APIRole[];
    return roles
      .sort((a, b) => b.position - a.position)
      .map((r) => {
        const flags = [r.managed && "managed by an integration", r.hoist && "shown separately", r.mentionable && "mentionable"].filter(Boolean);
        const color = r.color ? ` #${r.color.toString(16).padStart(6, "0")}` : "";
        return `- ${r.id === guild_id ? "@everyone" : `@${r.name}`} (id ${r.id}) position ${r.position}${color}${flags.length ? ` [${flags.join(", ")}]` : ""}`;
      })
      .join("\n");
  },
});

async function assignableRole(guildId: string, roleId: string, ctx: ToolContext, action: string): Promise<APIRole> {
  ctx.guards.assertGuild(guildId);
  await ctx.access.require(guildId, null, P.ManageRoles, action);
  const role = ((await ctx.rest.get(Routes.guildRoles(guildId))) as APIRole[]).find((r) => r.id === roleId);
  if (!role) throw new ToolError(`No role ${roleId} in this server. Use list_roles.`);
  if (role.id === guildId) throw new ToolError("Everyone has @everyone; it can't be given or taken.");
  if (role.managed) throw new ToolError(`@${role.name} is managed by an integration and can't be assigned by hand.`);
  await ctx.access.requireAbove(guildId, role.position, action);
  return role;
}

export const addRole = defineTool({
  name: "add_role",
  title: "Add role to member",
  description: "Give a server member a role. The bot's highest role must be above it.",
  input: { guild_id: id("Guild"), user_id: id("User"), role_id: id("Role"), reason },
  kind: "write",
  async run({ guild_id, user_id, role_id, reason }, ctx) {
    const role = await assignableRole(guild_id, role_id, ctx, "give that role");
    await ctx.rest.put(Routes.guildMemberRole(guild_id, user_id, role_id), { reason: auditReason(reason) });
    return `Gave @${role.name} to <@${user_id}>.`;
  },
});

export const removeRole = defineTool({
  name: "remove_role",
  title: "Remove role from member",
  description: "Take a role away from a server member. The bot's highest role must be above it.",
  input: { guild_id: id("Guild"), user_id: id("User"), role_id: id("Role"), reason },
  kind: "write",
  async run({ guild_id, user_id, role_id, reason }, ctx) {
    const role = await assignableRole(guild_id, role_id, ctx, "remove that role");
    await ctx.rest.delete(Routes.guildMemberRole(guild_id, user_id, role_id), { reason: auditReason(reason) });
    return `Removed @${role.name} from <@${user_id}>.`;
  },
});

const roleFields = {
  name: z.string().min(1).max(100).optional(),
  color: z.number().int().min(0).max(0xffffff).optional().describe("RGB as an integer, e.g. 0xE91E63 = 15277667; 0 = no color"),
  hoist: z.boolean().optional().describe("Show members with this role separately in the member list"),
  mentionable: z.boolean().optional(),
  permissions: permissionNames.optional().describe("The role's full permission list, e.g. [\"SendMessages\", \"ManageMessages\"]. Replaces the current list."),
};

function roleBody(args: { name?: string; color?: number; hoist?: boolean; mentionable?: boolean; permissions?: Parameters<typeof permissionBits>[0] }) {
  return {
    ...(args.name !== undefined && { name: args.name }),
    ...(args.color !== undefined && { color: args.color }),
    ...(args.hoist !== undefined && { hoist: args.hoist }),
    ...(args.mentionable !== undefined && { mentionable: args.mentionable }),
    ...(args.permissions !== undefined && { permissions: String(permissionBits(args.permissions)) }),
  };
}

async function findRole(guildId: string, roleId: string, ctx: ToolContext): Promise<APIRole> {
  const role = ((await ctx.rest.get(Routes.guildRoles(guildId))) as APIRole[]).find((r) => r.id === roleId);
  if (!role) throw new ToolError(`No role ${roleId} in this server. Use list_roles.`);
  return role;
}

export const createRole = defineTool({
  name: "create_role",
  title: "Create role",
  description: "Create a role. It starts at the bottom of the role list; use edit_role with position to move it.",
  input: { guild_id: id("Guild"), ...roleFields, name: z.string().min(1).max(100), reason },
  kind: "write",
  async run(args, ctx) {
    ctx.guards.assertGuild(args.guild_id);
    // Like Discord itself: nobody can hand out permissions they don't have.
    await ctx.access.require(args.guild_id, null, P.ManageRoles | permissionBits(args.permissions), "create a role with those permissions");
    const role = (await ctx.rest.post(Routes.guildRoles(args.guild_id), { body: roleBody(args), reason: auditReason(args.reason) })) as APIRole;
    return `Created role @${role.name} (id ${role.id}).`;
  },
});

export const editRole = defineTool({
  name: "edit_role",
  title: "Edit role",
  description: "Rename, recolor, change permissions, or move a role. position: higher numbers are higher in the list.",
  input: { guild_id: id("Guild"), role_id: id("Role"), ...roleFields, position: z.number().int().min(1).max(250).optional(), reason },
  kind: "write",
  async run(args, ctx) {
    ctx.guards.assertGuild(args.guild_id);
    await ctx.access.require(args.guild_id, null, P.ManageRoles | permissionBits(args.permissions), "edit roles with those permissions");
    const role = await findRole(args.guild_id, args.role_id, ctx);
    if (role.id === args.guild_id && (args.name || args.position)) throw new ToolError("@everyone can't be renamed or moved.");
    await ctx.access.requireAbove(args.guild_id, Math.max(role.position, args.position ?? 0), "edit that role");
    const body = roleBody(args);
    if (Object.keys(body).length === 0 && args.position === undefined) throw new ToolError("Nothing to change.");
    let updated = role;
    if (Object.keys(body).length) {
      updated = (await ctx.rest.patch(Routes.guildRole(args.guild_id, args.role_id), { body, reason: auditReason(args.reason) })) as APIRole;
    }
    if (args.position !== undefined) {
      await ctx.rest.patch(Routes.guildRoles(args.guild_id), {
        body: [{ id: args.role_id, position: args.position }],
        reason: auditReason(args.reason),
      });
    }
    return `Updated role @${updated.name} (id ${updated.id})${args.position !== undefined ? `, moved to position ${args.position}` : ""}.`;
  },
});

export const deleteRole = defineTool({
  name: "delete_role",
  title: "Delete role",
  description: "Permanently delete a role; everyone loses it. Requires confirm: true.",
  input: { guild_id: id("Guild"), role_id: id("Role"), confirm, reason },
  kind: "destructive",
  async run({ guild_id, role_id, confirm, reason }, ctx) {
    ctx.guards.assertGuild(guild_id);
    await ctx.access.require(guild_id, null, P.ManageRoles, "delete roles");
    const role = await findRole(guild_id, role_id, ctx);
    if (role.id === guild_id) throw new ToolError("@everyone can't be deleted.");
    if (role.managed) throw new ToolError(`@${role.name} belongs to an integration; remove the integration instead.`);
    await ctx.access.requireAbove(guild_id, role.position, "delete that role");
    assertConfirmed(confirm, `delete role @${role.name}`);
    await ctx.rest.delete(Routes.guildRole(guild_id, role_id), { reason: auditReason(reason) });
    return `Deleted role @${role.name}.`;
  },
});
