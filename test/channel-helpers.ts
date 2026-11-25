import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { type GatewayMessageCreateDispatchData, PermissionFlagsBits as P } from "discord-api-types/v10";
import { AccessStore } from "../src/channel/access.js";
import { ChannelBridge } from "../src/channel/bridge.js";
import type { ChannelConfig } from "../src/channel/config.js";
import type { Config } from "../src/config.js";
import { ChannelCache } from "../src/discord.js";
import { Guards } from "../src/guards.js";
import { createServer } from "../src/server.js";
import { baseConfig, C1, defaultRest, type FakeRest, G1 } from "./helpers.js";

export const BOT = "999999999999999999";
export const OWNER = "123456789012345678";
export const MEMBER = "234567890123456789";
export const STRANGER = "876543210987654321";
export const DM = "555555555555555555";
export const MSG = "444444444444444444";
export const MOD_ROLE = "666666666666666666";

export const eyes = encodeURIComponent("👀");

export const channelConfig = (extra: Partial<ChannelConfig> = {}): ChannelConfig => ({
  users: new Set([OWNER]),
  seedMembers: [],
  seedTalkChannels: [],
  accessFile: "",
  dms: true,
  permissionRelay: true,
  serverName: "discord-channel",
  activeWindowMs: 15 * 60_000,
  ...extra,
});

export const newAccess = (members: string[] = [MEMBER], talk: string[] = []) =>
  new AccessStore(new Set([OWNER]), null, { members, talkChannels: talk });

const names: Record<string, string> = { [OWNER]: "boss", [MEMBER]: "alice", [STRANGER]: "eve" };

export function message(extra: Partial<GatewayMessageCreateDispatchData> & Record<string, unknown> = {}) {
  const author = (extra.author as { id: string } | undefined)?.id ?? OWNER;
  return {
    id: MSG,
    channel_id: C1,
    guild_id: G1,
    content: `<@${BOT}> hello there`,
    timestamp: "2026-11-23T10:00:00.000Z",
    mentions: [{ id: BOT, username: "bridge" }],
    attachments: [],
    ...extra,
    author: { username: names[author] ?? "x", bot: false, ...(extra.author as object | undefined), id: author },
  } as unknown as GatewayMessageCreateDispatchData;
}

export const from = (userId: string, extra: Record<string, unknown> = {}) => message({ author: { id: userId } as never, ...extra });
export const dmFrom = (userId: string, content: string) =>
  message({ author: { id: userId } as never, guild_id: undefined, channel_id: DM, content, mentions: [] });

/** Accept 👀/typing in C1 and DM, and DMs to owners. */
export function chatRest(rest: FakeRest = defaultRest()): FakeRest {
  return rest
    .on("put", `/channels/${C1}/messages/${MSG}/reactions/${eyes}/@me`, undefined)
    .on("post", `/channels/${C1}/typing`, undefined)
    .on("put", `/channels/${DM}/messages/${MSG}/reactions/${eyes}/@me`, undefined)
    .on("post", `/channels/${DM}/typing`, undefined)
    .on("post", "/users/@me/channels", { id: DM, type: 1 })
    .on("post", `/channels/${DM}/messages`, { id: "100000000000000099" })
    .on("post", `/channels/${C1}/messages`, { id: "100000000000000098" })
    .on("put", `/channels/${DM}/messages/${MSG}/reactions/${encodeURIComponent("✅")}/@me`, undefined)
    .on("put", `/channels/${DM}/messages/${MSG}/reactions/${encodeURIComponent("❌")}/@me`, undefined);
}

export function bridgeSetup(opts: { cfg?: ChannelConfig; rest?: FakeRest; access?: AccessStore; now?: () => number } = {}) {
  const rest = opts.rest ?? chatRest();
  const notes: { method: string; params: Record<string, any> }[] = [];
  const guards = new Guards(baseConfig, new ChannelCache(rest));
  const bridge = new ChannelBridge(
    rest,
    opts.cfg ?? channelConfig(),
    opts.access ?? newAccess(),
    guards,
    async (method, params) => {
      notes.push({ method, params });
    },
    () => {},
    opts.now,
  );
  bridge.onReady({ user: { id: BOT, username: "bridge" } as never });
  return { bridge, notes, rest };
}

/** Text of the last DM the bot sent. */
export function lastDm(rest: FakeRest): string {
  const call = rest.writes().filter((c) => c.route === `/channels/${DM}/messages`).at(-1);
  return (call?.options?.body as { content: string } | undefined)?.content ?? "";
}

export const EVERYONE_PERMS = P.ViewChannel | P.SendMessages | P.ReadMessageHistory | P.AddReactions | P.CreatePublicThreads;

/** A guild where OWNER owns it, MEMBER has only @everyone, and MOD_ROLE can manage channels. */
export function withGuild(rest: FakeRest, memberRoles: string[] = []): FakeRest {
  return rest
    .on("get", `/guilds/${G1}`, {
      id: G1,
      owner_id: OWNER,
      roles: [
        { id: G1, permissions: String(EVERYONE_PERMS) },
        { id: MOD_ROLE, permissions: String(P.ManageChannels | P.ManageMessages | P.ManageThreads) },
      ],
    })
    .on("get", `/guilds/${G1}/members/${MEMBER}`, { roles: memberRoles, user: { id: MEMBER } })
    .on("get", `/guilds/${G1}/members/${OWNER}`, { roles: [], user: { id: OWNER } });
}

export async function connectChannel(rest: FakeRest, opts: { cfg?: ChannelConfig; access?: AccessStore; config?: Config } = {}) {
  let bridge: ChannelBridge | undefined;
  const server = createServer(opts.config ?? baseConfig, rest, {
    config: opts.cfg ?? channelConfig(),
    access: opts.access ?? newAccess(),
    onBridge: (b) => (bridge = b),
  });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  const received: { method: string; params?: any }[] = [];
  client.fallbackNotificationHandler = async (n) => {
    received.push(n);
  };
  await Promise.all([server.connect(st), client.connect(ct)]);
  bridge!.onReady({ user: { id: BOT, username: "bridge" } as never });
  async function call(name: string, args: Record<string, unknown>) {
    const res = await client.callTool({ name, arguments: args });
    const content = res.content as { type: string; text?: string; data?: string; mimeType?: string }[];
    return { text: content.map((c) => c.text ?? "").join("\n"), isError: res.isError === true, content };
  }
  return { client, bridge: bridge!, received, call };
}

export const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
