import { describe, expect, it } from "vitest";
import { baseConfig, C1, C2, connect, defaultRest, discordError, G1, G2, M1, textChannel } from "./helpers.js";

describe("tool registry", () => {
  it("registers all 57 tools with safety annotations", async () => {
    const { client } = await connect(defaultRest());
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(57);
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.delete_channel?.annotations?.destructiveHint).toBe(true);
    expect(byName.delete_message?.annotations?.destructiveHint).toBe(true);
    expect(byName.list_channels?.annotations?.readOnlyHint).toBe(true);
    expect(byName.send_message?.annotations?.readOnlyHint).toBe(false);
    expect(byName.send_message?.annotations?.destructiveHint).toBe(false);
  });

  it("exposes only read tools in read-only mode", async () => {
    const { client } = await connect(defaultRest(), { ...baseConfig, readOnly: true });
    const tools = (await client.listTools()).tools;
    expect(tools.length).toBe(19);
    expect(tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(["list_guilds", "read_messages", "view_attachment", "read_audit_log", "list_members"]));
  });
});

describe("guild allowlist", () => {
  it("hides guilds that are not allowed", async () => {
    const rest = defaultRest().on("get", "/users/@me/guilds", [
      { id: G1, name: "Mine" },
      { id: G2, name: "Other" },
    ]);
    const { call } = await connect(rest);
    const { text } = await call("list_guilds");
    expect(text).toContain("Mine");
    expect(text).not.toContain("Other");
    expect(text).toContain("1 other server(s) hidden");
  });

  it("refuses guild-scoped tools for other guilds without calling Discord", async () => {
    const rest = defaultRest();
    const { call } = await connect(rest);
    const res = await call("create_channel", { guild_id: G2, name: "x" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("not in DISCORD_ALLOWED_GUILDS");
    expect(rest.writes()).toHaveLength(0);
  });

  it("refuses channel-scoped tools for channels in other guilds", async () => {
    const rest = defaultRest();
    const { call } = await connect(rest);
    const res = await call("send_message", { channel_id: C2, content: "hi" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain(G2);
    expect(rest.writes()).toHaveLength(0);
  });

  it("caches the channel → guild lookup", async () => {
    const rest = defaultRest().on("post", `/channels/${C1}/messages`, { id: M1 });
    const { call } = await connect(rest);
    await call("send_message", { channel_id: C1, content: "a" });
    await call("send_message", { channel_id: C1, content: "b" });
    expect(rest.calls.filter((c) => c.method === "get")).toHaveLength(1);
  });
});

describe("input validation", () => {
  it("rejects non-snowflake IDs before any request", async () => {
    const rest = defaultRest();
    const { call } = await connect(rest);
    const res = await call("get_channel", { channel_id: "../../guilds/1" });
    expect(res.isError).toBe(true);
    expect(rest.calls).toHaveLength(0);
  });
});

describe("channels", () => {
  it("creates a channel with mapped type, parent, and audit reason", async () => {
    const rest = defaultRest().on("post", `/guilds/${G1}/channels`, (o: any) => ({
      id: "400000000000000004",
      guild_id: G1,
      ...o.body,
    }));
    const { call } = await connect(rest);
    const res = await call("create_channel", {
      guild_id: G1,
      name: "updates",
      type: "announcement",
      parent_id: C1,
      topic: "news",
      reason: "user asked",
    });
    expect(res.isError).toBe(false);
    const post = rest.writes()[0]!;
    expect(post.options?.body).toEqual({ name: "updates", type: 5, parent_id: C1, topic: "news" });
    expect(post.options?.reason).toBe("via Claude MCP: user asked");
    expect(res.text).toContain("announcement");
  });

  it("refuses to delete without confirm: true and does not call DELETE", async () => {
    const rest = defaultRest();
    const { call } = await connect(rest);
    const res = await call("delete_channel", { channel_id: C1 });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("confirm: true");
    expect(rest.writes()).toHaveLength(0);
  });

  it("deletes with confirm: true", async () => {
    const rest = defaultRest().on("delete", `/channels/${C1}`, {});
    const { call } = await connect(rest);
    const res = await call("delete_channel", { channel_id: C1, confirm: true, reason: "cleanup" });
    expect(res.isError).toBe(false);
    expect(res.text).toContain("Deleted #chan-01");
    expect(rest.writes()[0]?.options?.reason).toBe("via Claude MCP: cleanup");
  });

  it("rejects an edit with nothing to change", async () => {
    const { call } = await connect(defaultRest());
    const res = await call("edit_channel", { channel_id: C1 });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("Nothing to change");
  });

  it("passes parent_id: null through to remove a category", async () => {
    const rest = defaultRest().on("patch", `/channels/${C1}`, textChannel(C1, G1));
    const { call } = await connect(rest);
    await call("edit_channel", { channel_id: C1, parent_id: null });
    expect(rest.writes()[0]?.options?.body).toEqual({ parent_id: null });
  });

  it("finds channels by name, exact matches first", async () => {
    const rest = defaultRest().on("get", `/guilds/${G1}/channels`, [
      textChannel("500000000000000001", G1, { name: "general-chat" }),
      textChannel("500000000000000002", G1, { name: "general" }),
      textChannel("500000000000000003", G1, { name: "random" }),
    ]);
    const { call } = await connect(rest);
    const { text } = await call("find_channel", { guild_id: G1, query: "#General" });
    const lines = text.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("#general (");
    expect(lines[1]).toContain("#general-chat");
  });
});

describe("messages", () => {
  it("sends with mentions disabled by default", async () => {
    const rest = defaultRest().on("post", `/channels/${C1}/messages`, { id: M1 });
    const { call } = await connect(rest);
    await call("send_message", { channel_id: C1, content: "hello @everyone" });
    expect(rest.writes()[0]?.options?.body).toMatchObject({
      content: "hello @everyone",
      allowed_mentions: { parse: [], replied_user: false },
    });
  });

  it("splits long content, replies only on the first part, embed on the last", async () => {
    let n = 0;
    const rest = defaultRest().on("post", `/channels/${C1}/messages`, () => ({ id: `60000000000000000${n++}` }));
    const { call } = await connect(rest);
    const res = await call("send_message", {
      channel_id: C1,
      content: "a".repeat(4500),
      reply_to_message_id: M1,
      embed: { title: "T" },
    });
    expect(res.text).toContain("Sent 3 messages");
    const bodies = rest.writes().map((c) => c.options?.body as Record<string, unknown>);
    expect(bodies[0]?.message_reference).toBeDefined();
    expect(bodies[1]?.message_reference).toBeUndefined();
    expect(bodies[0]?.embeds).toBeUndefined();
    expect(bodies[2]?.embeds).toEqual([{ title: "T" }]);
  });

  it("requires content or an embed", async () => {
    const { call } = await connect(defaultRest());
    const res = await call("send_message", { channel_id: C1, content: "   " });
    expect(res.isError).toBe(true);
  });

  it("reads messages with paging query", async () => {
    const rest = defaultRest().on("get", `/channels/${C1}/messages`, []);
    const { call } = await connect(rest);
    const res = await call("read_messages", { channel_id: C1, limit: 10, before: M1 });
    expect(res.text).toBe("No messages found.");
    const q = rest.calls.at(-1)?.options?.query;
    expect(q?.toString()).toBe(`limit=10&before=${M1}`);
  });

  it("rejects more than one paging anchor", async () => {
    const { call } = await connect(defaultRest());
    const res = await call("read_messages", { channel_id: C1, before: M1, after: M1 });
    expect(res.isError).toBe(true);
  });

  it("URL-encodes reactions", async () => {
    const route = `/channels/${C1}/messages/${M1}/reactions/${encodeURIComponent("👍")}/@me`;
    const rest = defaultRest().on("put", route, undefined);
    const { call } = await connect(rest);
    const res = await call("add_reaction", { channel_id: C1, message_id: M1, emoji: "👍" });
    expect(res.isError).toBe(false);
    expect(rest.writes()[0]?.route).toBe(route);
  });

  it("maps Discord errors to a hint", async () => {
    const rest = defaultRest().on("post", `/channels/${C1}/messages`, () => {
      throw discordError(50013, 403, "Missing Permissions");
    });
    const { call } = await connect(rest);
    const res = await call("send_message", { channel_id: C1, content: "hi" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("50013");
    expect(res.text).toContain("missing a Discord permission");
  });

  it("refuses to delete a message without confirm", async () => {
    const rest = defaultRest();
    const { call } = await connect(rest);
    const res = await call("delete_message", { channel_id: C1, message_id: M1, confirm: false });
    expect(res.isError).toBe(true);
    expect(rest.writes()).toHaveLength(0);
  });
});

describe("threads", () => {
  const T = "700000000000000007";

  it("creates a forum post with its first message", async () => {
    const F = "800000000000000008";
    const rest = defaultRest()
      .on("get", `/channels/${F}`, textChannel(F, G1, { type: 15 }))
      .on("post", `/channels/${F}/threads`, { id: T, guild_id: G1, name: "Q", type: 11 });
    const { call } = await connect(rest);
    const res = await call("create_thread", { channel_id: F, name: "Q", content: "body" });
    expect(res.isError).toBe(false);
    expect(rest.writes()[0]?.options?.body).toMatchObject({ name: "Q", message: { content: "body" } });
  });

  it("requires content for forum posts", async () => {
    const F = "800000000000000008";
    const rest = defaultRest().on("get", `/channels/${F}`, textChannel(F, G1, { type: 15 }));
    const { call } = await connect(rest);
    const res = await call("create_thread", { channel_id: F, name: "Q" });
    expect(res.isError).toBe(true);
  });

  it("creates a private standalone thread in a text channel", async () => {
    const rest = defaultRest().on("post", `/channels/${C1}/threads`, { id: T, guild_id: G1, name: "x", type: 12 });
    const { call } = await connect(rest);
    await call("create_thread", { channel_id: C1, name: "x", private: true });
    expect(rest.writes()[0]?.options?.body).toEqual({ name: "x", auto_archive_duration: 1440, type: 12 });
  });

  it("starts a thread from a message", async () => {
    const rest = defaultRest().on("post", `/channels/${C1}/messages/${M1}/threads`, { id: T, guild_id: G1, name: "x", type: 11 });
    const { call } = await connect(rest);
    const res = await call("create_thread", { channel_id: C1, name: "x", message_id: M1 });
    expect(res.isError).toBe(false);
  });
});
