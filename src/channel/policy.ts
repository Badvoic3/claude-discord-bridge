import { type APIOverwrite, PermissionFlagsBits } from "discord-api-types/v10";
import { ToolError } from "../discord.js";
import type { Access, Actor } from "../tools/define.js";
import type { ChannelBridge } from "./bridge.js";
import { describePermissions, type PermissionResolver } from "./permissions.js";

/**
 * Decides who a Discord tool call is for, from the requested_by argument Claude
 * passes, and what that person may do. Never asks anyone: Discord actions don't
 * touch the host machine, so ambiguity is settled by using the most restrictive
 * permissions instead of a prompt.
 *
 * Claude says who asked; the server can't verify that on its own, so the claim
 * is checked against what it can see:
 * - requested_by must be an owner or member who messaged the bot recently.
 * - A member acts with their own Discord permissions, checked live.
 * - If Claude says an owner asked (or names nobody) while a member has spoken
 *   more recently, the most recent member's permissions apply. That stops a
 *   member from talking Claude into using the owner's rights; the owner only
 *   has to send their request again.
 */
export class ChannelPolicy {
  constructor(
    private bridge: ChannelBridge,
    private resolver: PermissionResolver,
    private windowMs: number,
    private now: () => number = () => Date.now(),
  ) {}

  resolveActor(requestedBy: string | undefined): Actor {
    const window = `${Math.round(this.windowMs / 60000)} minutes`;
    if (requestedBy) {
      const role = this.bridge.access.roleOf(requestedBy);
      if (!role) {
        throw new ToolError(
          `requested_by ${requestedBy} is not an owner or member. Pass the user_id from the <channel> tag of the person who asked, or leave it out if the request came from the terminal.`,
        );
      }
      const seen = this.bridge.lastSeen(requestedBy);
      if (!seen || this.now() - seen.at > this.windowMs) {
        throw new ToolError(`${requestedBy} hasn't messaged the bot in the last ${window}, so I can't act for them.`);
      }
      if (role === "member") return { kind: "member", id: requestedBy, name: seen.name };
      const newer = this.bridge.activeMembers(this.windowMs).find((m) => m.at > seen.at);
      if (newer) return asMember(newer, `${newer.name} (a member) messaged after the owner`);
      return { kind: "owner", id: requestedBy };
    }

    const active = this.bridge.activeMembers(this.windowMs)[0];
    if (active) return asMember(active, `no requested_by was given while ${active.name} (a member) is talking to the bot`);
    return { kind: "local" };
  }

  accessFor(actor: Actor): Access {
    if (actor.kind !== "member") return {
        actor,
        require: async () => {},
        visible: async (_g, list) => list,
        requireAbove: async () => {},
        requireOutranks: async () => {},
      };
    const resolver = this.resolver;
    const bridgeAccess = this.bridge.access;
    return {
      actor,
      async require(guildId, channelId, required, action) {
        const have = await resolver.permissions(actor.id, guildId, channelId);
        const missing = required & ~have;
        if (missing === 0n) return;
        const where = channelId ? `in <#${channelId}>` : "in this server";
        const lacks = `${actor.name} doesn't have ${describePermissions(missing) || "the needed permission"} ${where}`;
        throw new ToolError(
          actor.assumed
            ? `${lacks}, and I used their permissions because ${actor.assumed}. If an owner asked for this, they need to send the request again (after the member's message), then retry with their user_id as requested_by.`
            : `${lacks}, so I can't ${action} for them. Tell them that's why.`,
        );
      },
      async requireAbove(guildId, position, action) {
        if ((await resolver.topRolePosition(actor.id, guildId)) > position) return;
        throw new ToolError(`${actor.name}'s highest role isn't above that role, so I can't ${action} for them. Tell them that's why.`);
      },
      async requireOutranks(guildId, targetId, action) {
        if (bridgeAccess.roleOf(targetId) === "owner") {
          throw new ToolError(`Members can't ${action} for the bot's owner. Tell ${actor.name} that's off limits.`);
        }
        const [mine, theirs] = await Promise.all([resolver.topRolePosition(actor.id, guildId), resolver.topRolePosition(targetId, guildId)]);
        if (theirs === -1 && mine >= 0) return; // not in the server (e.g. banning by ID)
        if (mine > theirs) return;
        throw new ToolError(`${actor.name}'s highest role isn't above that person's, so I can't ${action} for them. Tell them that's why.`);
      },
      async visible(guildId, list) {
        const out = [];
        for (const c of list) {
          const perms = await resolver.permissionsWithOverwrites(actor.id, guildId, (c.permission_overwrites as APIOverwrite[]) ?? []);
          if ((perms & PermissionFlagsBits.ViewChannel) !== 0n) out.push(c);
        }
        return out;
      },
    };
  }
}

function asMember(a: { userId: string; name: string }, why: string): Actor {
  return { kind: "member", id: a.userId, name: a.name, assumed: why };
}
