import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { CARD_FILE_PIECE_BYTES, type CardFilePiece } from "@shared/cardFiles";
import type { PanelKeptFile } from "@shared/personal/contracts";
import { PANEL_KEPT_FILE_ID } from "@shared/personal/keptFiles";
import {
  VIEWABLE_HEAD_BYTES,
  VIEWABLE_KINDS,
  type ViewableKind,
  viewableType,
  withinViewLimit,
} from "@shared/viewableFiles";
import { z } from "zod";
import { isProtectedFile } from "../files/fileReach";
import { HANDOVER_FILE_BYTES } from "../tasks/handoverFiles";

/**
 * The files a panel's `server.ts` keeps for its pages to show in the app's
 * own viewer (docs/personal-panels.md, "Files a panel shows"). This is their
 * one writer: each panel's copies live in a folder of its own under
 * `userData/panel-files/`, each named by its sha256, with one index naming
 * them, and every write to a panel's folder waits for the one before it.
 *
 * A keep copies the very file it checked: the path is looked at without
 * following a link, opened without following one, and the opened file must
 * be the one looked at, so a link swapped in after the look is refused. The
 * file's own first bytes, never its name, must say a kind the viewer shows.
 * A file may hold secrets: nothing here reads its content into words or a
 * log, or names more than its name and size.
 */

/** The most one panel's kept files may hold together; a keep past it lets the oldest go first. */
export const PANEL_KEPT_FILES_MAX_BYTES = 2 * 1024 * 1024 * 1024;

/** The most one kept file may be: the most a card's file may be. */
export const PANEL_KEPT_FILE_MAX_BYTES = HANDOVER_FILE_BYTES;

const NAME_MAX = 255;
const INDEX = "kept.json";

const entrySchema = z.strictObject({
  id: z.string().regex(PANEL_KEPT_FILE_ID),
  name: z.string().min(1).max(NAME_MAX),
  size: z.number().int().positive(),
  kind: z.enum(VIEWABLE_KINDS),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** Milliseconds since the epoch, for which goes first. */
  keptAt: z.number(),
});
type Entry = z.infer<typeof entrySchema>;
const indexSchema = z.array(entrySchema);

export type PanelKeptFilesOptions = {
  /** `userData/panel-files`. */
  root: string;
  /** The app's own sign-ins and keys on this computer (`protectedPlaces`), never kept. */
  protectedPlaces: readonly string[];
  now?: () => number;
  /** Lowered only by a test, which cannot write gigabytes. */
  maxBytes?: number;
  maxFileBytes?: number;
};

/** A panel's folder: its store slice, spelled so any slice is one folder name. */
function folderName(slice: string): string {
  return encodeURIComponent(slice).replaceAll(".", "%2E");
}

function shownName(path: string, asked: string | undefined): string {
  const name = (asked ?? basename(path)).trim();
  if (
    name.length === 0 ||
    name.length > NAME_MAX ||
    name === "." ||
    name === ".." ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses
    /[\\/\u0000-\u001f\u007f]/.test(name)
  )
    throw new Error(
      `Not kept: "${name.slice(0, 64)}" is not a file name; give a name of 1 to ${NAME_MAX} characters with no slash.`,
    );
  return name;
}

export class PanelKeptFiles {
  /** Each panel's writes, one after another: the last one queued, by slice. */
  private readonly writes = new Map<string, Promise<unknown>>();
  private readonly now: () => number;
  private readonly maxBytes: number;
  private readonly maxFileBytes: number;

  constructor(private readonly options: PanelKeptFilesOptions) {
    this.now = options.now ?? Date.now;
    this.maxBytes = options.maxBytes ?? PANEL_KEPT_FILES_MAX_BYTES;
    this.maxFileBytes = options.maxFileBytes ?? PANEL_KEPT_FILE_MAX_BYTES;
  }

