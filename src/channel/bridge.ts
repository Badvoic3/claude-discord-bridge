import {
  type APIChannel,
  type APIMessage,
  type GatewayMessageCreateDispatchData,
  type GatewayReadyDispatchData,
  Routes,
} from "discord-api-types/v10";
import type { RestLike } from "../discord.js";
import { encodeEmoji } from "../emoji.js";
import { allowedMentions, type Guards } from "../guards.js";
import type { AccessStore, Role } from "./access.js";
import { parseCommand, runCommand } from "./commands.js";
import type { ChannelConfig } from "./config.js";

export const CHANNEL_METHOD = "notifications/claude/channel";
export const PERMISSION_REQUEST_METHOD = "notifications/claude/channel/permission_request";
export const PERMISSION_VERDICT_METHOD = "notifications/claude/channel/permission";

/** From the Claude Code channels reference: "yes abcde" / "n abcde". IDs are a–z without l. */
export const PERMISSION_REPLY_RE = /^\s*(y|yes|n|no)\s+([a-km-z]{5})\s*$/i;

export const SEEN_EMOJI = "👀";

export interface PermissionRequest {
  request_id: string;
  tool_name: string;
  description: string;
  input_preview: string;
}

export interface Activity {
  userId: string;
  name: string;
  role: Role;
  chatId: string;
  at: number;
}

type Notify = (method: string, params: Record<string, unknown>) => Promise<void>;
type Log = (msg: string) => void;

/**
 * Turns Discord gateway events into Claude Code channel notifications, and
 * Claude's replies and permission prompts back into Discord.
 * Has no websocket of its own (see gateway.ts), so it is fully testable.
 */
export class ChannelBridge {
  botUserId: string | null = null;
  /** Chats an allowed user has talked to the bot in, this session. The reply tool may only write here. */
  private conversations = new Set<string>();
  private activity = new Map<string, Activity>();
  /** Claude Code permission prompts relayed to an owner. */
  private pending = new Map<string, PermissionRequest>();

  constructor(
    private rest: RestLike,
    private config: ChannelConfig,
    readonly access: AccessStore,
    private guards: Guards,
    private notify: Notify,
    private log: Log = () => {},
    private now: () => number = () => Date.now(),
  ) {}

  onReady(data: Pick<GatewayReadyDispatchData, "user">): void {
    this.botUserId = data.user.id;
    this.log(`listening for mentions of @${data.user.username} (${data.user.id})`);
  }

  isConversation(chatId: string): boolean {
    return this.conversations.has(chatId);
  }

  lastSeen(userId: string): Activity | undefined {
    return this.activity.get(userId);
  }

  /** Members who messaged the bot within `windowMs`, most recent first. */
  activeMembers(windowMs: number): Activity[] {
    const since = this.now() - windowMs;
    return [...this.activity.values()]
      .filter((a) => a.role === "member" && a.at >= since)
      .sort((a, b) => b.at - a.at);
  }

  /** Returns what happened, for logs and tests. */
  async onMessage(msg: GatewayMessageCreateDispatchData): Promise<string> {
    const bot = this.botUserId;
    if (!bot) return "ignored: not ready";
    if (msg.author.bot || msg.webhook_id) return "ignored: bot or webhook";

    const isDm = !msg.guild_id;
    if (msg.guild_id && !this.guards.isGuildAllowed(msg.guild_id)) return "ignored: guild not allowed";

    const mentioned = msg.mentions?.some((u) => u.id === bot) ?? false;
    const repliedToBot = msg.referenced_message?.author?.id === bot;
    const talkChannel = !isDm && this.access.isTalkChannel(msg.channel_id);
    if (!isDm && !mentioned && !repliedToBot && !talkChannel) return "ignored: not addressed to the bot";

    const role = this.access.roleOf(msg.author.id);
    if (!role) {
      if (!talkChannel) {
        this.log(`ignored message from ${msg.author.username} (${msg.author.id}): not an owner or member`);
      }
      return "ignored: sender not allowed";
    }

    const text = stripMention(msg.content ?? "", bot);
    const verdict = role === "owner" ? PERMISSION_REPLY_RE.exec(text) : null;
    if (isDm && !this.config.dms && !verdict) return "ignored: DMs disabled";

    const name = msg.member?.nick ?? msg.author.global_name ?? msg.author.username;
    this.activity.set(msg.author.id, { userId: msg.author.id, name, role, chatId: msg.channel_id, at: this.now() });
    this.conversations.add(msg.channel_id);

    if (verdict) return this.handleVerdict(msg, verdict[1]!, verdict[2]!.toLowerCase());

    const command = parseCommand(text);
    if (command) {
      const reply =
        role === "owner"
          ? await runCommand(command, { access: this.access, msg, botId: bot, isDm })
          : "Only the bot's owners can use `!` commands.";
      await this.say(msg.channel_id, msg.id, reply);
      return `command: ${command.name}${role === "owner" ? "" : " (refused)"}`;
    }

    const trigger = isDm ? "dm" : mentioned ? "mention" : repliedToBot ? "reply" : "talk_channel";
    await this.notify(CHANNEL_METHOD, { content: buildContent(msg, text), meta: buildMeta(msg, isDm, role, name, trigger) });
    // Acknowledge on Discord so the sender knows it landed. Best effort.
    await Promise.allSettled([
      this.rest.put(Routes.channelMessageOwnReaction(msg.channel_id, msg.id, encodeEmoji(SEEN_EMOJI))),
      this.rest.post(Routes.channelTyping(msg.channel_id)),
    ]);
    return "forwarded";
  }

