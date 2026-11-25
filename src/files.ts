import { readFile, realpath, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";
import type { RawFile } from "@discordjs/rest";
import * as z from "zod";
import { ToolError } from "./discord.js";
import type { Actor } from "./tools/define.js";

/** Hard cap per file, to bound memory. Discord enforces the server's real limit (10 MiB unboosted). */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 30_000;

/** Hosts members may attach from by URL: Discord's own CDN, so the bot can't be used to reach other hosts. */
const MEMBER_URL_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);

/** Paths members may never attach, matched against every path segment. */
const SECRET_NAMES = [
  /^\.env(\..*)?$/i,
  /^\.git$/,
  /^\.ssh$/,
  /^\.aws$/,
  /^\.gnupg$/,
  /^\.data$/,
  /^\.npmrc$/,
  /^\.netrc$/,
  /^\.pypirc$/,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /\.(pem|key|p12|pfx|keystore|jks)$/i,
  /^credentials(\.json)?$/i,
  /secret/i,
];

export const fileSpec = z
  .object({
    path: z.string().min(1).max(1024).optional().describe("File on this machine: absolute, or relative to the working directory"),
    url: z.url().optional().describe("http(s) URL to download and re-upload"),
    text: z.string().max(1_000_000).optional().describe("Contents of a text file to create, e.g. a log or a code snippet"),
    name: z.string().min(1).max(100).optional().describe("File name on Discord (needed with text). Use it in embeds as attachment://name"),
    description: z.string().max(1024).optional().describe("Alt text"),
    spoiler: z.boolean().optional().describe("Blur until clicked"),
  })
  .describe("Exactly one of path, url or text");

export type FileSpec = z.infer<typeof fileSpec>;

export const filesInput = z
  .array(fileSpec)
  .min(1)
  .max(10)
  .optional()
  .describe("Files or photos to attach (up to 10). Photos display inline.");

export interface LoadedFile {
  name: string;
  data: Buffer;
  contentType?: string;
  description?: string;
}

/**
 * Load attachments. Owners and the terminal can attach anything this machine
 * can read. Members only get files inside `root` that don't look like secrets,
 * and URLs on Discord's CDN.
 */
export async function loadFiles(specs: FileSpec[], actor: Actor, root: string): Promise<LoadedFile[]> {
  const out: LoadedFile[] = [];
  for (const spec of specs) out.push(await loadFile(spec, actor, root));
  const names = new Set<string>();
  for (const f of out) {
    if (names.has(f.name)) throw new ToolError(`Two files are named ${f.name}. Give one a different name.`);
    names.add(f.name);
  }
  return out;
}

export async function loadFile(spec: FileSpec, actor: Actor, root: string): Promise<LoadedFile> {
  const sources = [spec.path, spec.url, spec.text].filter((v) => v !== undefined).length;
  if (sources !== 1) throw new ToolError("Each file needs exactly one of path, url or text.");
  const member = actor.kind === "member";

  let data: Buffer;
  let name: string;
  let contentType: string | undefined;
  if (spec.text !== undefined) {
    if (!spec.name) throw new ToolError("A text file needs a name, e.g. notes.txt.");
    data = Buffer.from(spec.text, "utf8");
    name = spec.name;
    contentType = "text/plain; charset=utf-8";
  } else if (spec.path !== undefined) {
    const full = await resolvePath(spec.path, root);
    if (member) await assertMemberPath(full, root, actor.name);
    const info = await stat(full).catch(() => null);
    if (!info?.isFile()) throw new ToolError(`No such file: ${spec.path}`);
    if (info.size > MAX_FILE_BYTES) throw new ToolError(`${spec.path} is ${mb(info.size)}; the limit is ${mb(MAX_FILE_BYTES)}.`);
    data = await readFile(full);
    name = spec.name ?? basename(full);
    contentType = MIME[extname(full).toLowerCase()];
  } else {
    const url = new URL(spec.url!);
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new ToolError("Only http(s) URLs can be attached.");
    if (member && (url.protocol !== "https:" || !MEMBER_URL_HOSTS.has(url.hostname))) {
      throw new ToolError(
        `For members, files can only come from the project folder or Discord's CDN (cdn.discordapp.com), not ${url.hostname}. Tell ${actor.name} that's why.`,
      );
    }
    ({ data, contentType } = await download(url, member));
    name = spec.name ?? (basename(decodeURIComponent(url.pathname)) || "file");
  }

  return {
    name: (spec.spoiler ? "SPOILER_" : "") + safeName(name),
    data,
    ...(contentType && { contentType }),
    ...(spec.description && { description: spec.description }),
  };
}

/** Download with a size cap. Members can't be redirected off the CDN. */
export async function download(url: URL, strict = false, max = MAX_FILE_BYTES): Promise<{ data: Buffer; contentType?: string }> {
  let res: Response;
  try {
    res = await fetch(url, { redirect: strict ? "error" : "follow", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (err) {
    throw new ToolError(`Couldn't download ${url.hostname}${url.pathname}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!res.ok) throw new ToolError(`Download failed: HTTP ${res.status} from ${url.hostname}.`);
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > max) throw new ToolError(`That file is ${mb(declared)}; the limit is ${mb(max)}.`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.length;
    if (size > max) throw new ToolError(`That file is over the ${mb(max)} limit.`);
    chunks.push(chunk);
  }
  const type = res.headers.get("content-type") ?? undefined;
  return { data: Buffer.concat(chunks), ...(type && { contentType: type }) };
}

async function resolvePath(path: string, root: string): Promise<string> {
  const p = path.startsWith("~/") ? resolve(process.env.HOME ?? "~", path.slice(2)) : path;
  const full = isAbsolute(p) ? p : resolve(root, p);
  // Follow symlinks so a link inside the project can't point outside it.
  return realpath(full).catch(() => {
    throw new ToolError(`No such file: ${path}`);
  });
}

async function assertMemberPath(full: string, root: string, who: string): Promise<void> {
  const realRoot = await realpath(root).catch(() => resolve(root));
  const rel = relative(realRoot, full);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new ToolError(`Members can only attach files inside the project folder (${realRoot}). Tell ${who} that's why.`);
  }
  if (rel.split(sep).some((part) => SECRET_NAMES.some((re) => re.test(part)))) {
    throw new ToolError(`That file may hold secrets, so it can't be sent for a member. Tell ${who} it's off limits.`);
  }
}

function safeName(name: string): string {
  const cleaned = basename(name).replace(/[^\w.\-]+/g, "_").replace(/^_+|_+$/g, "");
  return (cleaned || "file").slice(0, 100);
}

function mb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".json": "application/json",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
};

/** Shape @discordjs/rest wants, plus the matching `attachments` entries for the JSON body. */
export function toUpload(files: LoadedFile[]): {
  files: RawFile[];
  attachments: { id: number; filename: string; description?: string }[];
} {
  return {
    files: files.map((f) => ({ name: f.name, data: f.data, ...(f.contentType && { contentType: f.contentType }) })),
    attachments: files.map((f, i) => ({ id: i, filename: f.name, ...(f.description && { description: f.description }) })),
  };
}

/** For webhook/guild avatars: a data URI from one image file. */
export function toDataUri(file: LoadedFile): string {
  const type = file.contentType?.split(";")[0];
  if (!type?.startsWith("image/")) throw new ToolError(`${file.name} isn't an image.`);
  return `data:${type};base64,${file.data.toString("base64")}`;
}
