import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { PermissionFlagsBits } from "discord-api-types/v10";
import * as z from "zod";
import type { ChannelBridge } from "../channel/bridge.js";
import type { Config } from "../config.js";
import type { ChannelCache, RestLike, Secrets } from "../discord.js";
import type { Guards } from "../guards.js";

/** Who a tool call is for. "local" = the person at the terminal (or normal, non-channel mode). */
export type Actor =
  | { kind: "local" }
  | { kind: "owner"; id: string }
  /** `assumed` explains why a member's permissions are used when Claude named an owner or nobody. */
  | { kind: "member"; id: string; name: string; assumed?: string };

/** Per-call permission checks. Only members are restricted; owners and local act with the bot's own rights. */
export interface Access {
  actor: Actor;
  /** Throw a ToolError if a member lacks any of `required` in the guild (channelId null) or channel. */
  require(guildId: string, channelId: string | null, required: bigint, action: string): Promise<void>;
  /** Drop channels a member can't see. */
  visible<T extends { id: string; permission_overwrites?: unknown }>(guildId: string, list: T[]): Promise<T[]>;
  /** Throw a ToolError if a member's highest role isn't above `position` (Discord's role hierarchy). */
  requireAbove(guildId: string, position: number, action: string): Promise<void>;
  /** Throw a ToolError if a member can't moderate `targetId`: their highest role must be above the target's, and never a bridge owner. */
  requireOutranks(guildId: string, targetId: string, action: string): Promise<void>;
}

export const LOCAL_ACCESS: Access = {
  actor: { kind: "local" },
  require: async () => {},
  visible: async (_g, list) => list,
  requireAbove: async () => {},
  requireOutranks: async () => {},
};

export interface ToolContext {
  rest: RestLike;
  channels: ChannelCache;
  guards: Guards;
  config: Config;
  access: Access;
  /** Tokens the secret guard blocks; tools add webhook tokens they look up. */
  secrets: Secrets;
  /** Present only in channel mode. */
  bridge?: ChannelBridge;
}

/** Rich results (e.g. an image). Most tools just return a string. */
export type ToolContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

export interface ToolDef<S extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  input: S;
  /** Write tools are not registered when DISCORD_READ_ONLY is set. */
  kind: "read" | "write" | "destructive";
  run(args: z.infer<z.ZodObject<S>>, ctx: ToolContext): Promise<string | ToolContent[]>;
}

/** Identity helper that keeps `args` typed from `input`, then erases the generic for the registry. */
export function defineTool<S extends z.ZodRawShape>(def: ToolDef<S>): ToolDef {
  return def as unknown as ToolDef;
}

export function annotationsFor(def: ToolDef): ToolAnnotations {
  return {
    title: def.title,
    readOnlyHint: def.kind === "read",
    destructiveHint: def.kind === "destructive",
    idempotentHint: def.kind === "read",
    openWorldHint: true,
  };
}

// Shared input fields
export const id = (what: string) =>
  z.string().regex(/^\d{17,20}$/, "must be a Discord ID (17–20 digits)").describe(`${what} ID (snowflake)`);

export const reason = z
  .string()
  .max(400)
  .optional()
  .describe("Short reason, recorded in the Discord audit log");

/** Permission names as Discord's API docs spell them in camel case, e.g. SendMessages. */
export const permissionNames = z
  .array(z.enum(Object.keys(PermissionFlagsBits) as [keyof typeof PermissionFlagsBits, ...(keyof typeof PermissionFlagsBits)[]]))
  .max(60);

export function permissionBits(names: readonly (keyof typeof PermissionFlagsBits)[] | undefined): bigint {
  return (names ?? []).reduce((acc, n) => acc | PermissionFlagsBits[n], 0n);
}

export const confirm = z
  .boolean()
  .optional()
  .describe("Must be true. Only set it once the user has clearly asked for this deletion.");