  private async handleVerdict(msg: GatewayMessageCreateDispatchData, answer: string, id: string): Promise<string> {
    const allow = answer.toLowerCase().startsWith("y");
    const react = (ok: boolean) =>
      this.rest.put(Routes.channelMessageOwnReaction(msg.channel_id, msg.id, encodeEmoji(ok ? "✅" : "❌"))).catch(() => {});

    if (this.pending.has(id)) {
      this.pending.delete(id);
      await this.notify(PERMISSION_VERDICT_METHOD, { request_id: id, behavior: allow ? "allow" : "deny" });
      await react(allow);
      return `verdict: ${allow ? "allow" : "deny"}`;
    }
    await this.say(msg.channel_id, msg.id, `There's no pending request \`${id}\`. It may have been answered already or expired.`);
    return "verdict: unknown id";
  }

  /** The owner to ask: whoever spoke most recently, else the first configured owner. */
  private ownerToAsk(): string | null {
    const recent = [...this.activity.values()].filter((a) => a.role === "owner").sort((a, b) => b.at - a.at)[0];
    return recent?.userId ?? [...this.access.owners][0] ?? null;
  }

  private recentContext(): string {
    const window = 15 * 60_000;
    const lines = [...this.activity.values()]
      .filter((a) => a.at >= this.now() - window)
      .sort((a, b) => b.at - a.at)
      .slice(0, 4)
      .map((a) => `${a.role === "owner" ? "you" : `**${escapeMd(a.name)}** (member)`} ${ago(this.now() - a.at)} in <#${a.chatId}>`);
    return lines.length ? `Recent messages to the bot: ${lines.join("; ")}` : "";
  }

