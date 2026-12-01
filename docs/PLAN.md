# Claude ↔ Discord MCP Server — Exploration & Plan

Goal: an MCP server that lets Claude (Claude Code / Claude Desktop) operate a Discord server — create/edit/delete channels, send/read/edit messages, and more over time.

Environment checked 2026-11-21: Node 26.7, Python 3.14, uv available. Current packages: `discord.js` 14.28.1, `@discordjs/rest` 2.6.3, `discord-api-types` 0.38.60, `@modelcontextprotocol/sdk` 1.32.2 (v1.x is the stable line; v2 is pre-alpha), `zod` 4.6.7.

---

## 1. How Claude can reach Discord at all

| # | Approach | Verdict |
|---|----------|---------|
| A | **Use an existing community MCP server** (e.g. SaseQ/discord-mcp, barryyip0625/mcp-discord) | Viable shortcut, but weak control |
| B | **Custom MCP server, REST-only** (bot token, HTTP calls, no websocket) | **Recommended for v1** |
| C | **Custom MCP server, Gateway-connected** (discord.js `Client`, live websocket) | Good for v2 features only |
| D | **Hybrid: long-running bot daemon + thin MCP server** talking to it | Best for real-time, most moving parts |
| E | Webhooks only | Too limited (send-only, one channel per webhook) |
| F | User token / "self-bot" | **Rejected** — violates Discord ToS, account ban risk |
| G | Browser automation of discord.com (Claude in Chrome) | **Rejected** — slow, fragile, no auditability |

### A. Existing community server
- ➕ Working in minutes; some have 40+ tools.
- ➖ You hand a powerful bot token to third-party code — must audit it and every update.
- ➖ Tool shapes/descriptions are fixed; hard to add guardrails (guild allowlist, delete confirmation).
- ➖ Maintenance and quality vary; some are WIP, SaseQ's is Java/JDA (heavier runtime, needs Docker or JVM).
- Use it to **borrow ideas for tool coverage**, not as the foundation.

### B. Custom, REST-only (recommended v1)
Every tool call = one or a few Discord REST requests via `@discordjs/rest` (handles rate limits/retries) + `discord-api-types` (typed routes).
- ➕ Stateless: starts instantly, nothing to keep alive — ideal for stdio servers that Claude Code spawns per session.
- ➕ No gateway identify limit concerns (Discord caps gateway logins at ~1000/day; each Claude session spawning a websocket would burn these).
- ➕ Small dependency surface, easy to test (mock HTTP).
- ➕ Covers everything requested: channels, messages, threads, roles, reactions, webhooks.
- ➖ No push events — Claude can't be *notified* of new messages; it must call `read_messages` (polling).
- ➖ No cache; listing many things costs requests (fine at this scale).

### C. Custom, Gateway-connected (discord.js Client)
- ➕ Real-time events, in-memory cache, rich object model.
- ➕ Enables tools like `wait_for_reply(channel, timeout)`.
- ➖ Websocket login on every stdio spawn: slower start (1–3 s), identify-limit pressure, extra failure modes.
- ➖ Process must stay alive; disconnect/reconnect handling.
- ➖ MCP is request/response — events still need somewhere to go (buffer + tool to drain it, or MCP notifications that most clients ignore).

### D. Hybrid daemon + MCP
A separate always-on bot process (gateway, event buffer, maybe SQLite) exposes a local API; the MCP server is a thin client — or the daemon itself serves MCP over Streamable HTTP.
- ➕ One gateway connection shared by all Claude sessions; events never missed.
- ➕ Natural path to a true "bridge" (Discord messages → Claude, replies → Discord).
- ➖ Two processes to run/supervise (launchd/pm2), local auth between them.
- ➖ Overkill until real-time is actually needed.

### Language / SDK

| | TypeScript | Rust | Python | Java |
|---|---|---|---|---|
| MCP SDK | Official, most mature, reference impl | Official `rmcp` 3.11 — active, `#[tool]` macros | Official (FastMCP), very ergonomic | Official, heavier |
| Discord lib | discord.js / @discordjs/rest — largest ecosystem | `twilight-http` 0.18 (modular, REST-only friendly) or `serenity` 0.12 (last release Dec 2025) | discord.py — good, gateway-centric | JDA |
| Fit | **Best for v1** — fastest to build and iterate | Strong if distributing widely or for a Phase 3 daemon | Good alternative | Not worth the JVM |

