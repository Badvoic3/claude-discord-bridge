import type { GatewayMessageCreateDispatchData } from "discord-api-types/v10";
import type { AccessStore } from "./access.js";

export type CommandName = "allow" | "remove" | "members" | "talk" | "help";

export interface Command {
  name: CommandName;
  args: string;
}

const COMMANDS: Record<string, CommandName> = {
  allow: "allow",
  add: "allow",
  remove: "remove",
  revoke: "remove",
  members: "members",
  whitelist: "members",
  talk: "talk",
  help: "help",
};

/** Only known commands are intercepted, so "!important …" still reaches Claude. */
export function parseCommand(text: string): Command | null {
  const m = /^!(\w+)\b\s*([\s\S]*)$/.exec(text.trim());
  if (!m) return null;
  const name = COMMANDS[m[1]!.toLowerCase()];
  return name ? { name, args: m[2]!.trim() } : null;
}

export const HELP = [
  "**Bridge commands** (owners only)",
  "`!allow @user …` — let them talk to Claude as a member",
  "`!remove @user …` — take that away",
  "`!members` — list owners, members, and talk channels",
  "`!talk on` / `!talk off` — in a channel: Claude hears every message from owners and members here, no mention needed",
  "",
  "Members can ask Claude to read files and to do Discord things their own Discord permissions allow.",
  "Editing files or running commands on the owner's machine always needs an owner's yes, by DM.",
  "Owners are set in DISCORD_CHANNEL_USERS in .env and can't be added from Discord.",
].join("\n");

interface Ctx {
  access: AccessStore;
  msg: GatewayMessageCreateDispatchData;
  botId: string;
  isDm: boolean;
}

/** Users named in the command: real mentions plus raw IDs, minus the bot itself. */
function targets(ctx: Ctx, args: string): { id: string; username?: string; bot?: boolean }[] {
  const out = new Map<string, { id: string; username?: string; bot?: boolean }>();
  for (const u of ctx.msg.mentions ?? []) {
    if (u.id !== ctx.botId) out.set(u.id, { id: u.id, username: u.username, ...(u.bot && { bot: true }) });
  }
  for (const id of args.match(/\b\d{17,20}\b/g) ?? []) if (id !== ctx.botId && !out.has(id)) out.set(id, { id });
  return [...out.values()];
}

const who = (t: { id: string; username?: string }) => (t.username ? `**${t.username}**` : `<@${t.id}>`);

export async function runCommand(cmd: Command, ctx: Ctx): Promise<string> {
  const { access, msg } = ctx;
  switch (cmd.name) {
    case "help":
      return HELP;

    case "allow": {
      const list = targets(ctx, cmd.args);
      if (list.length === 0) return "Mention who to allow, e.g. `!allow @alice`.";
      const lines = list.map((t) => {
        if (t.bot) return `${who(t)} is a bot; bots can't talk to Claude.`;
        if (access.roleOf(t.id) === "owner") return `${who(t)} is already an owner.`;
        const added = access.addMember({ id: t.id, ...(t.username && { username: t.username }), added_by: msg.author.id });
        return added ? `${who(t)} can now talk to Claude as a member.` : `${who(t)} is already a member.`;
      });
      return lines.join("\n");
    }

    case "remove": {
      const list = targets(ctx, cmd.args);
      if (list.length === 0) return "Mention who to remove, e.g. `!remove @alice`.";
      return list
        .map((t) => {
          if (access.roleOf(t.id) === "owner") return `${who(t)} is an owner; owners are managed in .env, not from Discord.`;
          return access.removeMember(t.id) ? `${who(t)} is no longer a member.` : `${who(t)} wasn't a member.`;
        })
        .join("\n");
    }

    case "members": {
      const owners = [...access.owners].map((id) => `<@${id}>`).join(", ") || "none";
      const members = access.listMembers();
      const talk = access.listTalkChannels();
      return [
        `**Owners** (full control, never asked): ${owners}`,
        `**Members** (${members.length}): ${members.length ? members.map((m) => (m.username ? `${m.username} (<@${m.id}>)` : `<@${m.id}>`)).join(", ") : "none — add with `!allow @user`"}`,
        `**Talk channels**: ${talk.length ? talk.map((c) => `<#${c}>`).join(", ") : "none — use `!talk on` in a channel"}`,
      ].join("\n");
    }

    case "talk": {
      if (ctx.isDm) return "Use `!talk on` inside the server channel you want Claude to listen to.";
      const arg = cmd.args.toLowerCase();
      if (arg !== "on" && arg !== "off") {
        return access.isTalkChannel(msg.channel_id)
          ? "This is a talk channel. `!talk off` to stop."
          : "This isn't a talk channel. `!talk on` to make Claude hear every message from owners and members here.";
      }
      const on = arg === "on";
      const changed = access.setTalkChannel(msg.channel_id, on);
      if (!changed) return on ? "This is already a talk channel." : "This wasn't a talk channel.";
      return on
        ? "This is now a talk channel: Claude hears every message here from owners and members, no mention needed. Others are ignored."
        : "This is no longer a talk channel. Mention me to talk to Claude.";
    }
  }
}