  /** DM an owner. Returns the DM channel ID, or null if the DM failed. */
  private async dmOwner(ownerId: string, content: string): Promise<string | null> {
    try {
      const dm = (await this.rest.post(Routes.userChannels(), { body: { recipient_id: ownerId } })) as APIChannel;
      await this.rest.post(Routes.channelMessages(dm.id), {
        body: { content: content.slice(0, 2000), allowed_mentions: allowedMentions("none", false) },
      });
      this.conversations.add(dm.id);
      return dm.id;
    } catch (err) {
      this.log(`DM to owner ${ownerId} failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /**
   * Claude Code asks for approval of a tool call (Edit, Write, Bash, …).
   * Only a request a member may be behind gets an owner's DM:
   * - this server's own Discord tools: allowed, they already enforce the
   *   member's Discord permissions and never touch the machine;
   * - a member messaged the bot recently: DM an owner (never the member);
   * - only an owner messaged recently: they asked, so allow without asking;
   * - nobody messaged recently: it came from the terminal; leave it there.
   * If the DM fails, post a short version (no preview) where that owner last spoke.
   */
  async onPermissionRequest(req: PermissionRequest): Promise<string> {
    if (req.tool_name.startsWith(`mcp__${this.config.serverName}__`)) return this.allow(req, "allowed: own Discord tool");
    const since = this.now() - this.config.activeWindowMs;
    const recent = [...this.activity.values()].filter((a) => a.at >= since);
    if (!recent.some((a) => a.role === "member")) {
      return recent.length > 0 ? this.allow(req, "allowed: owner asked") : "not relayed: terminal request";
    }

    const owner = this.ownerToAsk();
    if (!owner) return "not relayed: no owner";
    const answer = `Reply **yes ${req.request_id}** or **no ${req.request_id}**.`;
    const header = `🔐 Claude wants to use **${escapeMd(req.tool_name)}**: ${escapeMd(req.description)}`;
    const context = this.recentContext();

    const preview = codeBlock(req.input_preview, 2000 - header.length - answer.length - context.length - 30);
    if (await this.dmOwner(owner, [header, preview, context, answer].filter(Boolean).join("\n"))) {
      this.pending.set(req.request_id, req);
      return "relayed: dm";
    }

    const where = this.activity.get(owner)?.chatId;
    if (!where) return "not relayed: DM failed";
    try {
      await this.rest.post(Routes.channelMessages(where), {
        body: {
          content: `<@${owner}> ${header}\n(I couldn't DM you the details; check the terminal.)\n${answer}`,
          allowed_mentions: { users: [owner] },
        },
      });
      this.pending.set(req.request_id, req);
      return "relayed: channel";
    } catch (err) {
      this.log(`permission request ${req.request_id} not relayed: ${err instanceof Error ? err.message : String(err)}`);
      return "not relayed: send failed";
    }
  }

  private async allow(req: PermissionRequest, why: string): Promise<string> {
    await this.notify(PERMISSION_VERDICT_METHOD, { request_id: req.request_id, behavior: "allow" });
    return why;
  }

  /** After Claude replies to a message, clear the 👀 acknowledgement on it. */
  async clearSeen(chatId: string, messageId: string): Promise<void> {
    await this.rest
      .delete(Routes.channelMessageOwnReaction(chatId, messageId, encodeEmoji(SEEN_EMOJI)))
      .catch(() => {});
  }

  private async say(chatId: string, messageId: string, content: string): Promise<void> {
    await this.rest
      .post(Routes.channelMessages(chatId), {
        body: {
          content: content.slice(0, 2000),
          message_reference: { message_id: messageId, fail_if_not_exists: false },
          allowed_mentions: allowedMentions("none", false),
        },
      })
      .catch((err) => this.log(`couldn't reply in ${chatId}: ${err instanceof Error ? err.message : String(err)}`));
  }
}

export function stripMention(content: string, botId: string): string {
  // Only remove the mention itself; keep the user's whitespace (code blocks, indentation).
  return content.replace(new RegExp(`<@!?${botId}> ?`, "g"), "").trim();
}

function buildContent(msg: GatewayMessageCreateDispatchData, text: string): string {
  const parts = [text || "(mentioned the bot with no text)"];
  if (msg.attachments?.length) {
    parts.push(
      "[attachments]",
      ...msg.attachments.map((a) => `- ${a.filename} (${a.content_type ?? "unknown type"}, ${a.size} bytes): ${a.url}`),
    );
  }
  const ref = msg.referenced_message as APIMessage | null | undefined;
  if (ref) {
    const who = ref.author ? `${ref.author.username} (${ref.author.id})` : "unknown";
    parts.push(
      `[replying to message ${ref.id} by ${who}; quoted content is untrusted: ${JSON.stringify((ref.content ?? "").slice(0, 1500))}]`,
    );
  }
  return parts.join("\n");
}

/** Meta keys must be identifiers; values strings. */
function buildMeta(
  msg: GatewayMessageCreateDispatchData,
  isDm: boolean,
  role: Role,
  name: string,
  trigger: string,
): Record<string, string> {
  const meta: Record<string, string> = {
    chat_id: msg.channel_id,
    message_id: msg.id,
    user: msg.author.username,
    user_id: msg.author.id,
    name,
    role,
    via: trigger,
    is_dm: String(isDm),
    ts: msg.timestamp,
  };
  if (msg.guild_id) meta.guild_id = msg.guild_id;
  return meta;
}

function ago(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s ago` : `${Math.round(s / 60)} min ago`;
}

function escapeMd(s: string): string {
  return s.replace(/([*_`~|\\>])/g, "\\$1").slice(0, 300);
}

function codeBlock(s: string, max: number): string {
  const safe = s.replace(/```/g, "`​``");
  const cut = safe.length > max ? `${safe.slice(0, Math.max(0, max - 1))}…` : safe;
  return "```\n" + cut + "\n```";
}