#### Rust vs TypeScript — real benefits, not just "harder"

| Benefit of Rust | Does it matter here? |
|---|---|
| **Single static binary**, no Node runtime to install | **Yes, if others will install it** — `brew install` / download-and-run beats "install Node 24+, npm install". For personal use, minor. |
| Memory ~5–15 MB vs ~50–80 MB for Node | Minor for stdio (one process per Claude session); matters more for an always-on daemon on a small box/VPS (Phase 3). |
| Startup in milliseconds vs ~150–300 ms | Negligible — Claude spawns the server once per session. |
| Raw throughput / CPU speed | **No.** Work is I/O-bound and capped by Discord rate limits (~50 req/s global, tighter per-route). Rust cannot make Discord faster. |
| Stronger compile-time guarantees (exhaustive enums, no `undefined`) | Some — but TS + `discord-api-types` + zod already gives typed routes and validated tool inputs. Gap is smaller than usual. |
| Smaller supply-chain surface than npm | Modest real benefit for a process holding a bot token with Manage Channels. |
| Reliability for a long-running daemon (no GC pauses, predictable memory) | Relevant only for Phase 3. |

Costs of Rust here: toolchain not installed yet, slower compile/iterate loop, Discord crates lag discord.js on new API features (forums/polls/etc. land in JS first), fewer MCP examples, more code per tool (manual JSON schema derives, error plumbing).

**Verdict:** the honest Rust wins are *distribution* (one binary) and *footprint for an always-on daemon* — not speed. Build v1 in TypeScript. Revisit Rust if (a) you plan to publish it for others to install, or (b) Phase 3 turns it into a 24/7 bot on constrained hardware. Keeping tools as thin, well-specified wrappers over REST routes makes a later port mechanical.

### MCP transport

| | stdio | Streamable HTTP |
|---|---|---|
| Use with | Claude Code, Claude Desktop (local) | Remote clients, claude.ai connectors, multiple clients at once |
| Pros | Zero networking, no auth layer, simplest | One process for many sessions; pairs with approach D |
| Cons | One process per session | Needs auth, DNS-rebinding protection, hosting |
| Decision | **v1** | Add later; keep transport code isolated so it's a swap |

> Aside: if the real goal is *chatting with Claude Code from Discord* (rather than Claude managing a server), check Claude Code's own Discord channel integration first — that's a different product than this plan.

---

## 2. Decision

**TypeScript, REST-only, stdio transport (approach B)**, structured so a gateway/event layer (C/D) and HTTP transport can be added without rewriting tools.

---

## 3. Safety design (this bot can delete things)

1. **Least-privilege bot permissions** — never Administrator. Invite with: View Channels, Manage Channels, Manage Threads, Send Messages, Send Messages in Threads, Create Public Threads, Read Message History, Manage Messages, Add Reactions, Embed Links, Attach Files. Add Manage Roles only in Phase 2.
2. **Guild allowlist** — `DISCORD_ALLOWED_GUILDS` env; every tool rejects other guild IDs.
3. **Destructive tools are explicit** — MCP annotations `destructiveHint: true` (Claude Code then prompts), plus a required `confirm: true` argument and optional `DISCORD_READ_ONLY=1` mode that doesn't register write tools.
4. **Audit trail** — every mutating call sends `X-Audit-Log-Reason: "via Claude MCP: <reason>"` so actions show in Discord's audit log.
5. **Token handling** — read from env / `.env` (gitignored), never logged, never in tool output. Don't paste it into `claude mcp add` args where it lands in config files in plain text if avoidable.
6. **Output hygiene** — message content read from Discord is untrusted (prompt-injection vector); return it as clearly delimited data, truncate long content, strip `@everyone`/mass mentions on send by default (`allowed_mentions`).

---

## 4. Tool surface

### Phase 1 (MVP) — done, 16 tools including forum editing
| Tool | Notes |
|---|---|
| `list_guilds` | Guilds the bot is in (filtered by allowlist) |
| `list_channels` | Grouped by category, with type/topic/position |
| `get_channel` | Details incl. permission overwrites summary |
| `create_channel` | text / voice / category / forum / announcement; `parent_id`, `topic`, `nsfw`, `slowmode` |
| `edit_channel` | name, topic, parent, position, slowmode |
| `delete_channel` | destructive, `confirm` required |
| `send_message` | content, embeds, `reply_to`, mentions disabled by default, 2000-char chunking |
| `read_messages` | `limit` (≤100), `before`/`after`/`around`; returns author, timestamp, content, attachments |
| `edit_message` / `delete_message` | bot's own messages for edit; delete = destructive |
| `add_reaction` | unicode or custom emoji |
| `create_thread` | from a message or standalone |
| `find_channel` | resolve by name — saves Claude from listing everything |

