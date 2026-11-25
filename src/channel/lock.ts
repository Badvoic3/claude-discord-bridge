import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/**
 * One listener per bot token. Two Claude sessions listening to the same bot
 * would both receive every mention and both answer.
 */
export class ListenerLock {
  readonly path: string;
  private held = false;

  constructor(token: string, dir = tmpdir()) {
    const id = createHash("sha256").update(token).digest("hex").slice(0, 16);
    this.path = join(dir, `claude-discord-bridge-${id}.lock`);
  }

  /** Returns null on success, or the PID of the live process that holds the lock. */
  acquire(pid = process.pid): number | null {
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      writeFileSync(this.path, String(pid), { flag: "wx" });
      this.held = true;
      return null;
    } catch {
      const owner = Number.parseInt(readFileSafe(this.path), 10);
      if (Number.isInteger(owner) && owner !== pid && isAlive(owner)) return owner;
      // Stale lock from a crashed process: take it over.
      writeFileSync(this.path, String(pid));
      this.held = true;
      return null;
    }
  }

  release(): void {
    if (!this.held) return;
    this.held = false;
    try {
      if (readFileSafe(this.path) === String(process.pid)) rmSync(this.path);
    } catch {
      // already gone
    }
  }
}

function readFileSafe(path: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
