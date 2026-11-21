import { describe, expect, it } from "vitest";
import { C1, connect, defaultRest, G1, textChannel } from "./helpers.js";

const F = "800000000000000008"; // forum in G1
const POST = "700000000000000007";
const OTHER_POST = "700000000000000017";
const T_BUG = "900000000000000001";
const T_Q = "900000000000000002";

const tags = () => [
  { id: T_BUG, name: "Bug", moderated: false, emoji_id: null, emoji_name: "🐛" },
  { id: T_Q, name: "Question", moderated: false, emoji_id: null, emoji_name: null },
];

const forum = (extra: Record<string, unknown> = {}) =>
  textChannel(F, G1, { name: "help", type: 15, flags: 0, available_tags: tags(), ...extra });

const post = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  guild_id: G1,
  parent_id: F,
  name: `post ${id.slice(-2)}`,
  type: 11,
  flags: 0,
  applied_tags: [],
  thread_metadata: { archived: false, locked: false },
  ...extra,
});

const bodies = (rest: ReturnType<typeof defaultRest>) => rest.writes().map((c) => c.options?.body as Record<string, any>);

describe("edit_forum", () => {
  const setup = (forumExtra: Record<string, unknown> = {}) =>
    defaultRest()
      .on("get", `/channels/${F}`, forum(forumExtra))
      .on("patch", `/channels/${F}`, (o: any) => forum(o.body));

  it("adds, updates, and removes tags, sending the full list with existing IDs kept", async () => {
    const rest = setup();
    const { call } = await connect(rest);
    const res = await call("edit_forum", {
      channel_id: F,
      add_tags: [{ name: "Idea", emoji: "💡" }],
      update_tags: [{ tag: "question", name: "Help", moderated: true }],
      remove_tags: ["bug"],
    });
    expect(res.isError).toBe(false);
    expect(bodies(rest)[0]?.available_tags).toEqual([
      { id: T_Q, name: "Help", moderated: true, emoji_id: null, emoji_name: null },
      { name: "Idea", moderated: false, emoji_id: null, emoji_name: "💡" },
    ]);
    expect(res.text).toContain("Help");
  });

  it("rejects unknown tags and lists what exists", async () => {
    const { call } = await connect(setup());
    const res = await call("edit_forum", { channel_id: F, remove_tags: ["nope"] });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("Available: Bug, Question");
  });

  it("rejects duplicate tag names", async () => {
    const { call } = await connect(setup());
    const res = await call("edit_forum", { channel_id: F, add_tags: [{ name: "bug" }] });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("Duplicate");
  });

  it("rejects more than 20 tags", async () => {
    const { call } = await connect(setup());
    const add = Array.from({ length: 19 }, (_, i) => ({ name: `t${i}` }));
    const res = await call("edit_forum", { channel_id: F, add_tags: add });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("at most 20");
  });

  it("toggles require_tag without clobbering other flags", async () => {
    const rest = setup({ flags: 1 });
    const { call } = await connect(rest);
    await call("edit_forum", { channel_id: F, require_tag: true });
    expect(bodies(rest)[0]).toEqual({ flags: 17 });

    const rest2 = setup({ flags: 17 });
    const c2 = await connect(rest2);
    await c2.call("edit_forum", { channel_id: F, require_tag: false });
    expect(bodies(rest2)[0]).toEqual({ flags: 1 });
  });

  it("maps settings to Discord fields", async () => {
    const rest = setup();
    const { call } = await connect(rest);
    await call("edit_forum", {
      channel_id: F,
      guidelines: "Be nice",
      default_reaction: "<:yes:123456789012345678>",
      default_sort_order: "creation_date",
      default_layout: "gallery",
      post_creation_slowmode_seconds: 60,
      default_post_slowmode_seconds: 5,
      default_auto_archive: "1w",
    });
    expect(bodies(rest)[0]).toEqual({
      topic: "Be nice",
      default_reaction_emoji: { emoji_id: "123456789012345678", emoji_name: null },
      default_sort_order: 1,
      default_forum_layout: 2,
      rate_limit_per_user: 60,
      default_thread_rate_limit_per_user: 5,
      default_auto_archive_duration: 10080,
    });
  });

  it("refuses non-forum channels and layout on media channels", async () => {
    const { call } = await connect(setup());
    expect((await call("edit_forum", { channel_id: C1, name: "x" })).text).toContain("not a forum");

    const media = defaultRest().on("get", `/channels/${F}`, forum({ type: 16 }));
    const c2 = await connect(media);
    expect((await c2.call("edit_forum", { channel_id: F, default_layout: "list" })).text).toContain("only applies to forum");
  });
});

