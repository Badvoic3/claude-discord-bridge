import { DiscordAPIError, type RequestData, type RouteLike } from "@discordjs/rest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Config } from "../src/config.js";
import type { RestLike } from "../src/discord.js";
import { createServer } from "../src/server.js";

export const G1 = "111111111111111111"; // allowed guild
export const G2 = "222222222222222222"; // not allowed
export const C1 = "100000000000000001"; // text channel in G1
export const C2 = "200000000000000002"; // text channel in G2
export const M1 = "300000000000000003";

type Method = "get" | "post" | "patch" | "put" | "delete";
type Handler = (options?: RequestData) => unknown;

export interface Call {
  method: Method;
  route: string;
  options?: RequestData;
}

/** Records every call; routes are matched exactly as "METHOD /path". */
export class FakeRest implements RestLike {
  calls: Call[] = [];
  private handlers = new Map<string, Handler>();

  on(method: Method, route: string, handler: Handler | unknown): this {
    this.handlers.set(`${method} ${route}`, typeof handler === "function" ? (handler as Handler) : () => handler);
    return this;
  }

  private async handle(method: Method, route: RouteLike, options?: RequestData) {
    this.calls.push({ method, route, ...(options && { options }) });
    const h = this.handlers.get(`${method} ${route}`);
    if (!h) throw new Error(`FakeRest: no handler for ${method.toUpperCase()} ${route}`);
    return h(options);
  }

  get = (r: RouteLike, o?: RequestData) => this.handle("get", r, o);
  post = (r: RouteLike, o?: RequestData) => this.handle("post", r, o);
  patch = (r: RouteLike, o?: RequestData) => this.handle("patch", r, o);
  put = (r: RouteLike, o?: RequestData) => this.handle("put", r, o);
  delete = (r: RouteLike, o?: RequestData) => this.handle("delete", r, o);

  writes(): Call[] {
    return this.calls.filter((c) => c.method !== "get");
  }
}

export function discordError(code: number, status: number, message: string): DiscordAPIError {
  return new DiscordAPIError({ code, message }, code, status, "POST", "https://discord.com/api/v10/x", {});
}

export function textChannel(id: string, guildId: string, extra: Record<string, unknown> = {}) {
  return { id, guild_id: guildId, name: `chan-${id.slice(-2)}`, type: 0, position: 0, ...extra };
}

export const baseConfig: Config = { token: "x", allowedGuilds: new Set([G1]), readOnly: false };

/** A FakeRest that knows C1 (allowed guild) and C2 (other guild). */
export function defaultRest(): FakeRest {
  return new FakeRest()
    .on("get", `/channels/${C1}`, textChannel(C1, G1))
    .on("get", `/channels/${C2}`, textChannel(C2, G2));
}

export async function connect(rest: RestLike, config: Config = baseConfig) {
  const server = createServer(config, rest);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(serverT), client.connect(clientT)]);

  async function call(name: string, args: Record<string, unknown> = {}) {
    const res = await client.callTool({ name, arguments: args });
    const content = res.content as { type: string; text: string }[];
    return { text: content.map((c) => c.text).join("\n"), isError: res.isError === true };
  }

  return { client, call };
}
