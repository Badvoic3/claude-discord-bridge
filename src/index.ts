#!/usr/bin/env node
import { dirname } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CHANNEL_METHOD, type ChannelBridge } from "./channel/bridge.js";
import { type ChannelConfig, parseChannelConfig } from "./channel/config.js";
import { startGateway } from "./channel/gateway.js";
import { ListenerLock } from "./channel/lock.js";
import { type Config, loadEnvFile, parseConfig } from "./config.js";
import { createRest } from "./discord.js";
import { createServer } from "./server.js";

// stdout carries the MCP protocol; all logging goes to stderr.
const log = (msg: string) => process.stderr.write(`[discord-mcp] ${msg}\n`);

const channelMode = process.argv.includes("--channel") || /^(1|true|yes)$/i.test(process.env.DISCORD_CHANNEL ?? "");

async function main() {
  const envFile = loadEnvFile();
  let config: Config;
  let channelConfig: ChannelConfig | undefined;
  try {
    config = parseConfig(process.env);
    if (channelMode) channelConfig = parseChannelConfig(process.env);
  } catch (err) {
    log(`Configuration error: ${err instanceof Error ? err.message : String(err)}`);
    log("See .env.example.");
    process.exit(1);
  }

  const rest = createRest(config.token);
  let bridge: ChannelBridge | undefined;
  const server = createServer(
    config,
    rest,
    channelConfig && { config: channelConfig, onBridge: (b) => (bridge = b) },
    log,
  );

  let stopGateway: (() => Promise<void>) | undefined;
  // Keep the lock next to the access file, not in $TMPDIR: processes started
  // with different environments must still see the same lock.
  const lock = channelMode && channelConfig ? new ListenerLock(config.token, dirname(channelConfig.accessFile)) : undefined;
  let shuttingDown = false;
  const shutdown = async (why: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`shutting down (${why})`);
    await stopGateway?.().catch(() => {});
    lock?.release();
    process.exit(0);
  };
  server.server.onclose = () => void shutdown("client disconnected");
  process.stdin.on("end", () => void shutdown("stdin closed"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("exit", () => lock?.release());

  await server.connect(new StdioServerTransport());

  const guilds = config.allowedGuilds === "all" ? "all guilds" : `${config.allowedGuilds.size} allowed guild(s)`;
  log(`ready — ${guilds}${config.readOnly ? ", read-only" : ""}${envFile ? `, env from ${envFile}` : ""}`);

  if (channelMode && bridge && lock) {
    const owner = lock.acquire();
    if (owner !== null) {
      const text = `Another Claude Code session (pid ${owner}) is already listening for this Discord bot, so this session will NOT receive Discord messages. Close that session first.`;
      log(text);
      // Tell Claude too, once the client is ready to receive notifications.
      server.server.oninitialized = () => {
        void server.server
          .notification({ method: CHANNEL_METHOD, params: { content: text, meta: { kind: "bridge_status" } } } as never)
          .catch(() => {});
      };
      return;
    }
    try {
      stopGateway = await startGateway(config.token, rest, bridge, log);
      log(`channel mode on — ${channelConfig!.users.size} allowed sender(s)`);
    } catch (err) {
      log(`could not connect to the Discord gateway: ${err instanceof Error ? err.message : String(err)}`);
      lock.release();
    }
  }
}

main().catch((err) => {
  log(`fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  process.exit(1);
});
