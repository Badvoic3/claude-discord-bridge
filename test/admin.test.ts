import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PermissionFlagsBits as P } from "discord-api-types/v10";
import { beforeAll, describe, expect, it } from "vitest";
import { BOT, chatRest, connectChannel, EVERYONE_PERMS, from, MEMBER, MSG, OWNER, STRANGER, withGuild } from "./channel-helpers.js";
import { baseConfig, C1, connect, defaultRest, discordError, type FakeRest, G1, G2, textChannel } from "./helpers.js";

const MEMBER_ROLE = "930000000000000001"; // position 3
const LOW_ROLE = "930000000000000002"; // position 1
const HIGH_ROLE = "930000000000000003"; // position 5
const VOICE = "940000000000000001";
const EVENT = "950000000000000001";
const EMOJI = "960000000000000001";

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "bridge-admin-"));
  writeFileSync(join(root, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(join(root, "big.png"), Buffer.alloc(300 * 1024));
});
const config = () => ({ ...baseConfig, filesRoot: root });

/** A snowflake for a time `ago` ms in the past. */
const idAt = (ago: number) => String((BigInt(Date.now() - ago) - 1420070400000n) << 22n);
const DAY = 24 * 60 * 60 * 1000;

/** MEMBER has MEMBER_ROLE (position 3) with `extra`; STRANGER has LOW_ROLE or `strangerRoles`. */
function guild(rest: FakeRest, extra: bigint, strangerRoles = [LOW_ROLE]): FakeRest {
  return withGuild(rest, [MEMBER_ROLE])
    .on("get", `/guilds/${G1}`, {
      id: G1,
      owner_id: "123123123123123123",
      roles: [
        { id: G1, permissions: String(EVERYONE_PERMS), position: 0 },
        { id: LOW_ROLE, permissions: "0", position: 1 },
        { id: MEMBER_ROLE, permissions: String(extra), position: 3 },
        { id: HIGH_ROLE, permissions: "0", position: 5 },
      ],
    })
    .on("get", `/guilds/${G1}/members/${STRANGER}`, { roles: strangerRoles, user: { id: STRANGER } })
    .on("get", `/guilds/${G1}/members/${OWNER}`, { roles: [HIGH_ROLE], user: { id: OWNER } });
}

async function asMember(rest: FakeRest) {
  const ch = await connectChannel(rest, { config: config() });
  await ch.bridge.onMessage(from(MEMBER));
  const call = (name: string, args: Record<string, unknown>) => ch.call(name, { ...args, requested_by: MEMBER });
  return { ...ch, call };
}

const body = (rest: FakeRest, method: string, route: string) =>
  rest.calls.filter((c) => c.method === method && c.route === route).at(-1)?.options as { body: any; files?: unknown[]; query?: URLSearchParams } | undefined;

