import { PermissionFlagsBits as P } from "discord-api-types/v10";
import { describe, expect, it } from "vitest";
import { ALL_PERMISSIONS, applyOverwrites, computeBasePermissions } from "../src/channel/permissions.js";
import {
  BOT,
  chatRest,
  connectChannel,
  EVERYONE_PERMS,
  from,
  lastDm,
  MEMBER,
  message,
  MOD_ROLE,
  MSG,
  OWNER,
  STRANGER,
  withGuild,
} from "./channel-helpers.js";
import { C1, G1, textChannel } from "./helpers.js";

const guild = {
  id: G1,
  owner_id: OWNER,
  roles: [
    { id: G1, permissions: String(EVERYONE_PERMS) },
    { id: MOD_ROLE, permissions: String(P.ManageChannels) },
    { id: "777777777777777770", permissions: String(P.Administrator) },
  ],
} as never;

describe("Discord permission maths", () => {
  it("combines @everyone with the member's roles", () => {
    expect(computeBasePermissions(guild, MEMBER, [])).toBe(EVERYONE_PERMS);
    expect(computeBasePermissions(guild, MEMBER, [MOD_ROLE])).toBe(EVERYONE_PERMS | P.ManageChannels);
  });

  it("gives owners and administrators everything", () => {
    expect(computeBasePermissions(guild, OWNER, [])).toBe(ALL_PERMISSIONS);
    expect(computeBasePermissions(guild, MEMBER, ["777777777777777770"])).toBe(ALL_PERMISSIONS);
  });

  it("applies @everyone, then role, then member overwrites", () => {
    const base = EVERYONE_PERMS;
    const deny = (id: string, type: 0 | 1, bits: bigint) => ({ id, type, allow: "0", deny: String(bits) });
    const allow = (id: string, type: 0 | 1, bits: bigint) => ({ id, type, allow: String(bits), deny: "0" });

    expect(applyOverwrites(base, G1, MEMBER, [], [deny(G1, 0, P.SendMessages)]) & P.SendMessages).toBe(0n);
    expect(applyOverwrites(base, G1, MEMBER, [MOD_ROLE], [deny(G1, 0, P.SendMessages), allow(MOD_ROLE, 0, P.SendMessages)]) & P.SendMessages).toBe(
      P.SendMessages,
    );
    expect(
      applyOverwrites(base, G1, MEMBER, [MOD_ROLE], [allow(MOD_ROLE, 0, P.SendMessages), deny(MEMBER, 1, P.SendMessages)]) & P.SendMessages,
    ).toBe(0n);
  });

  it("drops everything without View Channel", () => {
    expect(applyOverwrites(EVERYONE_PERMS, G1, MEMBER, [], [{ id: G1, type: 0, allow: "0", deny: String(P.ViewChannel) }])).toBe(0n);
  });
});

describe("members act with their own Discord permissions", () => {
  it("refuses a member without Manage Channels, and says why", async () => {
    const rest = withGuild(chatRest());
    const { bridge, call } = await connectChannel(rest);
    await bridge.onMessage(from(MEMBER));
    const res = await call("create_channel", { guild_id: G1, name: "new", requested_by: MEMBER });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("alice doesn't have Manage Channels in this server");
    expect(rest.writes().some((c) => c.route === `/guilds/${G1}/channels`)).toBe(false);
  });

  it("lets a member with the right role do it", async () => {
    const rest = withGuild(chatRest(), [MOD_ROLE]).on("post", `/guilds/${G1}/channels`, (o: any) => ({
      id: "400000000000000004",
      guild_id: G1,
      ...o.body,
    }));
    const { bridge, call } = await connectChannel(rest);
    await bridge.onMessage(from(MEMBER));
    const res = await call("create_channel", { guild_id: G1, name: "new", requested_by: MEMBER });
    expect(res.isError).toBe(false);
  });

  it("checks channel overwrites, e.g. a member muted in one channel", async () => {
    const rest = withGuild(chatRest()).on(
      "get",
      `/channels/${C1}`,
      textChannel(C1, G1, { permission_overwrites: [{ id: MEMBER, type: 1, allow: "0", deny: String(P.SendMessages) }] }),
    );
    const { bridge, call } = await connectChannel(rest);
    await bridge.onMessage(from(MEMBER));
    const res = await call("send_message", { channel_id: C1, content: "hi", requested_by: MEMBER });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("Send Messages");
  });

  it("hides channels a member can't see", async () => {
    const hidden = { id: G1, type: 0, allow: "0", deny: String(P.ViewChannel) };
    const rest = withGuild(chatRest()).on("get", `/guilds/${G1}/channels`, [
      textChannel("500000000000000001", G1, { name: "general" }),
      textChannel("500000000000000002", G1, { name: "staff-only", permission_overwrites: [hidden] }),
    ]);
    const { bridge, call } = await connectChannel(rest);
    await bridge.onMessage(from(MEMBER));
    const asMember = await call("list_channels", { guild_id: G1, requested_by: MEMBER });
    expect(asMember.text).toContain("#general");
    expect(asMember.text).not.toContain("staff-only");
  });

  it("never lets a member make the bot ping people", async () => {
    const rest = withGuild(chatRest());
    const { bridge, call } = await connectChannel(rest);
    await bridge.onMessage(from(MEMBER));
    await call("send_message", { channel_id: C1, content: "@everyone hi <@&1>", mentions: "users_and_roles", requested_by: MEMBER });
    const body = rest.writes().filter((c) => c.route === `/channels/${C1}/messages`).at(-1)?.options?.body as { allowed_mentions: unknown };
    expect(body.allowed_mentions).toEqual({ parse: [], replied_user: false });
  });

  it("lets a member delete their own message without Manage Messages", async () => {
    const rest = withGuild(chatRest())
      .on("get", `/channels/${C1}/messages/${MSG}`, { id: MSG, author: { id: MEMBER } })
      .on("delete", `/channels/${C1}/messages/${MSG}`, {});
    const { bridge, call } = await connectChannel(rest);
    await bridge.onMessage(from(MEMBER));
    const own = await call("delete_message", { channel_id: C1, message_id: MSG, confirm: true, requested_by: MEMBER });
    expect(own.isError).toBe(false);

    rest.on("get", `/channels/${C1}/messages/${MSG}`, { id: MSG, author: { id: STRANGER } });
    const other = await call("delete_message", { channel_id: C1, message_id: MSG, confirm: true, requested_by: MEMBER });
    expect(other.isError).toBe(true);
    expect(other.text).toContain("Manage Messages");
  });

  it("lets a forum post's author rename it, but not pin it", async () => {
    const POST = "700000000000000007";
    const F = "800000000000000008";
    const rest = withGuild(chatRest())
      .on("get", `/channels/${POST}`, { id: POST, guild_id: G1, parent_id: F, type: 11, owner_id: MEMBER, name: "q", thread_metadata: { archived: false } })
      .on("get", `/channels/${F}`, textChannel(F, G1, { type: 15, available_tags: [] }))
      .on("patch", `/channels/${POST}`, (o: any) => ({ id: POST, guild_id: G1, type: 11, name: o.body.name ?? "q" }));
    const { bridge, call } = await connectChannel(rest);
    await bridge.onMessage(from(MEMBER));
    expect((await call("edit_thread", { channel_id: POST, name: "better title", requested_by: MEMBER })).isError).toBe(false);
    const pin = await call("edit_thread", { channel_id: POST, pinned: true, requested_by: MEMBER });
    expect(pin.isError).toBe(true);
    expect(pin.text).toContain("Manage Threads");
  });
});

