// What agents do with the tools, in real sessions of a real Pi: against a stand-in for CreateOS, or the real one with
// CREATEOS_LIVE=1 and a sign-in on this machine (it makes and destroys real sandboxes).

import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, it } from "node:test";
import { type SessionId, Workspace, type WorkspaceId, withTicks } from "@earendil-works/pi-roam/v1";
import {
  bash,
  createSandbox,
  destroySandbox,
  localKey,
  openSandboxChannel,
  sandboxesOf,
} from "../api.ts";
import { look, sweep } from "../sweep.ts";
import { SandboxChannels } from "../channels.ts";
import { MAX_SANDBOXES, type SandboxMachineId } from "../contract.ts";
import { type Fake, fakeCreateOS, KEY } from "./fake.ts";
import { context, type World, world } from "./world.ts";

const LIVE = process.env.CREATEOS_LIVE === "1";
let fake: Fake | undefined;
let w: World;
let before_: number;

/** The Pis' sandboxes that exist at CreateOS now. */
const existing = async () => (await sandboxesOf({ header: "X-Api-Key", token: localKey() })).size;
/** Waits until as many exist as before the test. */
async function noneLeft(): Promise<void> {
  for (const end = Date.now() + 30_000; (await existing()) > before_; ) {
    assert.ok(Date.now() < end, "a sandbox outlived its machine in Pi");
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** Removes session `session`, as a person does. */
const remove = (session: SessionId) =>
  w.as(async (ctx) => {
    const project = await ctx.get(Workspace, { workspace: w.project });
    await withTicks(project, "move")!.removeWorkspace(
      { workspace: session as string as WorkspaceId },
      ctx,
    );
  });

before(async () => {
  if (!LIVE) {
    fake = await fakeCreateOS();
    process.env.CREATEOS_SANDBOX_URL = fake.url;
    process.env.CREATEOS_API_KEY = KEY;
  }
  before_ = await existing();
  w = await world();
});
after(async () => {
  await w?.close();
  fake?.close();
});

it("sends a repository as it is, runs there and brings the commits back", async () => {
  writeFileSync(join(w.repo, ".env"), "SECRET=1\n");
  w.sh("echo two > a && echo new > b && mkdir ignored && echo kept > ignored/one");
  const { value } = await w.agent(`
const { machine, status } = await t[p + "create"]({ name: "My tests, all of them!" });
let outside; try { await t[p + "send"]({ machine, files: ["/etc/hosts"] }); } catch (e) { outside = String(e.message ?? e); }
const { folder } = await t[p + "send"]({ machine, files: [".env", ${JSON.stringify(join(w.repo, "ignored/one"))}] });
const run = (command) => t[p + "run"]({ machine, folder, command });
const seen = await run("cat .env ignored/one a b; git status --short; git log --format=%s; git branch --show-current");
const failed = await run("echo oops >&2; exit 3");
let refused; await run("echo mine > c && git add c"); try { await t[p + "send"]({ machine }); } catch (e) { refused = String(e.message ?? e); }
let dirty; try { await t[p + "bring"]({ machine, from: folder }); } catch (e) { dirty = String(e.message ?? e); }
const staged = (await run("git diff --cached --name-only")).output;
await run("git commit -qm there");
await t.bash({ command: "git add -A && git commit -qm here" });
const diverged = await run("git stash -uq; git log -1 --format=%s");
const brought = await t[p + "bring"]({ machine, from: folder });
const list = await t[p + "list"]({});
await t.pi__things__workspace__remove({ thing: machine });
return { status, folder, outside, seen, failed, refused, dirty, staged, brought, list, machine };`);
  const got = value as Record<string, never> & {
    seen: { output: string };
    failed: { exitCode: number; output: string };
    brought: { commits: number; branch: string };
    list: {
      sandboxes: { machine: string; status: string; name: string; size: string }[];
      max: number;
    };
  };
  assert.equal(got.seen.output, "SECRET=1\nkept\ntwo\nnew\n M a\n?? b\nfirst\nmain\n");
  assert.match(got.outside, /name it from the repository's top/);
  assert.deepEqual([got.failed.exitCode, got.failed.output], [3, "oops\n"]);
  assert.match(got.refused, /uncommitted changes/);
  assert.equal(got.staged, "c\n", "a refusal leaves what was staged");
  assert.match(got.dirty, /commit them there first/);
  // Both sides have a commit the other lacks: nothing here is touched, the sandbox's is on a branch.
  assert.equal(got.brought.commits, 1);
  assert.match(got.brought.branch, /^sandbox\/s\w+-\w+$/);
  assert.equal(w.sh("git log -1 --format=%s"), "here");
  assert.equal(w.sh(`git log -1 --format=%s ${got.brought.branch}`), "there");
  assert.equal(w.sh("git for-each-ref refs/pi-sandbox"), "", "no refs are left behind");
  const mine = got.list.sandboxes.find((one) => one.machine === got.machine);
  assert.equal(mine?.status, "running");
  assert.equal(mine?.size, "8x8");
  assert.match(mine!.name, /^my-tests-/);
  await noneLeft();
});

it("moves the branch on when it can, sends only what is new, and works on after a pause", async () => {
  w.sh("git reset -q --hard && git clean -fdq");
  const { value } = await w.agent(`
const { machine } = await t[p + "create"]({ size: "2x4" });
const { folder } = await t[p + "send"]({ machine });
const work = (n) => t[p + "run"]({ machine, folder, command: "echo " + n + " > n && git add n && git commit -qm n" + n });
await work(1);
const one = await t[p + "bring"]({ machine, from: folder });
const none = await t[p + "bring"]({ machine, from: folder });
await t.bash({ command: "echo x > x && git add x && git commit -qm x" });
await t[p + "send"]({ machine });
await t[p + "pause"]({ machine });
const paused = (await t[p + "list"]({})).sandboxes.find((s) => s.machine === machine).status;
await work(2);
const two = await t[p + "bring"]({ machine, from: folder });
await t.pi__things__workspace__remove({ thing: machine });
return { one, none, two, paused };`);
  const { paused, ...brought } = value as Record<string, unknown>;
  assert.match(String(paused), /^paus/);
  assert.deepEqual(brought, {
    one: { commits: 1, branch: null, why: "" },
    none: { commits: 0, branch: null, why: "" },
    two: { commits: 1, branch: null, why: "" },
  });
  assert.equal(w.sh("git log -4 --format=%s"), "n2\nx\nn1\nhere");
  assert.equal(w.sh("git status --short"), "");
  await noneLeft();
});

it("puts a subagent and Pi's own tools to work in a sandbox", async () => {
  const { value } = await w.agent(`
if (/elsewhere/.test(JSON.stringify(await t.bash({ command: "pwd" })))) return void (await t.bash({ command: "pwd > by-subagent" }));
const { machine } = await t[p + "create"]({ size: "2x4" });
const { folder } = await t[p + "send"]({ machine, to: "elsewhere" });
await t.pi__subagents__tools__spawn({ name: "there", task: "Go.", location: { machine, folder }, wait: true });
const seen = await t[p + "run"]({ machine, folder, command: "cat by-subagent; pwd" });
await t.pi__things__workspace__remove({ thing: machine });
return { folder, seen };`);
  const { folder, seen } = value as { folder: string; seen: { output: string } };
  assert.match(folder, /\/elsewhere$/);
  assert.equal(seen.output, `${folder}\n${folder}\n`);
  assert.ok(!existsSync(join(w.repo, "by-subagent")), "nothing ran here");
  await noneLeft();
});

it("sends a worktree with the main checkout's ignored files", async () => {
  w.sh("git worktree add -q -b card ../card");
  const { value } = await w.agent(`
const { machine } = await t[p + "create"]({ size: "2x4" });
const folder = ${JSON.stringify(join(w.repo, "../card"))};
let missing; try { await t[p + "send"]({ machine, folder, files: [".nope"] }); } catch (e) { missing = String(e.message ?? e); }
const sent = await t[p + "send"]({ machine, folder, files: [".env"] });
const { output } = await t[p + "run"]({ machine, folder: sent.folder, command: "grep -c SECRET .env; git branch --show-current" });
await t.pi__things__workspace__remove({ thing: machine });
return { output, missing };`);
  const { output, missing } = value as { output: string; missing: string };
  assert.equal(output, "1\ncard\n");
  assert.match(missing, /there is no \.nope/);
  await noneLeft();
});

it("gives a port an address for anyone, only when asked for a public one", async () => {
  const { value, session } = await w.agent(`
const { machine } = await t[p + "create"]({ size: "2x4" });
if (${LIVE}) await t[p + "run"]({ machine, command: "mkdir -p site && echo from-there > site/index.html && cd site && (setsid nohup python3 -m http.server 3000 --bind 0.0.0.0 >/dev/null 2>&1 &)" });
await t.pi__sessions__session__configure({ location: { machine, folder: "/tmp" } });
let quiet; try { await t.pi__ports__forwards__open({ port: 3000 }); } catch (e) { quiet = String(e.message ?? e); }
const { publicUrl } = await t.pi__ports__forwards__open({ port: 3000, public: true, name: "site" });
await t.pi__sessions__session__configure({ location: { machine: ${JSON.stringify(w.machine)}, folder: ${JSON.stringify(w.repo)} } });
let page = "";
for (let i = 0; ${LIVE} && i < 20 && !/from-there/.test(page); i++) page = (await t.bash({ command: "sleep 1; curl -sm 5 " + publicUrl })).output;
return { quiet, publicUrl, page };`);
  const { quiet, publicUrl, page } = value as { quiet: string; publicUrl: string; page: string };
  assert.match(quiet, /public/);
  assert.match(publicUrl, /^https:\/\/\S+-3000\./);
  if (LIVE) assert.match(page, /from-there/);
  await remove(session);
  await noneLeft();
});

it("closes a sandbox to the web again when it got no address", { skip: LIVE }, async () => {
  fake!.addresses = false;
  const { session } = await w.agent(`
const { machine } = await t[p + "create"]({ size: "1x2" });
await t.pi__sessions__session__configure({ location: { machine, folder: "/tmp" } });
await t.pi__ports__forwards__open({ port: 3000, public: true }).catch(() => {});
await t.pi__sessions__session__configure({ location: { machine: ${JSON.stringify(w.machine)}, folder: ${JSON.stringify(w.repo)} } });
return 1;`);
  fake!.addresses = true;
  assert.ok(fake!.calls.some((call) => call.startsWith("PATCH")));
  assert.deepEqual(
    fake!.live().map((box) => box.web),
    [false],
  );
  await remove(session);
  await noneLeft();
});

it("destroys a sandbox whose labels were changed", { skip: LIVE }, async () => {
  const { session } = await w.agent(`await t[p + "create"]({ size: "1x2" }); return 1;`);
  for (const box of fake!.live()) box.labels = {};
  await remove(session);
  for (const end = Date.now() + 10_000; fake!.live().length > 0; ) {
    assert.ok(Date.now() < end, "it was left running");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
});

it("tries again when no host has room, and answers once it runs", { skip: LIVE }, async () => {
  fake!.noRoom = 2;
  const { value, session } = await w.agent(`return await t[p + "create"]({ size: "1x2" });`);
  assert.equal((value as { status: string }).status, "running");
  assert.equal(fake!.live()[0]?.status, "running");
  await remove(session);
  await noneLeft();
});

it("says that a command may have run when the connection is lost", { skip: LIVE }, async () => {
  const lost = w.agent(`
const { machine } = await t[p + "create"]({ size: "1x2" });
try { return await t[p + "run"]({ machine, folder: (await t[p + "send"]({ machine })).folder, command: "touch started; sleep 20" }); } catch (e) { return String(e.message ?? e); }`);
  for (
    const end = Date.now() + 15_000;
    ;
    await new Promise((resolve) => setTimeout(resolve, 100))
  ) {
    if (fake!.live().some((box) => existsSync(join(box.home, "shop/started")))) break;
    assert.ok(Date.now() < end, "it never started");
  }
  fake!.cut();
  const { value, session } = await lost;
  assert.match(String(value), /look there before you run it again/);
  await remove(session);
  await noneLeft();
});

it("refuses to open a port CreateOS never lets through", { skip: LIVE }, async () => {
  const { value, session } = await w.agent(`
const { machine } = await t[p + "create"]({ size: "1x2" });
await t.pi__sessions__session__configure({ location: { machine, folder: "/tmp" } });
let why = "opened"; try { await t.pi__ports__forwards__open({ port: 5900, public: true }); } catch (e) { why = String(e.message ?? e); }
await t.pi__sessions__session__configure({ location: { machine: ${JSON.stringify(w.machine)}, folder: ${JSON.stringify(w.repo)} } });
return why;`);
  assert.match(String(value), /5900/);
  await remove(session);
  await noneLeft();
});

it("removes an agent's sandbox nobody uses, and no other", { skip: LIVE }, async () => {
  const round = () => w.t.host.root(sweep, context);
  const { value, session } = await w.agent(
    `return (await t[p + "create"]({ size: "1x2" })).machine;`,
  );
  for (const found of ["in use", "unsaved work in /root/shop", "unclear: no pgrep"]) {
    fake!.look = found;
    assert.deepEqual(await round(), [], found);
  }
  fake!.look = "unused";
  const [box] = fake!.live();
  box!.web = true;
  assert.deepEqual(await round(), [], "open to the web");
  box!.web = false;
  const { "pi-roam-agent": agent, ...person } = box!.labels;
  box!.labels = person;
  assert.deepEqual(await round(), [], "a person's");
  box!.labels = { ...person, "pi-roam-agent": agent!, "pi-roam-thing": "of-another-pi" };
  assert.deepEqual(await round(), [], "another Pi's");
  box!.labels = { ...person, "pi-roam-agent": agent! };
  assert.deepEqual(await round(), [value]);
  await noneLeft();
  await remove(session);
  const used = await w.agent(`
const { machine } = await t[p + "create"]({ size: "1x2" });
return (await t[p + "send"]({ machine })).folder;`);
  assert.deepEqual(await round(), [], "just used, whatever the look found");
  await remove(used.session);
  const opened = await w.agent(`return (await t[p + "create"]({ size: "1x2" })).machine;`);
  // As opening a port does first.
  await w.t.host.root(
    async (ctx) =>
      (await ctx.get(SandboxChannels, {})).use({ machine: opened.value as SandboxMachineId }, ctx),
    context,
  );
  assert.deepEqual(await round(), [], "a port is being opened");
  fake!.look = "in use";
  await remove(opened.session);
  await noneLeft();
});

it(
  "tells a sandbox that is used, or has unsaved work, from one that isn't",
  { skip: !LIVE },
  async () => {
    const auth = { header: "X-Api-Key", token: localKey() } as const;
    const thing = `look-${Date.now()}`;
    const { id } = await createSandbox(auth, thing, { name: "look", size: "2x4", hours: 1 });
    const run = (script: string) => bash(auth, id, script, AbortSignal.timeout(60_000));
    try {
      assert.equal(await look(auth, id, 5), "in use", "the first look");
      // It still starts things of its own.
      await new Promise((resolve) => setTimeout(resolve, 3000));
      await look(auth, id, 5);
      await new Promise((resolve) => setTimeout(resolve, 6000));
      assert.equal(await look(auth, id, 5), "unused");
      await run("true");
      assert.equal(await look(auth, id, 5), "in use", "after one short command");
      await run(
        "cd; mkdir -p project/.worktrees; cd project/.worktrees; git init -q r; ln -s $PWD/r ~/r; cd r; git config user.name T; git config user.email t@e; echo 1 > a",
      );
      await look(auth, id, 0);
      assert.match(
        await look(auth, id, 0),
        /unsaved work in \/root\/project\/.worktrees\/r/,
        "a new file",
      );
      await run("cd ~/r; git add a; git commit -qm a");
      assert.match(await look(auth, id, 0), /unsaved/, "a commit not brought");
      await run(
        "cd ~/r; git tag mine; git checkout -q --detach; git branch -D master main 2>/dev/null",
      );
      assert.match(await look(auth, id, 0), /unsaved/, "only a tag has it");
      await run("cd ~/r; git update-ref refs/pi/have/x HEAD");
      assert.equal(await look(auth, id, 0), "unused", "brought");
      await run("cd ~/r; git update-index --assume-unchanged a; echo 2 > a");
      assert.match(await look(auth, id, 0), /unsaved/, "a change git was told not to see");
      await run(
        "cd ~/r; git update-index --no-assume-unchanged a; echo 1 > a; echo broken > .git/index",
      );
      assert.notEqual(await look(auth, id, 0), "unused", "a broken repository");
      await run("rm -rf ~/r ~/project; docker run -d alpine sleep 600 >/dev/null 2>&1");
      await look(auth, id, 3);
      await new Promise((resolve) => setTimeout(resolve, 4000));
      assert.equal(await look(auth, id, 3), "in use", "a container");
      await run("docker kill $(docker ps -q) >/dev/null");
      await run("(exec -a 'pi-env-0a serve' bash -c 'sleep 60; true') >/dev/null 2>&1 & sleep 1");
      await look(auth, id, 3);
      await new Promise((resolve) => setTimeout(resolve, 4000));
      assert.equal(await look(auth, id, 3), "in use", "a long quiet command");
    } finally {
      await destroySandbox(auth, thing, id);
    }
  },
);

it("destroys a session's sandboxes with the session", async () => {
  const { session } = await w.agent(`await t[p + "create"]({ size: "1x2" }); return 1;`);
  assert.ok((await existing()) > before_);
  await remove(session);
  await noneLeft();
});

it(
  "keeps trying to destroy a sandbox of an account Pi is signed out of",
  { skip: LIVE },
  async () => {
    const { session } = await w.agent(`await t[p + "create"]({ size: "1x2" }); return 1;`);
    fake!.signInAs("two");
    await remove(session);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(fake!.live().length, 1, "Pi still knows of it");
    fake!.signInAs("one");
    await noneLeft();
  },
);

it("never passes the limit, also with makes at the same moment", { skip: LIVE }, async () => {
  const free = MAX_SANDBOXES - (await existing());
  const { value } = await w.agent(`
const all = await Promise.allSettled(Array.from({ length: ${free + 3} }, () => t[p + "create"]({ size: "1x2" })));
return { made: all.filter((one) => one.status === "fulfilled").length, why: String(all.find((one) => one.status === "rejected").reason) };`);
  const { made, why } = value as { made: number; why: string };
  assert.equal(made, free);
  assert.match(why, new RegExp(`All ${MAX_SANDBOXES} sandboxes are in use`));
  assert.equal(fake!.live().length, MAX_SANDBOXES);
});

it("counts a sandbox that wakes while the others are counted", { skip: LIVE }, async () => {
  const other = await fakeCreateOS();
  process.env.CREATEOS_SANDBOX_URL = other.url;
  const auth = { header: "X-Api-Key", token: KEY } as const;
  try {
    await Promise.all(
      Array.from({ length: MAX_SANDBOXES }, (_, i) =>
        createSandbox(auth, `one-${i}`, { name: "x", size: "1x2" }),
      ),
    );
    const [box] = other.live();
    box!.status = "resuming";
    // As it goes when it is used: it runs again between the two lists that could show it.
    const waking = openSandboxChannel(
      auth,
      box!.id,
      "aa",
      { data() {}, log() {}, end() {} },
      AbortSignal.timeout(10_000),
    ).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 100));
    other.onList = (status) => status === "running" && (box!.status = "running");
    await assert.rejects(createSandbox(auth, "more", { name: "x", size: "1x2" }), /are in use/);
    await waking;
  } finally {
    process.env.CREATEOS_SANDBOX_URL = fake!.url;
    other.close();
  }
});

it("leaves the credential nowhere in Pi's data", async () => {
  const key = localKey();
  for (const entry of await readdir(w.t.dataDir, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isFile() && existsSync(path)) assert.ok(!(await readFile(path)).includes(key), path);
  }
});