describe("message extras", () => {
  it("bulk-deletes by ID, skipping messages older than 14 days, and needs confirm", async () => {
    const rest = defaultRest().on("post", `/channels/${C1}/messages/bulk-delete`, undefined);
    const { call } = await connect(rest);
    const ids = [idAt(DAY), idAt(2 * DAY), idAt(20 * DAY)];
    expect((await call("bulk_delete_messages", { channel_id: C1, message_ids: ids })).text).toContain("confirm: true");
    const res = await call("bulk_delete_messages", { channel_id: C1, message_ids: ids, confirm: true });
    expect(res.text).toContain("Deleted 2 message(s). Skipped 1 older than 14 days.");
    expect(body(rest, "post", `/channels/${C1}/messages/bulk-delete`)?.body).toEqual({ messages: ids.slice(0, 2) });
  });

  it("bulk-deletes the last N messages from one user", async () => {
    const mine = idAt(1000);
    const rest = defaultRest()
      .on("get", `/channels/${C1}/messages`, [
        { id: mine, author: { id: STRANGER } },
        { id: idAt(2000), author: { id: OWNER } },
      ])
      .on("delete", `/channels/${C1}/messages/${mine}`, undefined);
    const { call } = await connect(rest);
    const res = await call("bulk_delete_messages", { channel_id: C1, last: 10, from_user_id: STRANGER, confirm: true });
    expect(res.text).toContain("Deleted 1 message(s)");
    expect(rest.writes().map((c) => c.route)).toEqual([`/channels/${C1}/messages/${mine}`]);
  });

  it("adds files to an edited message and keeps the old ones", async () => {
    const rest = defaultRest()
      .on("get", `/channels/${C1}/messages/${MSG}`, { id: MSG, attachments: [{ id: "970000000000000001" }] })
      .on("patch", `/channels/${C1}/messages/${MSG}`, { id: MSG, author: { username: "bot" }, content: "", attachments: [] });
    const { call } = await connect(rest, config());
    expect((await call("edit_message", { channel_id: C1, message_id: MSG, files: [{ path: "logo.png" }] })).isError).toBe(false);
    const sent = body(rest, "patch", `/channels/${C1}/messages/${MSG}`)!;
    expect(sent.body.attachments).toEqual([{ id: "970000000000000001" }, { id: 0, filename: "logo.png" }]);
    expect(sent.files).toHaveLength(1);
    await call("edit_message", { channel_id: C1, message_id: MSG, keep_attachments: false });
    expect(body(rest, "patch", `/channels/${C1}/messages/${MSG}`)!.body.attachments).toEqual([]);
  });

  it("sends stickers and publishes announcements", async () => {
    const rest = defaultRest()
      .on("post", `/channels/${C1}/messages`, { id: MSG })
      .on("post", `/channels/${C1}/messages/${MSG}/crosspost`, {});
    const { call } = await connect(rest);
    await call("send_message", { channel_id: C1, sticker_ids: ["980000000000000001"] });
    expect(body(rest, "post", `/channels/${C1}/messages`)?.body.sticker_ids).toEqual(["980000000000000001"]);
    expect((await call("crosspost_message", { channel_id: C1, message_id: MSG })).text).toContain("Published");
  });

  it("DMs people in allowed servers, never for members", async () => {
    const DMC = "990000000000000001";
    const rest = guild(chatRest(), 0n)
      .on("post", "/users/@me/channels", { id: DMC, type: 1 })
      .on("post", `/channels/${DMC}/messages`, { id: MSG });
    const owner = await connect(rest, config());
    expect((await owner.call("send_dm", { user_id: STRANGER, content: "hi", files: [{ path: "logo.png" }] })).text).toContain("Sent DM");
    expect(body(rest, "post", `/channels/${DMC}/messages`)?.files).toHaveLength(1);
    rest.on("get", `/guilds/${G1}/members/${"888888888888888888"}`, () => {
      throw discordError(10007, 404, "Unknown Member");
    });
    expect((await owner.call("send_dm", { user_id: "888888888888888888", content: "hi" })).text).toContain("isn't in any server");
    const { call } = await asMember(rest);
    expect((await call("send_dm", { user_id: STRANGER, content: "spam" })).text).toContain("Members can't make the bot DM");
  });
});