  /**
   * Keeps a copy of the file at `path` for the panel whose store slice is
   * `slice`, named `name` or its own name, and answers what shows it.
   */
  async keep(slice: string, path: string, name?: string): Promise<PanelKeptFile> {
    if (typeof path !== "string" || !isAbsolute(path))
      throw new Error("Not kept: name the file by its absolute path on this computer.");
    const shown = shownName(path, name);
    const looked = await lstat(path).catch(() => undefined);
    if (!looked) throw new Error(`Not kept: there is no file at ${path}.`);
    if (looked.isSymbolicLink())
      throw new Error(`Not kept: ${path} is a link; keep the file it points to by its own path.`);
    if (looked.isDirectory())
      throw new Error(`Not kept: ${path} is a folder; keep one file at a time.`);
    if (!looked.isFile()) throw new Error(`Not kept: ${path} is not a file.`);
    if (await isProtectedFile(path, this.options.protectedPlaces))
      throw new Error(
        `Not kept: ${path} holds the app's own sign-ins or keys, which a panel never keeps.`,
      );
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => {
      throw new Error(`Not kept: ${path} could not be opened.`);
    });
    try {
      const facts = await handle.stat();
      if (!facts.isFile() || facts.dev !== looked.dev || facts.ino !== looked.ino)
        throw new Error(`Not kept: ${path} changed while it was kept; keep it again.`);
      if (facts.size === 0)
        throw new Error(`Not kept: ${path} is empty, so there is nothing to show.`);
      if (facts.size > this.maxFileBytes)
        throw new Error(`Not kept: ${path} is larger than 1 GB, the most one kept file may be.`);
      const head = Buffer.alloc(VIEWABLE_HEAD_BYTES);
      const { bytesRead } = await handle.read(head, 0, head.length, 0);
      const type = viewableType(head.subarray(0, bytesRead));
      if (!type)
        throw new Error(
          `Not kept: ${path} is not a kind the app's viewer shows by its own bytes: a PDF, a video (MP4, MOV, M4V, WebM), a picture (PNG, JPEG, WebP, GIF) or a sound (MP3, M4A, WAV).`,
        );
      if (!withinViewLimit(type.kind, facts.size))
        throw new Error(
          `Not kept: ${path} is a PDF larger than 256 MB, the most the app's viewer shows.`,
        );
      return await this.serial(slice, () =>
        this.copyIn(slice, handle, facts.size, { name: shown, kind: type.kind, path }),
      );
    } finally {
      await handle.close();
    }
  }

  /**
   * One piece of a file `slice`'s panel kept, as a card file's piece is
   * read (`inf:cards:file`): only a file in that panel's own index.
   */
  async piece(slice: string, id: string, offset: number): Promise<CardFilePiece> {
    const entry = PANEL_KEPT_FILE_ID.test(id)
      ? (await this.index(slice)).find((kept) => kept.id === id)
      : undefined;
    if (!entry) throw new Error("That file is not one this panel kept.");
    if (!Number.isInteger(offset) || offset < 0 || offset >= entry.size)
      throw new Error("That is not a piece of the file.");
    const handle = await open(join(this.folder(slice), `${entry.sha256}.file`), "r");
    try {
      const data = Buffer.alloc(Math.min(CARD_FILE_PIECE_BYTES, entry.size - offset));
      const { bytesRead } = await handle.read(data, 0, data.length, offset);
      return {
        name: entry.name,
        bytes: entry.size,
        sha256: entry.sha256,
        offset,
        data: data.subarray(0, bytesRead).toString("base64"),
      };
    } finally {
      await handle.close();
    }
  }

  /** What `slice`'s panel keeps now, oldest first. */
  async list(slice: string): Promise<PanelKeptFile[]> {
    return (await this.index(slice)).map(({ id, name, size, kind }) => ({ id, name, size, kind }));
  }

  /** The panel was removed, or its draft ended: every copy it kept goes. */
  clear(slice: string): Promise<void> {
    return this.serial(slice, () => rm(this.folder(slice), { recursive: true, force: true }));
  }

  /** Every copy of each panel whose store slice `which` picks goes, as a draft's when the app starts. */
  async clearWhere(which: (slice: string) => boolean): Promise<void> {
    const names = await readdir(this.options.root).catch(() => [] as string[]);
    for (const name of names) {
      let slice: string;
      try {
        slice = decodeURIComponent(name);
      } catch {
        continue;
      }
      if (which(slice)) await this.clear(slice);
    }
  }

  /** The Settings purge: every panel's copies go. */
  async purge(): Promise<void> {
    await Promise.allSettled([...this.writes.values()]);
    await rm(this.options.root, { recursive: true, force: true });
  }

  private folder(slice: string): string {
    return join(this.options.root, folderName(slice));
  }

  private serial<T>(slice: string, write: () => Promise<T>): Promise<T> {
    const before = this.writes.get(slice) ?? Promise.resolve();
    const run = before.then(write, write);
    const settled = run.catch(() => {});
    this.writes.set(slice, settled);
    void settled.then(() => {
      if (this.writes.get(slice) === settled) this.writes.delete(slice);
    });
    return run;
  }

  private async index(slice: string): Promise<Entry[]> {
    try {
      const raw = await readFile(join(this.folder(slice), INDEX), "utf8");
      return indexSchema.parse(JSON.parse(raw));
    } catch {
      return [];
    }
  }

  /**
   * The copy, from the handle that was checked, hashed as it is written; then
   * the index, with the oldest let go past the cap, and anything in the
   * folder the index does not name.
   */
  private async copyIn(
    slice: string,
    handle: Awaited<ReturnType<typeof open>>,
    size: number,
    file: { name: string; kind: ViewableKind; path: string },
  ): Promise<PanelKeptFile> {
    const dir = this.folder(slice);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const part = join(dir, `${randomBytes(8).toString("hex")}.part`);
    const hash = createHash("sha256");
    const out = await open(part, "wx", 0o600);
    let copied = 0;
    let head: Buffer | undefined;
    try {
      const buffer = Buffer.alloc(CARD_FILE_PIECE_BYTES);
      for (;;) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, copied);
        if (bytesRead === 0) break;
        copied += bytesRead;
        if (copied > size) break;
        head ??= Buffer.from(buffer.subarray(0, Math.min(bytesRead, VIEWABLE_HEAD_BYTES)));
        hash.update(buffer.subarray(0, bytesRead));
        await out.write(buffer, 0, bytesRead);
      }
    } finally {
      await out.close();
    }
    // The bytes copied are the ones judged: a file rewritten in place since the look is refused.
    if (copied !== size || !head || viewableType(head)?.kind !== file.kind) {
      await rm(part, { force: true });
      throw new Error(`Not kept: ${file.path} changed while it was kept; keep it again.`);
    }
    const sha256 = hash.digest("hex");
    const id = sha256.slice(0, 32);
    const copy = join(dir, `${sha256}.file`);
    await chmod(part, 0o600);
    await rename(part, copy);
    const entry: Entry = { id, name: file.name, size, kind: file.kind, sha256, keptAt: this.now() };
    const entries = [...(await this.index(slice)).filter((kept) => kept.id !== id), entry];
    let total = entries.reduce((sum, kept) => sum + kept.size, 0);
    while (total > this.maxBytes && entries.length > 1) {
      const oldest = entries.shift() as Entry;
      total -= oldest.size;
    }
    const index = join(dir, INDEX);
    const next = `${index}.${randomBytes(4).toString("hex")}.next`;
    await writeFile(next, JSON.stringify(entries), { mode: 0o600 });
    await rename(next, index);
    const named = new Set([INDEX, ...entries.map((kept) => `${kept.sha256}.file`)]);
    for (const name of await readdir(dir)) {
      if (!named.has(name)) await rm(join(dir, name), { force: true });
    }
    return { id, name: file.name, size, kind: file.kind };
  }
}
