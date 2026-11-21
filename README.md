# claude-discord-bridge

An MCP server that lets Claude manage a Discord server: create, edit, and delete channels; send, read, and edit messages; react; and start threads. It uses a bot account through Discord's REST API, with no websocket.

**Status:** Phase 1 complete. See [docs/PLAN.md](docs/PLAN.md) for the design and roadmap.

## Tools

| Tool | What it does | Kind |
|---|---|---|
| `list_guilds` | Servers the bot is in, filtered to your allowlist | read |
| `list_channels` | All channels grouped by category | read |
| `find_channel` | Look up channels by name | read |
| `get_channel` | Details of one channel or thread | read |
| `read_messages` | Recent messages, oldest first, with paging | read |
| `create_channel` | text / voice / category / announcement / forum / stage | write |
| `edit_channel` | Name, topic, category, position, nsfw, slowmode | write |
| `send_message` | Text and/or embed, reply, auto-split over 2000 chars | write |
| `edit_message` | Edit the bot's own message | write |
| `add_reaction` | Unicode or custom emoji | write |
| `create_thread` | From a message, standalone, or a forum post with tags | write |
| `list_forum_posts` | Posts in a forum, pinned first, with tags and state | read |
| `edit_thread` | Rename a thread or forum post; set tags; pin, lock, archive | write |
| `edit_forum` | Forum settings, and add/rename/remove tags; require a tag; default reaction, sort, layout, slowmodes | write |
| `delete_channel` | Permanently delete. Requires `confirm: true` | destructive |
| `delete_message` | Permanently delete. Requires `confirm: true` | destructive |

### Forums

- **Create a post:** use `create_thread` on the forum, with `content` and optional `tags`.
- **Edit a post's title, tags, pin, lock, or archive state:** use `edit_thread`. An archived post is reopened for the edit and archived again automatically.
- **Edit a post's body:** use `edit_message` with the post ID as both `channel_id` and `message_id`. This only works if the bot wrote the post.
- **Change forum settings and tags:** use `edit_forum`.
- **Delete a post:** use `delete_channel` with the post ID.

Tags can be given by name (case-insensitive) or by ID.

## Safety

- **Guild allowlist.** The bot refuses to act in any server not listed in `DISCORD_ALLOWED_GUILDS`.
- **Deletes need two approvals.** Delete tools are marked destructive, so Claude Code asks you first. They also refuse to run without `confirm: true`.
- **Audit log.** Every change is recorded in Discord's audit log as `via Claude MCP: <reason>`.
- **No mass pings.** Mentions don't ping by default, and `@everyone`/`@here` never ping.
- **Message content is untrusted.** It is returned as JSON strings, and Claude is told not to follow instructions inside it.
- **IDs are validated.** Every ID is checked before it goes into a URL.
- **Read-only mode.** Set `DISCORD_READ_ONLY=1` to register only the read tools.

## Setup

### 1. Create the bot (one time)

1. Open https://discord.com/developers/applications and click **New Application**.
2. Go to **Bot** and click **Reset Token**. Copy the token into `.env` (see step 2 below).
3. On the same **Bot** page, turn on **Message Content Intent**. Without it, `read_messages` returns empty text.
4. In Discord, open **Settings → Advanced** and turn on **Developer Mode**. Then right-click your server and choose **Copy Server ID**. This goes in `DISCORD_ALLOWED_GUILDS`.

### Invite the bot to your server

You need the **Manage Server** permission on the server you're adding it to. If you created the server, you have it.

1. In the Developer Portal, open **General Information** and copy the **Application ID**.
2. Open this link in your browser, with `YOUR_APP_ID` replaced by that ID:

   ```
   https://discord.com/oauth2/authorize?client_id=YOUR_APP_ID&scope=bot&permissions=395137084496
   ```

3. Pick your server from the dropdown, click **Continue**, review the permissions, and click **Authorize**. Use a **test server** first.
4. The bot appears in the server's member list. It shows as offline, which is normal: it only talks to Discord's REST API and never stays connected.

`395137084496` grants exactly these permissions:
- View Channels
- Manage Channels
- Manage Threads
- Send Messages
- Send Messages in Threads
- Create Public Threads
- Create Private Threads
- Read Message History
- Manage Messages
- Add Reactions
- Embed Links

Manage Threads is needed to pin, lock, or archive posts, to edit other people's posts and tags, and to apply moderated tags.

To build the link by hand instead, go to **OAuth2 → URL Generator**, tick the `bot` scope and the permissions above, then open the generated URL.

**Keep others from adding your bot.** On the **Installation** page, set **Install Link** to *None*. Then on the **Bot** page, turn off **Public Bot**. Your own invite link keeps working.

**Already invited it without Manage Threads?** Open the invite link again. Discord updates the bot's role permissions; you don't need to kick it first.

**Channel overrides still apply.** If a channel or category denies the bot's role a permission, tools fail there with "missing a Discord permission". Fix the override, or give the bot's role access to that channel.

### 2. Build

```bash
npm install
```

```bash
npm run build
```

```bash
cp .env.example .env
```

Then edit `.env` to set `DISCORD_TOKEN` and `DISCORD_ALLOWED_GUILDS`. The server reads `.env` from the project folder, whatever directory Claude starts it from, so the token never goes into Claude's config.

### 3. Add to Claude Code

Run this from the project where you want Claude to have Discord access:

```bash
claude mcp add discord -- node /absolute/path/to/claude-discord-bridge/dist/index.js
```

This uses the default `local` scope: the server is available only in that folder, and only to you. Other projects don't load it, so they spend no tokens on it. Repeat the command in each project that needs Discord.

If you want it in every project, add `--scope user` instead. Each session then costs about 230 tokens even if it never uses Discord, or about 4,700 if Claude Code isn't deferring MCP tools.

For Claude Desktop, add this to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "discord": { "command": "node", "args": ["/absolute/path/to/claude-discord-bridge/dist/index.js"] }
  }
}
```

To try the tools by hand, run `npm run inspect`. It opens the MCP Inspector.

## Configuration

| Variable | Required | Meaning |
|---|---|---|
| `DISCORD_TOKEN` | yes | Bot token. A leading `Bot ` prefix is stripped. |
| `DISCORD_ALLOWED_GUILDS` | yes | Comma-separated server IDs, or `*` for every server the bot is in |
| `DISCORD_READ_ONLY` | no | `1` registers only the read tools |
| `DISCORD_ENV_FILE` | no | Load a different env file instead of `<project>/.env` |

Variables already set in the environment take precedence over values in `.env`.

## Development

```bash
npm test
```

```bash
npm run typecheck
```

Tests run every tool through a real MCP client against a fake Discord REST layer (`test/helpers.ts`), so they need no token.
