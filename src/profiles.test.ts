// The profile store (src/profiles.ts): atomic 0600 writes in a 0700
// directory, name validation, count/size caps, symlink refusal, and
// content-free listings. Filesystem only — no browser.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as fsp } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deleteProfile,
  isValidProfileName,
  listProfiles,
  loadProfile,
  profilePath,
  saveProfile,
  type ProfileStoreOptions,
} from "./profiles";

const STATE = JSON.stringify({
  cookies: [
    {
      name: "sid",
      value: "cookie-secret",
      domain: "127.0.0.1",
      path: "/",
      expires: -1,
      httpOnly: true,
      secure: false,
      sameSite: "Lax",
    },
  ],
  origins: [{ origin: "http://127.0.0.1:3000", localStorage: [{ name: "tok", value: "storage-secret" }] }],
});

async function tempStore(t: { after: (fn: () => Promise<void>) => void }, over: Partial<ProfileStoreOptions> = {}) {
  const dir = await fsp.mkdtemp(join(tmpdir(), "mcp-browser-profiles-test-"));
  t.after(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });
  return {
    dir: join(dir, "profiles"),
    maxProfiles: 50,
    maxProfileBytes: 2097152,
    ...over,
  } satisfies ProfileStoreOptions;
}

test("profile names: strict shape, traversal rejected, paths stay inside the dir", async (t) => {
  for (const good of ["a", "main", "work-1", "a_b", "x".repeat(64)]) {
    assert.equal(isValidProfileName(good), true, good);
  }
  for (const bad of [
    "",
    "Main",
    "../evil",
    "a/b",
    "a\\b",
    "-leading",
    "_leading",
    "a b",
    "a.b",
    ".hidden",
    "x".repeat(65),
  ]) {
    assert.equal(isValidProfileName(bad), false, JSON.stringify(bad));
  }
  const opts = await tempStore(t);
  assert.throws(() => profilePath(opts.dir, "../evil"), /Invalid profile name/);
  assert.throws(() => profilePath(opts.dir, "a/b"), /Invalid profile name/);
  const inside = profilePath(opts.dir, "main");
  assert.ok(inside.startsWith(join(opts.dir, "")), inside);
  assert.ok(inside.endsWith("main.json"));
});

test("save/load/list/delete round-trip, modes, and no temp files left behind", async (t) => {
  const opts = await tempStore(t);
  const saved = await saveProfile(opts, "main", STATE);
  assert.equal(saved.name, "main");
  assert.equal(saved.cookies, 1);
  assert.equal(saved.origins, 1);
  assert.equal(saved.sizeBytes, Buffer.byteLength(STATE));
  assert.ok(!Number.isNaN(Date.parse(saved.savedAt)));

  const dirStat = await fsp.stat(opts.dir);
  assert.equal(dirStat.mode & 0o777, 0o700, "profile directory is 0700");
  const fileStat = await fsp.stat(join(opts.dir, "main.json"));
  assert.equal(fileStat.mode & 0o777, 0o600, "profile file is 0600");
  assert.deepEqual(await fsp.readdir(opts.dir), ["main.json"], "the temp file was renamed, not left behind");

  const loaded = await loadProfile(opts, "main");
  assert.equal(loaded.json, STATE);
  assert.equal(loaded.state.cookies[0].value, "cookie-secret");

  const listed = await listProfiles(opts);
  assert.equal(listed.length, 1);
  assert.deepEqual(
    { ...listed[0], savedAt: "x", sizeBytes: 0 },
    { name: "main", savedAt: "x", sizeBytes: 0, cookies: 1, origins: 1 }
  );
  const serialized = JSON.stringify(listed);
  assert.ok(
    !serialized.includes("cookie-secret") && !serialized.includes("storage-secret"),
    "listings never carry contents"
  );

  // Overwrite replaces in place.
  await saveProfile(opts, "main", JSON.stringify({ cookies: [], origins: [] }));
  assert.equal((await loadProfile(opts, "main")).state.cookies.length, 0);

  assert.deepEqual(await deleteProfile(opts, "main"), { deleted: true });
  await assert.rejects(async () => loadProfile(opts, "main"), /Unknown profile/);
  await assert.rejects(async () => deleteProfile(opts, "main"), /Unknown profile/);
  assert.deepEqual(await listProfiles(opts), []);
  assert.deepEqual(
    await listProfiles({ ...opts, dir: join(opts.dir, "never-created") }),
    [],
    "a missing dir lists empty"
  );
});

