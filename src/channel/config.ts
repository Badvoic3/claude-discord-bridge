import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface ChannelConfig {
  /** Owners: Discord user IDs from DISCORD_CHANNEL_USERS. Full trust; never asked; answer members' permission prompts. */
  users: ReadonlySet<string>;
  /** Members to add at startup, on top of the saved list. */
  seedMembers: string[];
  /** Channels where owners and members are heard without a mention, on top of the saved list. */
  seedTalkChannels: string[];
  /** Where members and talk channels added from Discord are saved. */
  accessFile: string;
  /** Forward direct messages to the bot. */
  dms: boolean;
  /** Relay Claude Code permission prompts to an owner over Discord. */
  permissionRelay: boolean;
  /** Name this server is registered under in Claude Code; its own tools skip the permission DM. */
  serverName: string;
  /** How long after their last message a person counts as "active" for requested_by. */
  activeWindowMs: number;
}

const SNOWFLAKE = /^\d{17,20}$/;

function flag(value: string | undefined, fallback: boolean): boolean {
  const v = (value ?? "").trim().toLowerCase();
  if (v === "") return fallback;
  return ["1", "true", "yes", "on"].includes(v);
}

function idList(env: NodeJS.ProcessEnv, name: string): string[] {
  const ids = (env[name] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const bad = ids.filter((id) => !SNOWFLAKE.test(id));
  if (bad.length > 0) throw new Error(`${name} contains invalid IDs: ${bad.join(", ")}`);
  return ids;
}

export function defaultAccessFile(): string {
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  return resolve(projectRoot, ".data", "access.json");
}

export function parseChannelConfig(env: NodeJS.ProcessEnv): ChannelConfig {
  const owners = idList(env, "DISCORD_CHANNEL_USERS");
  if (owners.length === 0) {
    throw new Error(
      "DISCORD_CHANNEL_USERS is not set. Channel mode forwards Discord messages into a Claude Code session on this machine, so it needs at least one owner. Set it to your Discord user ID (Developer Mode → right-click yourself → Copy User ID).",
    );
  }
  return {
    users: new Set(owners),
    seedMembers: idList(env, "DISCORD_CHANNEL_MEMBERS"),
    seedTalkChannels: idList(env, "DISCORD_TALK_CHANNELS"),
    accessFile: env.DISCORD_ACCESS_FILE?.trim() || defaultAccessFile(),
    dms: flag(env.DISCORD_CHANNEL_DMS, true),
    permissionRelay: flag(env.DISCORD_CHANNEL_PERMISSION_RELAY, true),
    serverName: env.DISCORD_CHANNEL_SERVER_NAME?.trim() || "discord-channel",
    activeWindowMs: 15 * 60_000,
  };
}