describe("moderation", () => {
  const kick = (rest: FakeRest) => rest.on("delete", `/guilds/${G1}/members/${STRANGER}`, undefined);

  it("times people out and lifts it", async () => {
    const rest = guild(defaultRest(), 0n).on("patch", `/guilds/${G1}/members/${STRANGER}`, undefined);
    const { call } = await connect(rest);
    expect((await call("timeout_member", { guild_id: G1, user_id: STRANGER, minutes: 60 })).text).toContain("Timed out");
    const until = Date.parse(body(rest, "patch", `/guilds/${G1}/members/${STRANGER}`)!.body.communication_disabled_until);
    expect(Math.abs(until - Date.now() - 3_600_000)).toBeLessThan(5000);
    await call("timeout_member", { guild_id: G1, user_id: STRANGER, minutes: 0 });
    expect(body(rest, "patch", `/guilds/${G1}/members/${STRANGER}`)!.body).toEqual({ communication_disabled_until: null });
  });

  it("kicks and bans only with confirm", async () => {
    const rest = kick(guild(defaultRest(), 0n)).on("put", `/guilds/${G1}/bans/${STRANGER}`, undefined);
    const { call } = await connect(rest);
    expect((await call("kick_member", { guild_id: G1, user_id: STRANGER })).text).toContain("confirm: true");
    expect((await call("kick_member", { guild_id: G1, user_id: STRANGER, confirm: true })).text).toContain("Kicked");
    await call("ban_member", { guild_id: G1, user_id: STRANGER, delete_message_hours: 24, confirm: true });
    expect(body(rest, "put", `/guilds/${G1}/bans/${STRANGER}`)!.body).toEqual({ delete_message_seconds: 86400 });
  });

  it("members need the permission, and must outrank the target", async () => {
    const noPerm = await asMember(kick(guild(chatRest(), 0n)));
    expect((await noPerm.call("kick_member", { guild_id: G1, user_id: STRANGER, confirm: true })).text).toContain("Kick Members");

    const lower = await asMember(kick(guild(chatRest(), P.KickMembers)));
    expect((await lower.call("kick_member", { guild_id: G1, user_id: STRANGER, confirm: true })).text).toContain("Kicked");

    const equal = await asMember(kick(guild(chatRest(), P.KickMembers, [MEMBER_ROLE])));
    expect((await equal.call("kick_member", { guild_id: G1, user_id: STRANGER, confirm: true })).text).toContain("isn't above that person's");
  });

  it("members can never moderate the bot's owner", async () => {
    // Even with a role above the owner's.
    const rest = guild(chatRest(), P.BanMembers | P.ModerateMembers).on("get", `/guilds/${G1}/members/${OWNER}`, { roles: [], user: { id: OWNER } });
    const { call } = await asMember(rest);
    expect((await call("ban_member", { guild_id: G1, user_id: OWNER, confirm: true })).text).toContain("bot's owner");
    expect((await call("timeout_member", { guild_id: G1, user_id: OWNER, minutes: 10 })).text).toContain("bot's owner");
  });

  it("nicknames: own needs Change Nickname, others need Manage Nicknames; the bot's own uses @me", async () => {
    const rest = guild(chatRest(), P.ChangeNickname)
      .on("get", "/users/@me", { id: BOT })
      .on("patch", `/guilds/${G1}/members/${MEMBER}`, undefined)
      .on("patch", `/guilds/${G1}/members/@me`, undefined);
    const { call } = await asMember(rest);
    expect((await call("set_nickname", { guild_id: G1, user_id: MEMBER, nickname: "Al" })).isError).toBe(false);
    expect((await call("set_nickname", { guild_id: G1, user_id: STRANGER, nickname: "x" })).text).toContain("Manage Nicknames");
    const owner = await connect(rest);
    await owner.call("set_nickname", { guild_id: G1, user_id: BOT, nickname: "Helper" });
    expect(body(rest, "patch", `/guilds/${G1}/members/@me`)!.body).toEqual({ nick: "Helper" });
  });

  it("members with Manage Nicknames still can't rename someone at their level", async () => {
    const rest = guild(chatRest(), P.ManageNicknames, [MEMBER_ROLE]).on("get", "/users/@me", { id: BOT });
    const { call } = await asMember(rest);
    expect((await call("set_nickname", { guild_id: G1, user_id: STRANGER, nickname: "x" })).text).toContain("isn't above that person's");
  });

  it("explains Server Members Intent when listing members is refused", async () => {
    const rest = defaultRest().on("get", `/guilds/${G1}/members`, () => {
      throw discordError(50001, 403, "Missing Access");
    });
    const { call } = await connect(rest);
    expect((await call("list_members", { guild_id: G1 })).text).toContain("Server Members Intent");
  });
});

