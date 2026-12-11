// Server-side persisted profiles: named storage-state snapshots (cookies +
// per-origin localStorage) kept on disk under PROFILE_DIR so a login
// survives without the model carrying the whole state through its context.
// These files are CREDENTIALS AT REST — plaintext JSON, readable by anyone
// with the directory (and, through the tools, by every client holding the
// API key). The store therefore writes atomically (unique temp file in the
// same directory, then rename) with mode 0600 inside a 0700 directory,
// caps the count and the size, validates names strictly, and refuses to
// follow a symlink planted at a profile path. No browser or config
// dependency: the caller passes the directory and caps (src/config.ts),
// and the restore itself goes through BrowserSession.loadState, so a
// profile is validated by exactly the path load_state uses.
import { constants as fsConstants, promises as fsp } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { randomBytes } from "node:crypto";
import { validateStorageState, type ParsedStorageState } from "./analysis";

/** A profile name: one path-safe segment, nothing that can traverse. */
export const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface ProfileStoreOptions {
  dir: string;
  maxProfiles: number;
  maxProfileBytes: number;
}

export interface ProfileSummary {
  name: string;
  savedAt: string;
  sizeBytes: number;
  cookies: number;
  origins: number;
}

export type SavedProfileInfo = ProfileSummary;

export function isValidProfileName(name: string): boolean {
  return PROFILE_NAME_RE.test(name);
}

/** The file name for a profile inside the store directory. */
export function profileFileName(name: string): string {
  return `${name}.json`;
}

function assertValidName(name: string): void {
  if (!isValidProfileName(name)) {
    throw new Error(
      `Invalid profile name ${JSON.stringify(name)} — profiles are named ${PROFILE_NAME_RE.source} (lowercase letters, digits, "-" and "_", starting with a letter or digit)`
    );
  }
}

/** The on-disk path for `name` under `dir`, verified to stay inside `dir`.
 * The name is already restricted to one path segment by `assertValidName`;
 * the resolved-prefix check is the belt to that braces (it also stops a
 * `dir` that is itself a symlink chain from smuggling the file elsewhere
 * than the operator configured). */
export function profilePath(dir: string, name: string): string {
  assertValidName(name);
  const root = resolve(dir);
  const target = resolve(root, profileFileName(name));
  if (target !== join(root, profileFileName(name)) || !target.startsWith(root + sep)) {
    throw new Error(`Invalid profile name ${JSON.stringify(name)} — it would escape PROFILE_DIR`);
  }
  return target;
}

