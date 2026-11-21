#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadEnvFile, parseConfig } from "./config.js";
import { createRest } from "./discord.js";
import { createServer } from "./server.js";

// stdout carries the MCP protocol; all logging goes to stderr.
const log = (msg: string) => process.stderr.write(`[discord-mcp] ${msg}\n`);

async function main() {
  const envFile = loadEnvFile();
  let config;
  try {
    config = parseConfig(process.env);
  } catch (err) {
    log(`Configuration error: ${err instanceof Error ? err.message : String(err)}`);
    log("Set DISCORD_TOKEN and DISCORD_ALLOWED_GUILDS (see .env.example).");
    process.exit(1);
  }

  const server = createServer(config, createRest(config.token));
  await server.connect(new StdioServerTransport());

  const guilds = config.allowedGuilds === "all" ? "all guilds" : `${config.allowedGuilds.size} allowed guild(s)`;
  log(`ready — ${guilds}${config.readOnly ? ", read-only" : ""}${envFile ? `, env from ${envFile}` : ""}`);
}

main().catch((err) => {
  log(`fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  process.exit(1);
});