test("caps: MAX_PROFILES counts distinct profiles, MAX_PROFILE_BYTES bounds save/load", async (t) => {
  const opts = await tempStore(t, { maxProfiles: 2, maxProfileBytes: 4096 });
  await saveProfile(opts, "one", STATE);
  await saveProfile(opts, "two", STATE);
  await saveProfile(opts, "one", STATE); // overwriting does not consume a slot
  await assert.rejects(async () => saveProfile(opts, "three", STATE), /maximum of 2 profiles \(MAX_PROFILES\)/);
  await deleteProfile(opts, "two");
  await saveProfile(opts, "three", STATE); // the freed slot works

  const big = JSON.stringify({ cookies: [], origins: [], pad: "x".repeat(8192) });
  await assert.rejects(async () => saveProfile(opts, "big", big), /MAX_PROFILE_BYTES/);
  // An oversized file planted by hand is refused at load, before reading it back as state.
  await fsp.writeFile(join(opts.dir, "planted.json"), big, { mode: 0o600 });
  await assert.rejects(async () => loadProfile(opts, "planted"), /MAX_PROFILE_BYTES \(4096\)/);
});

test("a symlink at the profile path is refused for load, save and delete — and never followed", async (t) => {
  const opts = await tempStore(t);
  await saveProfile(opts, "real", STATE);
  const outside = join(opts.dir, "..", "outside.json");
  await fsp.writeFile(outside, STATE, { mode: 0o600 });
  t.after(async () => {
    await fsp.rm(outside, { force: true });
  });
  const linkPath = join(opts.dir, "planted.json");
  await fsp.symlink(outside, linkPath);

  await assert.rejects(async () => loadProfile(opts, "planted"), /symbolic link/);
  await assert.rejects(
    async () => saveProfile(opts, "planted", JSON.stringify({ cookies: [], origins: [] })),
    /symbolic link/
  );
  await deleteProfile(opts, "real").catch(() => {}); // (dir exists by now)
  await assert.rejects(async () => deleteProfile(opts, "planted"), /symbolic link/);
  // The refused save wrote its temp file first — it must not be left behind.
  assert.deepEqual(
    (await fsp.readdir(opts.dir)).filter((entry) => entry.startsWith(".tmp-")),
    [],
    "no orphan temp files after a refused save"
  );

  // The symlink target and the link itself are untouched.
  assert.equal(await fsp.readFile(outside, "utf8"), STATE);
  assert.ok((await fsp.lstat(linkPath)).isSymbolicLink());
  // Listings skip the symlink rather than following it.
  assert.deepEqual(
    (await listProfiles(opts)).map((p) => p.name),
    [],
    "symlinked profiles do not list"
  );
});

test("a FIFO planted at the profile path is refused promptly, not waited on forever", async (t) => {
  const opts = await tempStore(t);
  await saveProfile(opts, "real", STATE); // creates the dir at 0700
  const fifoPath = join(opts.dir, "planted.json");
  execFileSync("mkfifo", [fifoPath]);
  // Without O_NONBLOCK the readonly FIFO open would block for a writer
  // and this test would never settle.
  await assert.rejects(async () => loadProfile(opts, "planted"), /not a regular file/);
});

test("concurrent saves at the cap: exactly the free slots succeed, no temp orphans", async (t) => {
  const opts = await tempStore(t, { maxProfiles: 2 });
  await saveProfile(opts, "taken", STATE);
  const names = ["alpha", "bravo", "charlie", "delta", "echo"];
  const results = await Promise.allSettled(names.map((name) => saveProfile(opts, name, STATE)));
  const fulfilled = results.filter((r) => r.status === "fulfilled");
  assert.equal(fulfilled.length, 1, "one free slot, five contenders: exactly one save wins");
  const listed = (await listProfiles(opts)).map((p) => p.name).sort();
  assert.equal(listed.length, 2);
  const files = await fsp.readdir(opts.dir);
  assert.deepEqual(
    files.filter((f) => f.startsWith(".tmp-")),
    [],
    "no orphan temp files after concurrent saves"
  );
});

test("concurrent same-name saves leave exactly one whole state; save/delete pairs settle consistently", async (t) => {
  const opts = await tempStore(t);
  const other = JSON.stringify({
    cookies: [],
    origins: [{ origin: "http://127.0.0.1:3000", localStorage: [{ name: "tok", value: "second" }] }],
  });
  await Promise.allSettled([saveProfile(opts, "main", STATE), saveProfile(opts, "main", other)]);
  const loaded = await loadProfile(opts, "main");
  assert.ok(
    loaded.json === STATE || loaded.json === other,
    "the surviving profile is exactly one submitted state, never a blend"
  );
  // A save racing a delete of the same name: whichever order the lock
  // grants, the store ends consistent (present-and-valid, or gone), and
  // the losing operation's outcome matches the surviving state.
  const pair = await Promise.allSettled([saveProfile(opts, "race", STATE), deleteProfile(opts, "race")]);
  const [saveResult, deleteResult] = pair;
  assert.equal(saveResult.status, "fulfilled", "the save itself always lands");
  const names = (await listProfiles(opts)).map((p) => p.name);
  if (names.includes("race")) {
    // Delete ran first: it found nothing to delete, the save then landed.
    assert.equal(deleteResult.status, "rejected");
    assert.match((deleteResult as PromiseRejectedResult).reason.message, /Unknown profile/);
    const again = await loadProfile(opts, "race");
    assert.equal(again.json, STATE);
  } else {
    // Save ran first, delete second: the profile is gone, load agrees,
    // and no file or temp remnant is left behind.
    assert.equal(deleteResult.status, "fulfilled");
    await assert.rejects(async () => loadProfile(opts, "race"), /Unknown profile/);
    const files = await fsp.readdir(opts.dir);
    assert.ok(!files.includes("race.json"), "no raced profile file remains");
    assert.ok(!files.some((f) => f.startsWith(".tmp-")), "no temp remnant remains");
  }
});

