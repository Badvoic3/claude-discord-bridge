# claude-discord-bridge

An MCP server that lets Claude manage a Discord server: channels and their permissions; messages with photos, files, polls and stickers; looking at photos people send; pins, threads and forums; webhooks; roles, members and moderation; invites, events and emojis; and the audit log. It also lets you talk to a Claude Code session from Discord by mentioning the bot.

It uses a bot account through Discord's REST API. Only channel mode, the talk-to-Claude feature, keeps a live connection to Discord.

**Status:** 57 Discord tools plus a Discord → Claude Code chat bridge. The bridge uses Claude Code [channels](https://code.claude.com/docs/en/channels), a research preview that may change. See [docs/PLAN.md](docs/PLAN.md) for the design and roadmap.

## Tools

57 tools. Every destructive one is marked so Claude Code asks first, and refuses to run without `confirm: true`.

| Area | Tools |
|---|---|
| Servers | `list_guilds`, `get_guild` (counts, boost level, upload limit), `read_audit_log` |
| Channels | `list_channels`, `find_channel`, `get_channel`, `create_channel`, `edit_channel`, `delete_channel`¹ |
| Channel permissions | `set_channel_permissions` (allow/deny for a role or member, e.g. make a channel private), `remove_channel_permissions` |
| Messages | `send_message` (text, embed, photos and files, poll, stickers, reply), `read_messages`, `edit_message` (also add or remove files), `delete_message`¹, `bulk_delete_messages`¹, `crosspost_message`, `add_reaction`, `send_dm` |
| Photos and files | `files` on `send_message`, `edit_message`, `send_dm` and `send_webhook_message`; `view_attachment` lets Claude look at photos people send |
| Pins | `pin_message`, `unpin_message`, `list_pins` |
| Threads and forums | `create_thread`, `list_forum_posts`, `edit_thread`, `edit_forum` |
| Webhooks | `list_webhooks`, `create_webhook`, `edit_webhook`, `delete_webhook`¹, `send_webhook_message` (custom name and avatar, files, forum posts) |
| Roles | `list_roles`, `create_role`, `edit_role` (permissions, color, position), `delete_role`¹, `add_role`, `remove_role` |
| Members | `get_member`, `search_members`, `list_members`², `set_nickname` |
| Moderation | `timeout_member`, `kick_member`¹, `ban_member`¹, `unban_member`, `list_bans` |
| Invites | `create_invite`, `list_invites`, `delete_invite`¹ |
| Events | `list_events`, `create_event` (voice, stage or a location, with cover image), `edit_event` (also start, end, cancel), `delete_event`¹ |
| Emojis and stickers | `list_emojis`, `create_emoji` (from an image file), `delete_emoji`¹ |

¹ Destructive: needs `confirm: true`. ² Needs **Server Members Intent** (Developer Portal → Bot → Privileged Gateway Intents); `search_members` and `get_member` work without it.

Permissions are given by name, as in Discord's API: `["ViewChannel", "SendMessages"]`.

### Photos and files

`send_message` and `send_webhook_message` take up to 10 `files`. Each one is one of:
- **`path`**: a file on your Mac, absolute or relative to the working directory;
- **`url`**: downloaded and re-uploaded;
- **`text`**: a file made from text, with a `name`, for logs or long code.

Each file can also have `name`, `description` (alt text) and `spoiler`. Photos show inline. To put one inside an embed, set the embed's `image_url` to `attachment://photo.png`. Discord's upload limit is 10 MB per file on servers without boosts.

When someone sends a photo, Claude can look at it with `view_attachment`. Big images are shrunk by Discord's media proxy first.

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
- **Tokens stay secret.** No message, webhook post or uploaded file can contain the bot token, or the token of any webhook the server has used. Webhook tokens are never shown to Claude.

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
   https://discord.com/oauth2/authorize?client_id=YOUR_APP_ID&scope=bot&permissions=2842643365227735
   ```

3. Pick your server from the dropdown, click **Continue**, review the permissions, and click **Authorize**. Use a **test server** first.
4. The bot appears in the server's member list. It shows as offline, which is normal: it only talks to Discord's REST API and never stays connected.

`2842643365227735` grants exactly these permissions:
- **Channels and messages:** View Channels, Manage Channels, Send Messages, Send Messages in Threads, Read Message History, Manage Messages, Add Reactions, Embed Links, Attach Files, Create Polls, Pin Messages
- **Threads:** Manage Threads, Create Public Threads, Create Private Threads
- **Server:** Manage Roles, Manage Webhooks, Create Invite, View Audit Log, Create Events, Manage Events, Create Expressions, Manage Expressions
- **Members:** Change Nickname, Manage Nicknames, Timeout Members, Kick Members, Ban Members

Untick anything you don't want on the authorize screen; tools that need it then fail with "missing a Discord permission".

Manage Threads is needed to pin, lock, or archive posts, to edit other people's posts and tags, and to apply moderated tags. Manage Roles, nicknames and moderation only work on roles and people **below the bot's own role**: drag the bot's role up in Server Settings → Roles to let it reach more.

To build the link by hand instead, go to **OAuth2 → URL Generator**, tick the `bot` scope and the permissions above, then open the generated URL.

**Keep others from adding your bot.** On the **Installation** page, set **Install Link** to *None*. Then on the **Bot** page, turn off **Public Bot**. Your own invite link keeps working.

**Already invited it?** Open the invite link again to add the new permissions. Discord updates the bot's role permissions; you don't need to kick it first.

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

Replace `/absolute/path/to/claude-discord-bridge` with the real folder; run `pwd` inside it to get the path. If you leave the placeholder in, Claude Code reports `Failed to reconnect to discord: CONNECTION_CLOSED`, because Node can't find the file. If the desktop app can't find `node`, use its full path from `which node`.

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

## Talk to Claude Code from Discord

Mention the bot in a server channel, reply to one of its messages, or DM it. Your message lands in a running Claude Code session, and Claude answers on Discord. This uses Claude Code's [channels](https://code.claude.com/docs/en/channels) feature, which is in research preview.

### Who can talk to Claude

| | Owners | Members | Everyone else |
|---|---|---|---|
| Set by | `DISCORD_CHANNEL_USERS` in `.env` | an owner, with `!allow @user` in Discord | — |
| Reaches your Claude Code session | yes | yes | no, ignored silently |
| Ask Claude to read and explain files | yes | yes (Claude is told never to share secrets) | — |
| Discord actions through Claude | with the bot's permissions | only what **their own** Discord roles and channel permissions allow | — |
| Edit files, run commands on your Mac | yes, never asked from Discord | only after an owner says yes by DM | — |
| Answer permission prompts, `!` commands | yes | no | — |

How each rule is enforced:
- **Discord permissions.** Every Discord tool takes `requested_by`, the user ID of the person Claude is acting for. For a member, the bridge looks up their real permissions in Discord: roles, then channel overrides. It refuses anything they couldn't do themselves; for example, a member without Manage Channels can't get Claude to create channels. Lists like `list_channels` hide channels the member can't see. Members can't make the bot ping anyone or DM people. Like in Discord itself, they can only give roles below their own highest role, only moderate people below them, and can't hand out permissions they don't have (in new roles or channel overrides). Members can never time out, kick, ban or rename the bot's owners.
- **Files for members.** Members can attach files only from the project folder (the session's working directory, or `DISCORD_FILES_ROOT`). Symlinks are followed, so a link can't point outside it. Anything that looks like a secret is refused: `.env*`, `.git`, `.ssh`, `.data`, keys and certificates, credentials, and names containing "secret". By URL, members can only attach from Discord's CDN, so they can't make the bot fetch pages on your network.
- **Who asked.** Claude says who it's acting for, and the bridge checks that claim. The person must have messaged the bot in the last 15 minutes. If Claude claims an owner asked, or names nobody, while a member has spoken more recently, the bridge uses that member's permissions instead of asking anyone. That stops a member from talking Claude into using your rights; if it was really you, send your request again.
- **Changes on your Mac.** Edits and commands go through Claude Code's permission prompt, and the bridge answers it:
  - only owners messaged in the last 15 minutes: allowed straight away, you're never asked;
  - a member messaged in the last 15 minutes: DMed to an owner, saying who messaged, and only an owner's `yes CODE` counts;
  - nobody messaged recently (you're typing in the terminal): left to the terminal prompt.

  The bridge's own Discord tools are always allowed, since they already check members' Discord permissions. The launcher starts sessions in the `default` permission mode so prompts reach the bridge. Allow rules in your Claude Code settings skip the prompt for everyone, members included, so keep them narrow.
- **Secrets.** No Discord tool will send the bot's token, whatever Claude was asked. For other secrets, add deny rules such as `Read(./.env)` to your Claude Code settings so members can't get Claude to read them.

### How it works

- **Where Claude listens:** mentions of the bot, replies to its messages, DMs, and **talk channels**. In a talk channel, every message from owners and members reaches Claude without a mention. Turn one on with `!talk on` in that channel.
- **What Claude receives:** each message arrives as a `<channel>` event tagged with the sender's `role` (owner or member). It carries the text with the mention removed, attachment links, and any message you replied to. Quoted messages are marked untrusted.
- **Acknowledgement:** the bot reacts 👀 and shows "typing…" when your message is delivered. It removes the 👀 when Claude replies.
- **Replies:** Claude answers with the `reply` tool, threaded under your message. It only writes to chats where someone messaged the bot this session. Posting anywhere else goes through `send_message`, with the permission checks above.
- **Permission prompts** (only when a member is active): answer `yes abcde` or `no abcde` in the DM. The terminal prompt stays open too, and whichever answer arrives first wins. If the bot can't DM you, it posts a short version, without the command, in the channel you last used. `DISCORD_CHANNEL_PERMISSION_RELAY=0` keeps prompts in the terminal only.
- **Busy sessions:** messages that arrive while Claude is working are queued and handled together on its next turn.
- **One listener per bot:** if a second channel session starts with the same bot, it doesn't listen, and it tells Claude why.

### Commands (owners only)

Send these by mentioning the bot (`@YourBot !allow @alice`), in a DM, or plainly in a talk channel.

| Command | Does |
|---|---|
| `!allow @user …` | Make them a member. Saved in `.data/access.json`. |
| `!remove @user …` | Remove a member |
| `!members` | List owners, members, and talk channels |
| `!talk on` / `!talk off` | Make the current channel a talk channel, or stop |
| `!help` | Show this list |

Owners can't be added or removed from Discord. Only `.env` can grant control of your machine.

> **Security.** Anything an owner asks for on Discord runs on your machine without a prompt, so list only yourself, or people you'd hand your terminal to. Members can't change anything on your machine without an owner's yes, but they can ask Claude to read files in the project, so keep secrets out of it or behind deny rules. If someone gets into an owner's Discord account, they get the owner's power.

### Set up

1. Get your Discord user ID: with Developer Mode on, right-click your name and choose **Copy User ID**.
2. Add it to `.env`:

   ```
   DISCORD_CHANNEL_USERS=your_user_id
   ```

3. Build if you haven't: `npm run build`.

### Start a session

From the project folder you want Claude to work in:

```bash
/absolute/path/to/claude-discord-bridge/bin/claude-discord
```

Claude Code asks you to confirm loading a development channel. Choose **I am using this for local development**. The startup banner then says messages from `server:discord-channel` will be delivered to this session.

Then mention the bot on Discord, for example `@YourBot what's in this repo?`.

The launcher passes the channel server to this one session with `--mcp-config`, so your other Claude sessions never connect to Discord's gateway or take your mentions. Any extra options are passed to `claude`, for example `bin/claude-discord --model opus`. It needs an interactive terminal: channels don't work with `claude -p`.

The channel server includes all the Discord tools, so you don't need the `discord` server in that project. Leave it out: its tools don't check members' permissions, so the bridge treats them like any other action on your machine and DMs you when a member is active.

### Troubleshooting

- **No 👀 on your message:** check that the session is still running, that you're an owner or member (`!members`), and that you mentioned the bot itself, not a role with the same name.
- **A member's request was refused:** Claude tells them which Discord permission they lack. Give them the role in Discord; changes apply within a minute.
- **`/mcp` shows `discord-channel` failed:** run `npm run build`, then check `.env`.
- **"Disallowed intents" in the debug log:** turn on Message Content Intent (Developer Portal → Bot).
- **More detail:** start with `bin/claude-discord --debug` and read `~/.claude/debug/<session-id>.txt`.
- **Team or Enterprise plan:** an org Owner must enable channels under Organization settings → Claude Code → Channels.

## Configuration

| Variable | Required | Meaning |
|---|---|---|
| `DISCORD_TOKEN` | yes | Bot token. A leading `Bot ` prefix is stripped. |
| `DISCORD_ALLOWED_GUILDS` | yes | Comma-separated server IDs, or `*` for every server the bot is in |
| `DISCORD_READ_ONLY` | no | `1` registers only the read tools |
| `DISCORD_ENV_FILE` | no | Load a different env file instead of `<project>/.env` |
| `DISCORD_FILES_ROOT` | no | Folder members may attach files from (default: the working directory) |
| `DISCORD_CHANNEL_USERS` | channel mode | Owners: comma-separated Discord user IDs with full control |
| `DISCORD_CHANNEL_MEMBERS` | no | Extra members to add at startup, on top of `!allow` |
| `DISCORD_TALK_CHANNELS` | no | Extra talk channels at startup, on top of `!talk on` |
| `DISCORD_ACCESS_FILE` | no | Where `!allow` and `!talk` are saved (default `.data/access.json`) |
| `DISCORD_CHANNEL_DMS` | no | `0` ignores DMs, except replies to permission prompts (default `1`) |
| `DISCORD_CHANNEL_PERMISSION_RELAY` | no | `0` keeps permission prompts in the terminal only (default `1`) |
| `DISCORD_CHANNEL_SERVER_NAME` | no | Name the channel server is registered under, if not `discord-channel`; its own tools skip the prompt |

Variables already set in the environment take precedence over values in `.env`.

## Development

```bash
npm test
```

```bash
npm run typecheck
```

Tests run every tool through a real MCP client against a fake Discord REST layer (`test/helpers.ts`), so they need no token.

## License

[GPL-3.0-or-later](LICENSE). You may use, change and share this project, but if you distribute a modified version, you must release its source under the same license.
