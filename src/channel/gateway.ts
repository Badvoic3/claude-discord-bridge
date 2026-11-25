import type { REST } from "@discordjs/rest";
import { WebSocketManager, WebSocketShardEvents } from "@discordjs/ws";
import { GatewayDispatchEvents, GatewayIntentBits } from "discord-api-types/v10";
import type { ChannelBridge } from "./bridge.js";

export const GATEWAY_INTENTS =
  GatewayIntentBits.Guilds |
  GatewayIntentBits.GuildMessages |
  GatewayIntentBits.DirectMessages |
  GatewayIntentBits.MessageContent;

const CLOSE_HINTS: Record<number, string> = {
  4004: "Authentication failed: check DISCORD_TOKEN.",
  4013: "Invalid intents.",
  4014: "Disallowed intents: turn on Message Content Intent in the Developer Portal → Bot → Privileged Gateway Intents.",
};

/** Connect to the Discord gateway and feed message events to the bridge. Returns a stop function. */
export async function startGateway(
  token: string,
  rest: REST,
  bridge: ChannelBridge,
  log: (msg: string) => void,
): Promise<() => Promise<void>> {
  const manager = new WebSocketManager({ token, intents: GATEWAY_INTENTS, rest });

  manager.on(WebSocketShardEvents.Ready, (data) => bridge.onReady(data));
  manager.on(WebSocketShardEvents.Dispatch, (payload) => {
    if (payload.t !== GatewayDispatchEvents.MessageCreate) return;
    bridge.onMessage(payload.d).then(
      (result) => {
        if (result === "forwarded" || result.startsWith("verdict")) log(`message ${payload.d.id}: ${result}`);
      },
      (err) => log(`failed to handle message ${payload.d.id}: ${err instanceof Error ? err.message : String(err)}`),
    );
  });
  let stopping = false;
  manager.on(WebSocketShardEvents.Closed, (code) => {
    if (stopping) return;
    const hint = CLOSE_HINTS[code];
    log(`gateway closed (${code})${hint ? `: ${hint}` : ", reconnecting"}`);
  });
  manager.on(WebSocketShardEvents.Error, (err) => log(`gateway error: ${err.message}`));

  await manager.connect();
  return async () => {
    stopping = true;
    await manager.destroy();
  };
}
