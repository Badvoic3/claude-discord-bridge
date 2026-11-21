import { ToolError } from "./discord.js";

/** Unicode emoji → { id: null, name: "👍" }; custom → { id, name }. */
export interface ParsedEmoji {
  id: string | null;
  name: string;
}

/** Accepts 👍, name:id, <:name:id>, <a:name:id>. */
export function parseEmoji(input: string): ParsedEmoji {
  const s = input.trim();
  const custom = /^(?:<a?:|:)?([\w~]{2,32}):(\d{17,20})>?$/.exec(s);
  if (custom) return { id: custom[2]!, name: custom[1]! };
  if (!s || s.length > 32 || /[\s/<>:]/.test(s)) {
    throw new ToolError(`Not a valid emoji: ${JSON.stringify(input)}. Use a unicode emoji or name:id.`);
  }
  return { id: null, name: s };
}

/** URL-encoded form for reaction routes. */
export function encodeEmoji(input: string): string {
  const e = parseEmoji(input);
  return encodeURIComponent(e.id ? `${e.name}:${e.id}` : e.name);
}

/** Shape used by forum tags and default reactions: custom emoji by id, unicode by name. */
export function toForumEmoji(input: string): { emoji_id: string | null; emoji_name: string | null } {
  const e = parseEmoji(input);
  return e.id ? { emoji_id: e.id, emoji_name: null } : { emoji_id: null, emoji_name: e.name };
}

export function showForumEmoji(e: { emoji_id?: string | null; emoji_name?: string | null } | null | undefined): string {
  if (!e) return "";
  if (e.emoji_id) return `<:emoji:${e.emoji_id}>`;
  return e.emoji_name ?? "";
}
