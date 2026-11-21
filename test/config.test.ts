import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";

const G = "111111111111111111";

describe("parseConfig", () => {
  it("parses a token, allowlist and read-only flag", () => {
    const c = parseConfig({ DISCORD_TOKEN: "Bot abc", DISCORD_ALLOWED_GUILDS: ` ${G} , 222222222222222222`, DISCORD_READ_ONLY: "true" });
    expect(c.token).toBe("abc");
    expect(c.allowedGuilds).toEqual(new Set([G, "222222222222222222"]));
    expect(c.readOnly).toBe(true);
  });

  it('accepts "*" as allow-all', () => {
    expect(parseConfig({ DISCORD_TOKEN: "t", DISCORD_ALLOWED_GUILDS: "*" }).allowedGuilds).toBe("all");
  });

  it("requires a token and an allowlist", () => {
    expect(() => parseConfig({ DISCORD_ALLOWED_GUILDS: G })).toThrow(/DISCORD_TOKEN/);
    expect(() => parseConfig({ DISCORD_TOKEN: "t" })).toThrow(/DISCORD_ALLOWED_GUILDS/);
  });

  it("rejects malformed guild IDs", () => {
    expect(() => parseConfig({ DISCORD_TOKEN: "t", DISCORD_ALLOWED_GUILDS: "my-server" })).toThrow(/invalid guild IDs/);
  });

  it("defaults read-only to false", () => {
    expect(parseConfig({ DISCORD_TOKEN: "t", DISCORD_ALLOWED_GUILDS: G }).readOnly).toBe(false);
  });
});