describe("roles", () => {
  const roles = (rest: FakeRest) =>
    rest
      .on("get", `/guilds/${G1}/roles`, [
        { id: G1, name: "@everyone", position: 0 },
        { id: LOW_ROLE, name: "low", position: 1 },
        { id: MEMBER_ROLE, name: "mod", position: 3 },
        { id: HIGH_ROLE, name: "admin", position: 5 },
      ])
      .on("post", `/guilds/${G1}/roles`, (o: any) => ({ id: "931000000000000001", ...o.body }))
      .on("patch", `/guilds/${G1}/roles/${LOW_ROLE}`, (o: any) => ({ id: LOW_ROLE, name: o.body.name ?? "low" }))
      .on("patch", `/guilds/${G1}/roles`, [])
      .on("delete", `/guilds/${G1}/roles/${LOW_ROLE}`, undefined);

  it("creates roles with named permissions", async () => {
    const rest = roles(defaultRest());
    const { call } = await connect(rest);
    await call("create_role", { guild_id: G1, name: "helpers", color: 0xe91e63, permissions: ["SendMessages", "ManageMessages"] });
    expect(body(rest, "post", `/guilds/${G1}/roles`)!.body).toEqual({
      name: "helpers",
      color: 0xe91e63,
      permissions: String(P.SendMessages | P.ManageMessages),
    });
  });

  it("members can't hand out permissions they don't have, or touch roles above them", async () => {
    const { call } = await asMember(roles(guild(chatRest(), P.ManageRoles | P.SendMessages)));
    expect((await call("create_role", { guild_id: G1, name: "x", permissions: ["SendMessages"] })).isError).toBe(false);
    expect((await call("create_role", { guild_id: G1, name: "x", permissions: ["Administrator"] })).isError).toBe(true);
    expect((await call("edit_role", { guild_id: G1, role_id: LOW_ROLE, name: "renamed" })).isError).toBe(false);
    expect((await call("edit_role", { guild_id: G1, role_id: LOW_ROLE, position: 6 })).text).toContain("isn't above");
    expect((await call("delete_role", { guild_id: G1, role_id: HIGH_ROLE, confirm: true })).text).toContain("isn't above");
  });

  it("moves roles and deletes only with confirm", async () => {
    const rest = roles(defaultRest());
    const { call } = await connect(rest);
    await call("edit_role", { guild_id: G1, role_id: LOW_ROLE, position: 2 });
    expect(body(rest, "patch", `/guilds/${G1}/roles`)!.body).toEqual([{ id: LOW_ROLE, position: 2 }]);
    expect((await call("delete_role", { guild_id: G1, role_id: LOW_ROLE })).text).toContain("confirm: true");
    expect((await call("delete_role", { guild_id: G1, role_id: G1, confirm: true })).text).toContain("@everyone");
    expect((await call("delete_role", { guild_id: G1, role_id: LOW_ROLE, confirm: true })).text).toContain("Deleted role @low");
  });
});

describe("channel permissions", () => {
  it("writes an overwrite, e.g. a private channel", async () => {
    const rest = defaultRest().on("put", `/channels/${C1}/permissions/${G1}`, undefined);
    const { call } = await connect(rest);
    const res = await call("set_channel_permissions", { channel_id: C1, target_id: G1, target_type: "role", deny: ["ViewChannel"] });
    expect(res.text).toContain("@everyone");
    expect(body(rest, "put", `/channels/${C1}/permissions/${G1}`)!.body).toEqual({ type: 0, allow: "0", deny: String(P.ViewChannel) });
    expect((await call("set_channel_permissions", { channel_id: C1, target_id: G1, target_type: "role", allow: ["SendMessages"], deny: ["SendMessages"] })).text).toContain(
      "both allowed and denied",
    );
  });

  it("members need Manage Roles in the channel and every permission they set", async () => {
    const rest = guild(chatRest(), P.ManageRoles).on("put", `/channels/${C1}/permissions/${STRANGER}`, undefined);
    const { call } = await asMember(rest);
    expect((await call("set_channel_permissions", { channel_id: C1, target_id: STRANGER, target_type: "member", allow: ["SendMessages"] })).isError).toBe(false);
    expect((await call("set_channel_permissions", { channel_id: C1, target_id: STRANGER, target_type: "member", allow: ["ManageChannels"] })).text).toContain(
      "Manage Channels",
    );
  });
});

