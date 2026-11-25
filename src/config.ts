import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export interface Config {
  token: string;
  /** Guild IDs the bot may act in, or "all" when DISCORD_ALLOWED_GUILDS="*". */
  allowedGuilds: ReadonlySet<string> | "all";
  readOnly: boolean;
  /** Members may attach local files only from inside this folder. Defaults to the working directory. */
  filesRoot?: string;
}

const SNOWFLAKE = /^\d{17,20}$/;

const envSchema = z.object({
  DISCORD_TOKEN: z
    .string({ error: "DISCORD_TOKEN is not set" })
    .trim()
    .min(1, "DISCORD_TOKEN is empty"),
  DISCORD_ALLOWED_GUILDS: z
    .string({
      error:
        'DISCORD_ALLOWED_GUILDS is not set. Use a comma-separated list of guild IDs, or "*" to allow every guild the bot is in.',
    })
    .trim()
    .min(1, "DISCORD_ALLOWED_GUILDS is empty"),
  DISCORD_READ_ONLY: z.string().optional(),
});

/**
 * Load a .env file into process.env. Variables already set (e.g. by the MCP
 * client's config) are not overridden. Claude starts the server from an
 * arbitrary cwd, so the default path is <project root>/.env, not ./.env.
 * DISCORD_ENV_FILE overrides the path.
 */
export function loadEnvFile(): string | undefined {
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const candidate = process.env.DISCORD_ENV_FILE ?? resolve(projectRoot, ".env");
  if (!existsSync(candidate)) return undefined;
  process.loadEnvFile(candidate);
  return candidate;
}

export function parseConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(parsed.error.issues.map((i) => i.message).join("; "));
  }
  const { DISCORD_TOKEN, DISCORD_ALLOWED_GUILDS, DISCORD_READ_ONLY } = parsed.data;

  let allowedGuilds: Config["allowedGuilds"];
  if (DISCORD_ALLOWED_GUILDS === "*") {
    allowedGuilds = "all";
  } else {
    const ids = DISCORD_ALLOWED_GUILDS.split(",").map((s) => s.trim()).filter(Boolean);
    const bad = ids.filter((id) => !SNOWFLAKE.test(id));
    if (bad.length > 0 || ids.length === 0) {
      throw new Error(
        `DISCORD_ALLOWED_GUILDS contains invalid guild IDs: ${bad.join(", ") || "(none given)"}`,
      );
    }
    allowedGuilds = new Set(ids);
  }

  const readOnly = ["1", "true", "yes"].includes((DISCORD_READ_ONLY ?? "").trim().toLowerCase());

  const filesRoot = env.DISCORD_FILES_ROOT?.trim() || undefined;
  return { token: DISCORD_TOKEN.replace(/^Bot\s+/i, ""), allowedGuilds, readOnly, ...(filesRoot && { filesRoot }) };
}
