// What `send` and `bring` keep safe, with real git between two folders of this machine: no Pi and no sandbox.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { bring, send } from "../transfer.ts";

let top: string;
let mine: Side;
let box: Side;

type Side = { env: ExecutionEnv; home: string; tmp: string; sh(command: string): string };

/** A machine of its own as far as `transfer.ts` can tell: a home and a temporary folder. */
function side(name: string): Side {
  const home = join(top, name);
  const tmp = join(home, "tmp");
  execFileSync("mkdir", ["-p", tmp, join(home, "shop")]);
  const env = { ...process.env, HOME: home, TMPDIR: tmp, GIT_CONFIG_NOSYSTEM: "1" };
  const done = <T>(value: T) => ({ ok: true as const, value });
  return {
    home,
    tmp,
    sh: (command) =>
      execFileSync("bash", ["-ec", command], {
        cwd: join(home, "shop"),
        env,
        encoding: "utf8",
      }).trim(),
    env: {
      cwd: join(home, "shop"),
      exec: (command: string, options: { onOutput: (t: string, c: unknown, s: object) => void }) =>
        new Promise((resolve) => {
          const child = spawn("bash", ["-c", command], { cwd: home, env });
          for (const stream of ["stdout", "stderr"] as const)
            child[stream].on("data", (text) => options.onOutput(String(text), context, { stream }));
          child.on("close", (exitCode) => resolve(done({ exitCode })));
        }),
      readBinaryFile: async (path: string) => done(new Uint8Array(await readFile(path))),
      writeFile: async (path: string, bytes: Uint8Array) => done(await writeFile(path, bytes)),
      remove: async (path: string, options: object) => done(await rm(path, options)),
    } as unknown as ExecutionEnv,
  };
}

const sent = (files: string[] = [], to?: string) =>
  send(
    mine.env,
    box.env,
    { folder: join(mine.home, "shop"), name: "s1", files, ...(to ? { to } : {}) },
    context,
  );
const brought = (from = join(box.home, "shop"), name = "s1") =>
  bring(mine.env, box.env, { folder: join(mine.home, "shop"), name, from }, context);

beforeEach(() => {
  top = realpathSync(mkdtempSync(join(tmpdir(), "createos-transfer-")));
  mine = side("mine");
  box = side("box");
  rmSync(join(box.home, "shop"), { recursive: true });
  mine.sh(
    "git init -q -b main; git config user.name T; git config user.email t@example.com; printf '.env\\nlocal.json\\n' > .gitignore; echo one > a; git add .; git commit -qm first",
  );
});
afterEach(() => rmSync(top, { recursive: true, force: true }));

it("keeps the commits of every sandbox brought back at once", async () => {
  const copies = ["one", "two", "three", "four"];
  for (const to of copies) {
    await sent([], to);
    execFileSync("bash", ["-ec", `echo ${to} > ${to}; git add .; git commit -qm ${to}`], {
      cwd: join(box.home, to),
    });
  }
  await Promise.all(copies.map((to) => brought(join(box.home, to), to)));
  const kept = mine.sh("git log --branches --format=%s").split("\n").sort();
  assert.deepEqual(kept, ["first", ...copies].sort());
});

it("leaves an ignored file here alone when a commit there has one of that name", async () => {
  await sent();
  box.sh("echo theirs > local.json; git add -f local.json; git commit -qm config");
  mine.sh("echo mine > local.json");
  const { branch } = await brought();
  assert.equal(mine.sh("cat local.json"), "mine");
  assert.equal(mine.sh(`git show ${branch}:local.json`), "theirs");
});

it("puts commits on a branch when none is checked out here", async () => {
  mine.sh("git checkout -q --detach");
  await sent();
  box.sh("echo two > a; git commit -qam there");
  const { branch } = await brought();
  assert.equal(mine.sh(`git log -1 --format=%s ${branch}`), "there");
});

it("refuses to replace a branch there that has commits of its own", async () => {
  await sent();
  box.sh("git checkout -q -b feature; echo two > a; git commit -qam theirs; git checkout -q main");
  mine.sh("git checkout -q -b feature; echo three > b; git add .; git commit -qm mine");
  await assert.rejects(sent(), /commits you don't have/);
  assert.equal(box.sh("git log -1 --format=%s feature"), "theirs");
});

it("refuses to replace what is staged there, and leaves nothing of a refused send", async () => {
  mine.sh("echo SECRET > .env");
  await sent([".env"]);
  box.sh("echo staged > a; git add a; echo one > a");
  await assert.rejects(sent([".env"]), /uncommitted changes/);
  assert.equal(box.sh("git show :a"), "staged");
  assert.deepEqual([readdirSync(mine.tmp), readdirSync(box.tmp)], [[], []]);
});

it("sends again after a bring, to a clean copy, and what changed here meanwhile", async () => {
  await sent();
  box.sh("echo two > a; git commit -qam there");
  assert.deepEqual(await brought(), { commits: 1, branch: null, why: "" });
  mine.sh("echo more > b");
  await sent();
  assert.equal(box.sh("git status --short"), "?? b");
  assert.equal(readFileSync(join(box.home, "shop/a"), "utf8"), "two\n");
  assert.ok(!existsSync(join(mine.home, "shop/.git/FETCH_HEAD")));
});

it("refuses a folder there that has files and no commit", async () => {
  execFileSync("bash", ["-c", "mkdir shop; echo precious > shop/notes"], { cwd: box.home });
  await assert.rejects(sent(), /has files of its own/);
  assert.equal(box.sh("cat notes"), "precious");
});

it("sends the files as they are now, whatever an interrupted send left there", async () => {
  await sent();
  box.sh("git update-ref refs/pi/new/0-left HEAD");
  mine.sh("echo two > a");
  await sent();
  assert.equal(box.sh("cat a"), "two");
});

it("never moves a branch it made before", async () => {
  await sent();
  box.sh("echo there > b; git add b; git commit -qm there");
  mine.sh("echo here > c; git add c; git commit -qm here");
  const before = box.sh("git rev-parse refs/pi/head");
  const { branch } = await brought();
  mine.sh(`git checkout -q ${branch}; echo fix > b; git commit -qam fix; git checkout -q main`);
  // As after an answer that was lost: the sandbox still thinks nothing was brought.
  box.sh(`git update-ref refs/pi/head ${before}`);
  assert.equal((await brought()).branch, branch);
  assert.equal(mine.sh(`git log -1 --format=%s ${branch}`), "fix");
});
