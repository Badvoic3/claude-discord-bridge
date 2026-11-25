import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type Role = "owner" | "member";

export interface MemberEntry {
  id: string;
  username?: string;
  added_by?: string;
  added_at?: string;
}

interface AccessFile {
  members: MemberEntry[];
  talk_channels: string[];
}

const SNOWFLAKE = /^\d{17,20}$/;

/**
 * Who may talk to Claude, and where Claude listens without a mention.
 *
 * - Owners come only from DISCORD_CHANNEL_USERS in .env. Their requests run without
 *   permission prompts. They can't be added from Discord, so a
 *   Discord account can never grant someone control of this machine.
 * - Members are added by owners from Discord (!allow) and saved to a JSON file.
 *   Their Discord actions are limited to their own Discord permissions, and they
 *   can never approve permission prompts.
 */
export class AccessStore {
  private members = new Map<string, MemberEntry>();
  private talkChannels = new Set<string>();

  constructor(
    readonly owners: ReadonlySet<string>,
    private file: string | null,
    seed: { members?: string[]; talkChannels?: string[] } = {},
  ) {
    for (const id of seed.members ?? []) this.members.set(id, { id });
    for (const id of seed.talkChannels ?? []) this.talkChannels.add(id);
    this.load();
  }

  roleOf(userId: string): Role | null {
    if (this.owners.has(userId)) return "owner";
    if (this.members.has(userId)) return "member";
    return null;
  }

  listMembers(): MemberEntry[] {
    return [...this.members.values()];
  }

  /** Returns false if already a member. */
  addMember(entry: MemberEntry): boolean {
    if (this.members.has(entry.id)) return false;
    this.members.set(entry.id, { ...entry, added_at: entry.added_at ?? new Date().toISOString() });
    this.save();
    return true;
  }

  removeMember(id: string): boolean {
    const had = this.members.delete(id);
    if (had) this.save();
    return had;
  }

  isTalkChannel(channelId: string): boolean {
    return this.talkChannels.has(channelId);
  }

  listTalkChannels(): string[] {
    return [...this.talkChannels];
  }

  /** Returns whether anything changed. */
  setTalkChannel(channelId: string, on: boolean): boolean {
    const changed = on !== this.talkChannels.has(channelId);
    if (on) this.talkChannels.add(channelId);
    else this.talkChannels.delete(channelId);
    if (changed) this.save();
    return changed;
  }

  private load(): void {
    if (!this.file) return;
    let raw: string;
    try {
      raw = readFileSync(this.file, "utf8");
    } catch {
      return; // first run
    }
    const data = JSON.parse(raw) as Partial<AccessFile>;
    for (const m of data.members ?? []) if (SNOWFLAKE.test(m.id)) this.members.set(m.id, m);
    for (const c of data.talk_channels ?? []) if (SNOWFLAKE.test(c)) this.talkChannels.add(c);
  }

  private save(): void {
    if (!this.file) return;
    const data: AccessFile = { members: this.listMembers(), talk_channels: this.listTalkChannels() };
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}