### Phase 2 — done, 57 tools
Files and photos (path / URL / text), image embeds, polls, stickers, `view_attachment`, editing attachments, bulk delete, crosspost, DMs, pins, webhooks (tokens hidden and guarded), roles (create/edit/delete/assign with hierarchy checks), channel permission overwrites, members (get/search/list, nicknames), moderation (timeout/kick/ban/unban), invites, scheduled events, emojis, server info, audit log.
Left: MCP **resources** (guild structure as `discord://guild/{id}`), stickers upload, automod rules.

### Phase 3 — channel bridge, done
Gateway connection (`src/channel/gateway.ts`) delivers mentions, replies, DMs and talk-channel messages to a Claude Code session as channel events; Claude answers with the `reply` tool. Owners and members (`!allow`), member permissions checked against Discord, permission prompts relayed to an owner by DM when a member is active, one listener per bot token.
Left: Streamable HTTP transport, running as a daemon without an open Claude Code session.

---

## 5. Project layout

```
claude-discord-bridge/
├── bin/claude-discord    # launcher: Claude Code session with the channel server
├── src/
│   ├── index.ts          # entry: load config, build server, stdio, gateway in channel mode
│   ├── server.ts         # McpServer, tool registry, channel wiring
│   ├── config.ts         # env parsing (zod): token, allowlist, read-only
│   ├── discord.ts        # REST wrapper, secret guard, audit reason, error hints
│   ├── guards.ts         # allowlist, confirm checks, mention sanitising
│   ├── files.ts          # attachments: local paths, URLs, text; member limits
│   ├── format.ts, emoji.ts
│   ├── tools/            # one file per area: channels, messages, forums, webhooks,
│   │                     # roles, members, pins, attachments, server (invites, events…)
│   └── channel/          # chat bridge: gateway, bridge, access list, commands,
│                         # permission maths, policy (who asked), reply tool, lock
├── test/                 # vitest, Discord REST faked
├── .env.example
└── package.json  tsconfig.json  README.md
```

Key implementation notes:
- Errors: map Discord errors (50013 Missing Permissions, 10003 Unknown Channel, 429) to clear `isError` tool results so Claude can self-correct, not crash.
- IDs are snowflake **strings** everywhere (never numbers).
- Log to **stderr only** — stdout is the MCP stream.
- Keep tool descriptions short and precise; they are Claude's documentation.

---

## 6. Discord-side setup (you do this once)

1. Discord Developer Portal → New Application → Bot → Reset Token (copy into `.env`).
2. Enable **Message Content Intent** (privileged) — without it, `read_messages` returns empty content for messages not mentioning the bot, even over REST.
3. OAuth2 → URL Generator → scope `bot` + the permissions in §3.1 → invite to a **test server first**.
4. Copy the guild ID (Developer Mode → right-click server) into `DISCORD_ALLOWED_GUILDS`.

## 7. Build steps

1. Scaffold: `npm init`, TypeScript, `@modelcontextprotocol/sdk@^1.32`, `@discordjs/rest`, `discord-api-types`, `zod`, `dotenv`, `vitest`.
2. `config.ts` + `discord.ts` + `guards.ts`.
3. Phase 1 tools, one file per area, with unit tests against mocked REST.
4. Test interactively with MCP Inspector (`npx @modelcontextprotocol/inspector node dist/index.js`).
5. Register in Claude Code: `claude mcp add discord -- node /abs/path/dist/index.js` (token from `.env`).
6. End-to-end in the test guild: create category → channel → send → read → edit → delete.
7. README with setup + permission list.

## 8. Risks

| Risk | Mitigation |
|---|---|
| Claude deletes the wrong thing | allowlist, `confirm`, destructive hints, audit reason, test guild first |
| Token leak | env only, gitignore, never echoed |
| Prompt injection via message content | delimited untrusted output; destructive actions still need user approval |
| Rate limits (429) | `@discordjs/rest` queues/retries per bucket |
| No real-time | accepted for v1; Phase 3 path is designed in |