describe("invites, events, emojis, audit log", () => {
  it("creates invites with expiry in seconds, and won't revoke other servers' invites", async () => {
    const rest = defaultRest()
      .on("post", `/channels/${C1}/invites`, { code: "AbC123", channel: { name: "general" }, max_age: 7200, uses: 0 })
      .on("get", "/invites/Other1", { code: "Other1", guild: { id: G2 }, channel: { id: "200000000000000002" } });
    const { call } = await connect(rest);
    expect((await call("create_invite", { channel_id: C1, max_age_hours: 2, max_uses: 5 })).text).toContain("https://discord.gg/AbC123");
    expect(body(rest, "post", `/channels/${C1}/invites`)!.body).toMatchObject({ max_age: 7200, max_uses: 5 });
    expect((await call("delete_invite", { code: "Other1", confirm: true })).text).toContain("not in DISCORD_ALLOWED_GUILDS");
  });

  it("creates voice and external events", async () => {
    const rest = defaultRest()
      .on("get", `/channels/${VOICE}`, textChannel(VOICE, G1, { type: 2 }))
      .on("post", `/guilds/${G1}/scheduled-events`, (o: any) => ({ id: EVENT, status: 1, ...o.body }));
    const { call } = await connect(rest, config());
    const start = "2026-12-01T19:00:00+07:00";
    expect((await call("create_event", { guild_id: G1, name: "Game night", start, location: "Bangkok" })).text).toContain("need an end");
    await call("create_event", { guild_id: G1, name: "Game night", start, channel_id: VOICE, image: { path: "logo.png" } });
    const sent = body(rest, "post", `/guilds/${G1}/scheduled-events`)!.body;
    expect(sent).toMatchObject({ entity_type: 2, channel_id: VOICE, privacy_level: 2 });
    expect(sent.image).toMatch(/^data:image\/png;base64,/);
    await call("create_event", { guild_id: G1, name: "Meetup", start, end: "2026-12-01T21:00:00+07:00", location: "Bangkok" });
    expect(body(rest, "post", `/guilds/${G1}/scheduled-events`)!.body).toMatchObject({ entity_type: 3, entity_metadata: { location: "Bangkok" } });
  });

  it("lets a member edit their own event with Create Events, but not others'", async () => {
    const rest = guild(chatRest(), P.CreateEvents)
      .on("get", `/guilds/${G1}/scheduled-events/${EVENT}`, { id: EVENT, creator_id: MEMBER, name: "e", status: 1 })
      .on("patch", `/guilds/${G1}/scheduled-events/${EVENT}`, { id: EVENT, name: "e", status: 4 });
    const { call } = await asMember(rest);
    expect((await call("edit_event", { guild_id: G1, event_id: EVENT, status: "canceled" })).isError).toBe(false);
    expect(body(rest, "patch", `/guilds/${G1}/scheduled-events/${EVENT}`)!.body).toEqual({ status: 4 });
    rest.on("get", `/guilds/${G1}/scheduled-events/${EVENT}`, { id: EVENT, creator_id: STRANGER, name: "e" });
    expect((await call("edit_event", { guild_id: G1, event_id: EVENT, name: "x" })).text).toContain("Manage Events");
  });

  it("adds emojis from a file, refusing oversized images", async () => {
    const rest = defaultRest().on("post", `/guilds/${G1}/emojis`, (o: any) => ({ id: EMOJI, name: o.body.name }));
    const { call } = await connect(rest, config());
    expect((await call("create_emoji", { guild_id: G1, name: "party", image: { path: "logo.png" } })).text).toContain(`party:${EMOJI}`);
    expect(body(rest, "post", `/guilds/${G1}/emojis`)!.body.image).toMatch(/^data:image\/png;base64,/);
    expect((await call("create_emoji", { guild_id: G1, name: "huge", image: { path: "big.png" } })).text).toContain("under 256 KB");
  });

  it("reads the audit log with filters; members need View Audit Log", async () => {
    const rest = guild(chatRest(), 0n).on("get", `/guilds/${G1}/audit-logs`, {
      audit_log_entries: [{ id: idAt(1000), action_type: 22, user_id: OWNER, target_id: STRANGER, reason: "spam" }],
      users: [{ id: OWNER, username: "boss" }, { id: STRANGER, username: "eve" }],
    });
    const owner = await connect(rest);
    const res = await owner.call("read_audit_log", { guild_id: G1, action: "MemberBanAdd" });
    expect(res.text).toContain("boss: MemberBanAdd → eve");
    expect(body(rest, "get", `/guilds/${G1}/audit-logs`)!.query?.get("action_type")).toBe("22");
    const { call } = await asMember(rest);
    expect((await call("read_audit_log", { guild_id: G1 })).text).toContain("View Audit Log");
  });
});