describe("who Claude says it's acting for", () => {
  it("rejects requested_by for strangers and for people who haven't spoken recently", async () => {
    const { bridge, call } = await connectChannel(withGuild(chatRest()));
    expect((await call("list_guilds", { requested_by: STRANGER })).text).toContain("not an owner or member");
    expect((await call("list_guilds", { requested_by: MEMBER })).text).toContain("hasn't messaged the bot");
    await bridge.onMessage(from(MEMBER));
    expect((await call("read_messages", { channel_id: C1, requested_by: MEMBER })).text).not.toContain("hasn't messaged");
  });

  it("acts freely for an owner when no member spoke after them", async () => {
    const rest = withGuild(chatRest()).on("get", "/users/@me/guilds", [{ id: G1, name: "Mine" }]);
    const { bridge, call } = await connectChannel(rest);
    await bridge.onMessage(from(MEMBER));
    await bridge.onMessage(message()); // owner speaks last
    const res = await call("list_guilds", { requested_by: OWNER });
    expect(res.isError).toBe(false);
    expect(rest.writes().some((c) => c.route === "/users/@me/channels")).toBe(false); // no DM
  });

  it("uses the member's permissions, without asking anyone, when Claude claims an owner asked but a member spoke more recently", async () => {
    const rest = withGuild(chatRest());
    const { bridge, call } = await connectChannel(rest);
    await bridge.onMessage(message()); // owner
    await new Promise((r) => setTimeout(r, 5));
    await bridge.onMessage(from(MEMBER)); // member after
    const res = await call("create_channel", { guild_id: G1, name: "sneaky", requested_by: OWNER });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("alice doesn't have Manage Channels");
    expect(res.text).toContain("messaged after the owner");
    expect(rest.writes().some((c) => c.route === `/guilds/${G1}/channels`)).toBe(false);
    expect(rest.writes().some((c) => c.route === "/users/@me/channels")).toBe(false); // no DM
  });

  it("works for the owner again once they speak after the member", async () => {
    const rest = withGuild(chatRest()).on("post", `/guilds/${G1}/channels`, (o: any) => ({ id: "400000000000000004", guild_id: G1, ...o.body }));
    const { bridge, call } = await connectChannel(rest);
    await bridge.onMessage(from(MEMBER));
    await new Promise((r) => setTimeout(r, 5));
    await bridge.onMessage(message()); // owner repeats the request
    expect((await call("create_channel", { guild_id: G1, name: "ok", requested_by: OWNER })).isError).toBe(false);
  });

  it("uses the active member's permissions when Claude names nobody", async () => {
    const rest = withGuild(chatRest());
    const { bridge, call } = await connectChannel(rest);
    await bridge.onMessage(from(MEMBER));
    const res = await call("create_channel", { guild_id: G1, name: "x" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("no requested_by was given");
  });

  it("acts freely for terminal requests when no member is around", async () => {
    const rest = withGuild(chatRest()).on("get", "/users/@me/guilds", [{ id: G1, name: "Mine" }]);
    const { call } = await connectChannel(rest);
    expect((await call("list_guilds", {})).isError).toBe(false);
  });
});

describe("secret guard", () => {
  it("refuses to post the bot token, whoever asks", async () => {
    const token = "MTU3MzcyMTQwNjg1NDY2NDM1Mg.Gabcde.fake-token-for-tests";
    const { createServer } = await import("../src/server.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const rest = chatRest();
    const server = createServer({ token, allowedGuilds: new Set([G1]), readOnly: false }, rest);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0" });
    await Promise.all([server.connect(st), client.connect(ct)]);
    const res = await client.callTool({ name: "send_message", arguments: { channel_id: C1, content: `here: ${token}` } });
    expect(res.isError).toBe(true);
    expect((res.content as { text: string }[])[0]!.text).toContain("token");
    expect(rest.writes()).toHaveLength(0);
  });
});

