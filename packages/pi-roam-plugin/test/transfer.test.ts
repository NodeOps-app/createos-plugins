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
import { bring, NAMED, send } from "../transfer.ts";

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

it("runs no hook that came from the sandbox", async () => {
  mine.sh(
    "mkdir hooks; echo > hooks/x; git add .; git commit -qm hooks; git config core.hooksPath hooks",
  );
  await sent();
  box.sh(
    "printf '#!/bin/sh\\ntouch ran\\n' > hooks/post-merge; cp hooks/post-merge hooks/reference-transaction; chmod +x hooks/*; git -c core.hooksPath=/dev/null add .; git commit -qm bad",
  );
  assert.equal((await brought()).branch, null);
  assert.ok(!existsSync(join(mine.home, "shop/ran")));
});

it("refuses to replace an ignored file there that is a tracked one here now", async () => {
  await sent();
  box.sh("echo precious > .env");
  mine.sh("echo tracked > .env; git add -f .env; git commit -qm tracked");
  await assert.rejects(sent(), /\.env/);
  assert.equal(box.sh("cat .env"), "precious");
});

it("refuses a folder there with only staged files, and one inside another repository", async () => {
  const inHome = (command: string) => execFileSync("bash", ["-ec", command], { cwd: box.home });
  inHome("git init -q staged; cd staged; echo precious > n; git add n; rm n");
  await assert.rejects(sent([], "staged"), /has files of its own/);
  inHome(
    "git init -q outer; cd outer; git config user.name T; git config user.email t@example.com; git commit -q --allow-empty -m x; mkdir in; echo precious > in/n",
  );
  await assert.rejects(sent([], "outer/in"), /has files of its own/);
});

it("goes on after a send that was cut off once the files were there", async () => {
  await sent();
  mine.sh("echo two > a; git commit -qam two; echo three > a");
  // The next steps of that send fail, as they would without a connection.
  box.sh("mkdir -p .git/refs/pi/work.lock");
  await assert.rejects(sent());
  box.sh("rmdir .git/refs/pi/work.lock");
  assert.equal(box.sh("cat a"), "three");
  await sent();
  assert.equal(box.sh("git log -1 --format=%s; git status --short"), "two\n M a");
  assert.equal(box.sh("git for-each-ref 'refs/pi/new*'"), "");
});

it("sends a branch again that was amended here while another was sent", async () => {
  await sent();
  mine.sh("git checkout -q -b feature; echo f > a; git commit -qam feature");
  await sent();
  mine.sh("git checkout -q main; echo amended > a; git commit -q --amend -am amended");
  await sent();
  assert.equal(box.sh("git log --format=%s"), "amended");
});

it("refuses to replace files put back there as they were sent, after a bring", async () => {
  await sent();
  box.sh("echo two > a; git commit -qam two");
  await brought();
  box.sh("echo one > a");
  await assert.rejects(sent(), /uncommitted changes/);
  assert.equal(box.sh("cat a"), "one");
});

it("tells an ignored file in the way of a folder from a folder that became a file", async () => {
  mine.sh("mkdir d; echo x > d/x; git add .; git commit -qm d");
  await sent();
  mine.sh("rm -r d; echo file > d; git add .; git commit -qm file");
  await sent();
  assert.equal(box.sh("cat d"), "file");
  box.sh("echo precious > local.json");
  mine.sh(
    "mkdir local.json; echo new > local.json/a; git add -f local.json; git commit -qm tracked",
  );
  await assert.rejects(sent(), /local\.json/);
  assert.equal(box.sh("cat local.json"), "precious");
});

it("leaves nothing here or there of a send or bring that failed, and no file it could mistake", async () => {
  mine.sh("echo SECRET > .env");
  execFileSync("bash", ["-c", "mkdir shop; echo precious > shop/xgit"], { cwd: box.home });
  await assert.rejects(sent([".env"]), /has files of its own/);
  rmSync(join(box.home, "shop"), { recursive: true });
  rmSync(box.tmp, { recursive: true });
  await assert.rejects(sent([".env"]));
  assert.deepEqual(readdirSync(mine.tmp), []);
  execFileSync("mkdir", [box.tmp]);
  await sent();
  box.sh("echo two > a; git commit -qam two");
  mine.sh("git checkout -q --orphan none");
  await assert.rejects(brought());
  assert.deepEqual([readdirSync(mine.tmp), readdirSync(box.tmp)], [[], []]);
});

it("tells whether a named file git ignores was edited there", async () => {
  mine.sh(
    "mkdir local; echo 1 > local/one; echo 1 > '.env'; echo 'local/' >> .gitignore; git commit -qam more",
  );
  await sent([".env", "local"]);
  const edited = () =>
    execFileSync("bash", ["-c", `${NAMED}\nif edited; then echo yes; else echo no; fi`], {
      cwd: join(box.home, "shop"),
      encoding: "utf8",
    }).trim();
  assert.equal(edited(), "no");
  box.sh("echo 2 > .env");
  assert.equal(edited(), "yes");
  await sent([".env"]);
  assert.equal(edited(), "no", "sent again");
  box.sh("echo 2 > local/one");
  assert.equal(edited(), "yes", "one of an earlier send");
  box.sh("echo 1 > local/one; rm .env");
  assert.equal(edited(), "yes", "gone");
});
