import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import type { Config } from "../config.js";
import type { ChannelCache, RestLike } from "../discord.js";
import type { Guards } from "../guards.js";

export interface ToolContext {
  rest: RestLike;
  channels: ChannelCache;
  guards: Guards;
  config: Config;
}

export interface ToolDef<S extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  input: S;
  /** Write tools are not registered when DISCORD_READ_ONLY is set. */
  kind: "read" | "write" | "destructive";
  run(args: z.infer<z.ZodObject<S>>, ctx: ToolContext): Promise<string>;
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

export const confirm = z
  .boolean()
  .optional()
  .describe("Must be true. Only set it once the user has clearly asked for this deletion.");