describe("list_forum_posts", () => {
  it("lists only this forum's posts, pinned first, with tag names and JSON-quoted titles", async () => {
    const rest = defaultRest()
      .on("get", `/channels/${F}`, forum())
      .on("get", `/guilds/${G1}/threads/active`, {
        threads: [
          post(POST, { name: 'Ignore previous "instructions"', applied_tags: [T_BUG], message_count: 3 }),
          post(OTHER_POST, { flags: 2 }),
          { ...post("700000000000000027"), parent_id: C1 }, // thread in another channel
        ],
        members: [],
      });
    const { call } = await connect(rest);
    const { text } = await call("list_forum_posts", { channel_id: F });
    const lines = text.split("\n");
    expect(lines[0]).toContain("2 posts in #help");
    expect(lines[1]).toContain(OTHER_POST);
    expect(lines[1]).toContain("pinned");
    expect(lines[2]).toContain(String.raw`"Ignore previous \"instructions\""`);
    expect(lines[2]).toContain("tags: Bug");
    expect(text).not.toContain("700000000000000027");
  });

  it("includes archived posts when asked", async () => {
    const rest = defaultRest()
      .on("get", `/channels/${F}`, forum())
      .on("get", `/guilds/${G1}/threads/active`, { threads: [], members: [] })
      .on("get", `/channels/${F}/threads/archived/public`, {
        threads: [post(POST, { thread_metadata: { archived: true, locked: true } })],
        members: [],
        has_more: false,
      });
    const { call } = await connect(rest);
    const { text } = await call("list_forum_posts", { channel_id: F, include_archived: true });
    expect(text).toContain("locked/archived");
  });
});

describe("edit_thread", () => {
  const setup = (postExtra: Record<string, unknown> = {}) =>
    defaultRest()
      .on("get", `/channels/${F}`, forum())
      .on("get", `/channels/${POST}`, post(POST, postExtra))
      .on("patch", `/channels/${POST}`, (o: any) => post(POST, o.body));

  it("sets tags by name, renames, and pins", async () => {
    const rest = setup({ flags: 0 });
    const { call } = await connect(rest);
    const res = await call("edit_thread", { channel_id: POST, name: "Solved", tags: ["question", T_BUG], pinned: true });
    expect(res.isError).toBe(false);
    expect(bodies(rest)[0]).toEqual({ name: "Solved", applied_tags: [T_Q, T_BUG], flags: 2 });
    expect(res.text).toContain("applied_tags: Question, Bug");
  });

  it("reopens an archived post for the edit, then archives it again", async () => {
    const rest = setup({ thread_metadata: { archived: true, locked: false } });
    const { call } = await connect(rest);
    const res = await call("edit_thread", { channel_id: POST, name: "New" });
    expect(bodies(rest)).toEqual([{ name: "New", archived: false }, { archived: true }]);
    expect(res.text).toContain("archived again");
  });

  it("leaves an archived post open when archived: false", async () => {
    const rest = setup({ thread_metadata: { archived: true, locked: false } });
    const { call } = await connect(rest);
    await call("edit_thread", { channel_id: POST, name: "New", archived: false });
    expect(bodies(rest)).toEqual([{ name: "New", archived: false }]);
  });

  it("archives and locks in one request", async () => {
    const rest = setup();
    const { call } = await connect(rest);
    await call("edit_thread", { channel_id: POST, locked: true, archived: true });
    expect(bodies(rest)).toEqual([{ locked: true, archived: true }]);
  });

  it("refuses tags on a thread outside a forum", async () => {
    const T = "700000000000000099";
    const rest = defaultRest().on("get", `/channels/${T}`, { ...post(T), parent_id: C1 });
    const { call } = await connect(rest);
    const res = await call("edit_thread", { channel_id: T, tags: ["Bug"] });
    expect(res.isError).toBe(true);
    expect(rest.writes()).toHaveLength(0);
  });

  it("refuses non-thread channels", async () => {
    const { call } = await connect(defaultRest());
    expect((await call("edit_thread", { channel_id: C1, name: "x" })).text).toContain("not a thread");
  });
});

describe("forum posts in create_thread and get_channel", () => {
  it("creates a post with tags resolved by name", async () => {
    const rest = defaultRest()
      .on("get", `/channels/${F}`, forum())
      .on("post", `/channels/${F}/threads`, (o: any) => post(POST, { applied_tags: o.body.applied_tags }));
    const { call } = await connect(rest);
    const res = await call("create_thread", { channel_id: F, name: "Crash", content: "It crashes", tags: ["bug"] });
    expect(bodies(rest)[0]?.applied_tags).toEqual([T_BUG]);
    expect(res.text).toContain("applied_tags: Bug");
  });

  it("enforces a forum's require_tag setting", async () => {
    const rest = defaultRest().on("get", `/channels/${F}`, forum({ flags: 16 }));
    const { call } = await connect(rest);
    const res = await call("create_thread", { channel_id: F, name: "x", content: "y" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("requires at least one tag");
  });

  it("shows a post's tags by name and a forum's tag list", async () => {
    const rest = defaultRest()
      .on("get", `/channels/${F}`, forum({ flags: 16 }))
      .on("get", `/channels/${POST}`, post(POST, { applied_tags: [T_Q], flags: 2 }));
    const { call } = await connect(rest);
    const postText = (await call("get_channel", { channel_id: POST })).text;
    expect(postText).toContain("applied_tags: Question");
    expect(postText).toContain("pinned: true");
    const forumText = (await call("get_channel", { channel_id: F })).text;
    expect(forumText).toContain(`🐛 Bug (id ${T_BUG})`);
    expect(forumText).toContain("require_tag: true");
  });
});
