import { type RESTGetAPICurrentUserGuildsResult, Routes } from "discord-api-types/v10";
import { defineTool } from "./define.js";

export const listGuilds = defineTool({
  name: "list_guilds",
  title: "List servers",
  description: "List the Discord servers (guilds) the bot is in and is allowed to manage.",
  input: {},
  kind: "read",
  async run(_args, { rest, guards }) {
    const guilds = (await rest.get(Routes.userGuilds())) as RESTGetAPICurrentUserGuildsResult;
    const allowed = guilds.filter((g) => guards.isGuildAllowed(g.id));
    const hidden = guilds.length - allowed.length;
    if (allowed.length === 0) {
      return hidden > 0
        ? `The bot is in ${hidden} server(s), but none are in DISCORD_ALLOWED_GUILDS.`
        : "The bot is not in any server yet. Invite it with an OAuth2 URL first.";
    }
    const lines = allowed.map((g) => `- ${g.name} (id ${g.id})${g.owner ? " [bot is owner]" : ""}`);
    if (hidden > 0) lines.push(`(${hidden} other server(s) hidden: not in DISCORD_ALLOWED_GUILDS)`);
    return lines.join("\n");
  },
});