test("reads (list/load) tolerate a broader directory mode without mutating it; writes still tighten", async (t) => {
  const opts = await tempStore(t);
  await saveProfile(opts, "main", STATE);
  await fsp.chmod(opts.dir, 0o755);
  const listed = await listProfiles(opts);
  assert.deepEqual(
    listed.map((p) => p.name),
    ["main"]
  );
  assert.equal((await loadProfile(opts, "main")).json, STATE);
  assert.equal((await fsp.stat(opts.dir)).mode & 0o777, 0o755, "a read must not chmod the operator's directory");
  // A write still tightens (save_profile is the path that creates the
  // credentials in the first place).
  await deleteProfile(opts, "main");
  assert.equal((await fsp.stat(opts.dir)).mode & 0o777, 0o700, "delete (a write) tightens the directory");
});

test("loadProfile: a corrupt profile file reports a fixed message, never parser excerpt", async (t) => {
  const opts = await tempStore(t);
  await fsp.mkdir(opts.dir, { recursive: true, mode: 0o700 });
  await fsp.writeFile(join(opts.dir, "broken.json"), "{corrupt-secret-content", { mode: 0o600 });
  await assert.rejects(
    async () => loadProfile(opts, "broken"),
    (err: unknown) => {
      assert.match((err as Error).message, /Profile "broken" is corrupt: not valid JSON/);
      assert.ok(!(err as Error).message.includes("corrupt-secret-content"), "no file excerpt in the error");
      return true;
    }
  );
});

test("a stale .tmp-* remnant from a killed process is swept by the next save; a fresh one is left alone", async (t) => {
  const opts = await tempStore(t);
  await fsp.mkdir(opts.dir, { recursive: true, mode: 0o700 });
  const stale = join(opts.dir, ".tmp-old-0123456789abcdef");
  const fresh = join(opts.dir, ".tmp-new-fedcba9876543210");
  await fsp.writeFile(stale, STATE, { mode: 0o600 });
  await fsp.writeFile(fresh, STATE, { mode: 0o600 });
  const longAgo = new Date(Date.now() - 60 * 60 * 1000);
  await fsp.utimes(stale, longAgo, longAgo);
  await saveProfile(opts, "main", STATE);
  const files = await fsp.readdir(opts.dir);
  assert.ok(!files.includes(".tmp-old-0123456789abcdef"), "stale temp swept");
  assert.ok(files.includes(".tmp-new-fedcba9876543210"), "fresh temp (possible live writer) untouched");
});

test("save validates the state before touching disk; bad names fail every operation", async (t) => {
  const opts = await tempStore(t);
  await assert.rejects(async () => saveProfile(opts, "broken", "{not json"), /not.*valid|storage state/i);
  await assert.rejects(
    async () => saveProfile(opts, "broken", JSON.stringify({ cookies: 5 })),
    /storage state|storage-state/
  );
  // No catch fallback: if a buggy save left the directory unusable or
  // listProfiles threw, that failure must surface — not be manufactured
  // into the "nothing written" verdict.
  assert.deepEqual(await listProfiles(opts), [], "nothing was written for the invalid saves");
  // The directory itself must be absent or empty (an invalid save must not
  // even create it).
  const dirStat = await fsp.stat(opts.dir).catch(() => undefined);
  if (dirStat !== undefined) {
    assert.ok(dirStat.isDirectory(), "PROFILE_DIR is a directory");
    assert.deepEqual(await fsp.readdir(opts.dir), [], "the profile directory itself is still empty");
  }

  for (const bad of ["../evil", "Bad Name"]) {
    await assert.rejects(async () => saveProfile(opts, bad, STATE), /Invalid profile name/);
    await assert.rejects(async () => loadProfile(opts, bad), /Invalid profile name/);
    await assert.rejects(async () => deleteProfile(opts, bad), /Invalid profile name/);
  }
});