async function assertNotSymlink(path: string, name: string): Promise<void> {
  let stat;
  try {
    stat = await fsp.lstat(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(
      `Refusing to use profile ${JSON.stringify(name)}: ${basename(path)} is a symbolic link — profiles are never read through or written over a symlink`
    );
  }
  if (!stat.isFile()) {
    throw new Error(`Refusing to use profile ${JSON.stringify(name)}: ${basename(path)} is not a regular file`);
  }
}

/** Open a profile file ONCE with O_NOFOLLOW and hand back the handle:
 * size and content then come from that handle, so a symlink swapped in
 * after a check-then-open sequence cannot redirect the read (the check
 * and the open would otherwise race). ELOOP is the kernel's refusal of a
 * final-component symlink; callers map it to the same refusal wording
 * assertNotSymlink uses. */
async function openProfileNoFollow(path: string): Promise<Awaited<ReturnType<typeof fsp.open>>> {
  // O_NONBLOCK: a FIFO planted at the profile path would otherwise block
  // this open forever (a read-only FIFO open waits for a writer), pinning
  // a threadpool thread per attempt. On a regular file it has no effect,
  // and the callers' handle.stat() regular-file check refuses the FIFO.
  return fsp.open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
}

function symlinkRefusal(name: string, path: string): Error {
  return new Error(
    `Refusing to use profile ${JSON.stringify(name)}: ${basename(path)} is a symbolic link — profiles are never read through or written over a symlink`
  );
}

/** Create the profile directory (0700) if needed, and tighten an existing
 * one to 0700: profile files are credentials, so the directory mode is
 * part of the protection, not an afterthought. Fails closed when the
 * directory is still broader than 0700 after the chmod attempt (owned by
 * another uid, or a filesystem that ignores chmod): silently writing
 * credentials into a permissive directory would defeat the protection. */
async function ensureProfileDir(dir: string): Promise<string> {
  const root = resolve(dir);
  await fsp.mkdir(root, { recursive: true, mode: 0o700 });
  await verifyProfileDir(root);
  return root;
}

/** Verify the profile directory, optionally tightening it to 0700 first.
 * A missing directory is not an error here (load/list/delete report their
 * own unknown-profile/empty outcomes); a non-directory always fails. The
 * tightening half (chmod, then fail if still broader than 0700) runs only
 * on write paths (save/delete): reads (list/load) must not mutate the
 * operator's directory or fail a plain listing because its mode is
 * broader — the profile files themselves are mode 0600 either way. */
async function verifyProfileDir(root: string, tighten = true): Promise<void> {
  let stat;
  try {
    stat = await fsp.stat(root);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  if (!stat.isDirectory()) {
    throw new Error(`PROFILE_DIR ${JSON.stringify(root)} is not a directory — refusing to use it for profiles`);
  }
  if (!tighten) return;
  if ((stat.mode & 0o777) !== 0o700) {
    await fsp.chmod(root, 0o700).catch(() => {});
    stat = await fsp.stat(root);
    if ((stat.mode & 0o077) !== 0) {
      throw new Error(
        `PROFILE_DIR ${JSON.stringify(root)} has mode ${(stat.mode & 0o777).toString(8)} and could not be tightened to 0700 — ` +
          `refusing to read or write credential profiles in a directory other users can access`
      );
    }
  }
}

async function listProfileNames(root: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await fsp.readdir(root);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const names: string[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const name = entry.slice(0, -".json".length);
    if (!isValidProfileName(name)) continue;
    // A symlink is not a profile this store will touch (see load/save);
    // it does not count toward the cap either — it is not ours to manage.
    try {
      const stat = await fsp.lstat(join(root, entry));
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
    } catch {
      continue;
    }
    names.push(name);
  }
  return names.sort();
}

// Writes/deletes are serialized process-wide so the MAX_PROFILES count
// check and the rename cannot race between concurrent sessions.
let writeQueue: Promise<unknown> = Promise.resolve();
/** Writes still queued/running behind the lock: each retains its full
 * state string, so the queue is bounded and rejects fast past it rather
 * than pinning unbounded credential state behind a stuck write. */
const MAX_QUEUED_PROFILE_WRITES = 32;
let queuedProfileWrites = 0;
function withWriteLock<T>(op: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (queuedProfileWrites >= MAX_QUEUED_PROFILE_WRITES) {
    return Promise.reject(
      new Error(
        `Too many profile writes already in progress (max ${MAX_QUEUED_PROFILE_WRITES} queued) — retry when they settle`
      )
    );
  }
  queuedProfileWrites++;
  // Execution-time abort check: a write cancelled while queued behind the
  // lock must not run when its turn comes (a write already running is
  // bounded by its filesystem work, not force-interrupted).
  const guarded = async (): Promise<T> => {
    if (signal?.aborted) throw new Error("Cancelled by the client before it started");
    return op();
  };
  const run = writeQueue.then(guarded, guarded);
  writeQueue = run.catch(() => {});
  void run.then(
    () => queuedProfileWrites--,
    () => queuedProfileWrites--
  );
  return run;
}

/** Remove `.tmp-*` credential remnants left by a killed process (a handled
 * failure cleans up after itself; SIGKILL/OOM cannot). Runs under the
 * write lock, only touches regular files (lstat, never a symlink), and
 * only past a 5-minute age threshold so a live temp from another process
 * sharing the directory is never stolen mid-write. */
const STALE_TEMP_AGE_MS = 5 * 60 * 1000;
async function sweepStaleTempFiles(root: string): Promise<void> {
  let entries: string[];
  try {
    entries = await fsp.readdir(root);
  } catch {
    return;
  }
  const cutoff = Date.now() - STALE_TEMP_AGE_MS;
  for (const entry of entries) {
    if (!entry.startsWith(".tmp-")) continue;
    const path = join(root, entry);
    try {
      const stat = await fsp.lstat(path);
      if (!stat.isFile() || stat.mtimeMs > cutoff) continue;
      await fsp.rm(path, { force: true });
    } catch {
      /* racing another sweep/cleanup is fine */
    }
  }
}

/**
 * Save a storage-state JSON string as profile `name`: size-capped,
 * written to a unique temp file (mode 0600, created exclusively) in the
 * same directory and renamed over the target, so a reader never sees a
 * half-written profile and a crash leaves at worst an orphan temp file,
 * swept by the next save under the write lock (see sweepStaleTempFiles).
 * A symlink at the target path is
 * refused before anything is replaced. Returns the profile's summary.
 */
export function saveProfile(
  opts: ProfileStoreOptions,
  name: string,
  stateJson: string,
  signal?: AbortSignal
): Promise<SavedProfileInfo> {
  assertValidName(name);
  const sizeBytes = Buffer.byteLength(stateJson, "utf8");
  if (sizeBytes > opts.maxProfileBytes) {
    throw new Error(
      `Profile ${JSON.stringify(name)} is ${sizeBytes} bytes, over MAX_PROFILE_BYTES (${opts.maxProfileBytes}) — refusing to save it`
    );
  }
  // Validate now, before touching disk: a state this server could not
  // restore must never become a saved profile. Only the two counts are
  // retained across the lock wait — the parsed tree is dropped here, so a
  // queued save pins just its state string, not a second full copy.
  let counts: { cookies: number; origins: number };
  try {
    const parsed = validateStorageState(JSON.parse(stateJson) as unknown);
    counts = { cookies: parsed.cookies.length, origins: parsed.origins.length };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Profile ${JSON.stringify(name)} was not saved: the current storage state is not valid (${detail})`,
      { cause: err }
    );
  }
  return withWriteLock(async () => {
    const root = await ensureProfileDir(opts.dir);
    await sweepStaleTempFiles(root);
    const target = profilePath(root, name);
    await assertNotSymlink(target, name);
    const existing = await listProfileNames(root);
    if (!existing.includes(name) && existing.length >= opts.maxProfiles) {
      throw new Error(
        `Profile store already holds the maximum of ${opts.maxProfiles} profiles (MAX_PROFILES) — delete a profile with delete_profile first`
      );
    }
    const temp = join(root, `.tmp-${name}-${randomBytes(8).toString("hex")}`);
    // One cleanup path for EVERY failure phase (open/write/sync/close as
    // well as the rename phase): the temp file holds partial profile
    // credentials, so no failure may leave it behind.
    let handle: Awaited<ReturnType<typeof fsp.open>> | undefined;
    let renamed = false;
    try {
      handle = await fsp.open(temp, "wx", 0o600);
      await handle.writeFile(stateJson, "utf8");
      await handle.sync();
      await handle.close();
      handle = undefined;
      // Re-checked at the last moment: a symlink planted while writing
      // must not be replaced silently either.
      await assertNotSymlink(target, name);
      await fsp.rename(temp, target);
      renamed = true;
    } catch (err) {
      if (handle !== undefined) await handle.close().catch(() => {});
      if (!renamed) await fsp.rm(temp, { force: true }).catch(() => {});
      throw err;
    }
    await fsp.chmod(target, 0o600).catch(() => {});
    const stat = await fsp.stat(target);
    return {
      name,
      savedAt: stat.mtime.toISOString(),
      sizeBytes: stat.size,
      cookies: counts.cookies,
      origins: counts.origins,
    };
  }, signal);
}

/**
 * Read profile `name` back as its validated storage state. The caller
 * restores it through the same path as `load_state`. A symlink at the
 * profile path is refused, and a file over the size cap is refused before
 * it is read.
 */
export async function loadProfile(
  opts: ProfileStoreOptions,
  name: string
): Promise<{ state: ParsedStorageState; json: string }> {
  assertValidName(name);
  const target = profilePath(opts.dir, name);
  await verifyProfileDir(resolve(opts.dir), false);
  let handle: Awaited<ReturnType<typeof fsp.open>>;
  try {
    handle = await openProfileNoFollow(target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // ELOOP: the final component is a symlink — refused by the kernel,
    // with no check-then-open window for it to be swapped into.
    if (code === "ELOOP") throw symlinkRefusal(name, target);
    if (code === "ENOENT") {
      throw new Error(`Unknown profile ${JSON.stringify(name)} — no saved profile with that name (see list_profiles)`, {
        cause: err,
      });
    }
    throw err;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error(`Refusing to use profile ${JSON.stringify(name)}: ${basename(target)} is not a regular file`);
    }
    if (stat.size > opts.maxProfileBytes) {
      throw new Error(
        `Profile ${JSON.stringify(name)} is ${stat.size} bytes, over MAX_PROFILE_BYTES (${opts.maxProfileBytes}) — refusing to load it`
      );
    }
    const json = await handle.readFile("utf8");
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(json) as unknown;
    } catch {
      // Fixed wording, never the raw parser error: it can echo an excerpt
      // of the credentials file the server is supposed to keep opaque.
      throw new Error(`Profile ${JSON.stringify(name)} is corrupt: not valid JSON`);
    }
    return { state: validateStorageState(parsedJson), json };
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Every profile in the store, newest metadata only: name, saved-at time,
 * size, and cookie/origin COUNTS — never contents. A file that no longer
 * parses still lists (with zero counts) so it can be deleted by name; a
 * symlink at a profile path is skipped, never followed.
 */
export async function listProfiles(opts: ProfileStoreOptions): Promise<ProfileSummary[]> {
  const root = resolve(opts.dir);
  await verifyProfileDir(root, false);
  const names = await listProfileNames(root);
  const summaries: ProfileSummary[] = [];
  for (const name of names) {
    const target = join(root, profileFileName(name));
    // Opened once O_NOFOLLOW (as in loadProfile): metadata and contents
    // come from that handle, never from a path re-resolved after the
    // listing's lstat — a symlink swapped in between is refused (ELOOP)
    // and simply skipped, as a listed symlink always has been.
    let handle: Awaited<ReturnType<typeof fsp.open>>;
    try {
      handle = await openProfileNoFollow(target);
    } catch {
      continue;
    }
    try {
      const stat = await handle.stat().catch(() => undefined);
      if (stat === undefined || !stat.isFile()) continue;
      let cookies = 0;
      let origins = 0;
      if (stat.size <= opts.maxProfileBytes) {
        try {
          const parsed = validateStorageState(JSON.parse(await handle.readFile("utf8")) as unknown);
          cookies = parsed.cookies.length;
          origins = parsed.origins.length;
        } catch {
          /* corrupt: counts stay 0, the name still lists */
        }
      }
      summaries.push({ name, savedAt: stat.mtime.toISOString(), sizeBytes: stat.size, cookies, origins });
    } finally {
      await handle.close().catch(() => {});
    }
  }
  return summaries;
}

/** Delete profile `name`. A symlink at the path is refused (and left in
 * place for the operator to inspect), never unlinked through the tools. */
export function deleteProfile(
  opts: ProfileStoreOptions,
  name: string,
  signal?: AbortSignal
): Promise<{ deleted: true }> {
  assertValidName(name);
  return withWriteLock(async () => {
    const target = profilePath(opts.dir, name);
    await verifyProfileDir(resolve(opts.dir));
    await sweepStaleTempFiles(resolve(opts.dir));
    await assertNotSymlink(target, name);
    try {
      await fsp.unlink(target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(
          `Unknown profile ${JSON.stringify(name)} — no saved profile with that name (see list_profiles)`,
          { cause: err }
        );
      }
      throw err;
    }
    return { deleted: true as const };
  }, signal);
}
