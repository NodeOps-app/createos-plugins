// A real temporary Pi with the plugin, a project whose agents hold the sandbox tools, and a scripted model.

import { mkdtemp, realpath, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Ctx,
  BACKGROUND_CONTEXT as context,
  idOf,
  type PiRoamPrincipal,
  type SessionId,
  sessionOf,
  ThingsList,
  until,
  uuidv7,
  type WorkspaceId,
  withTicks,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import {
  AgentConversation,
  AgentKind,
  SessionWorkspace,
} from "@earendil-works/pi-roam/v1/sessions";
import { makeWorkspace, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import {
  callAnswer,
  ids,
  owner,
  type PagePerson,
  TEST_MODEL_PROVIDER,
  type TestServer,
  testModelProvider,
  testServer,
  within,
} from "@earendil-works/pi-roam/v1/testing";

export const PLUGIN = fileURLToPath(new URL("../", import.meta.url));
export { context };

export type World = {
  readonly t: TestServer;
  readonly person: PagePerson;
  readonly project: WorkspaceId;
  readonly machine: MachineId;
  readonly repo: string;
  sh(command: string): string;
  as<T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T>;
  /** A new session of the project whose agent runs `code` (code mode, \`p\` the tools' prefix); what it returned.
   *  A subagent of it runs `code` too: there it returns nothing. */
  agent(code: string): Promise<{ session: SessionId; value: unknown }>;
  close(): Promise<void>;
};

export async function world(plugins: readonly string[] = []): Promise<World> {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "createos-test-")));
  const repo = join(temp, "shop");
  const sh = (command: string) =>
    execFileSync("sh", ["-c", command], { cwd: repo, encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  sh(
    "git config user.name T && git config user.email t@example.com && (echo .env; echo ignored) > .gitignore && echo one > a && git add . && git commit -qm first",
  );
  const t = await testServer({ plugins: [PLUGIN, ...plugins, TEST_MODEL_PROVIDER] }, context);
  const person = await owner(t, context);
  let project!: WorkspaceId;
  let machine!: MachineId;
  await t.host.root(async (ctx) => {
    const things = await ctx.get(Things, {});
    machine = (await ctx.get(OneThing, { kind: ThisDevice.name })).thing.value as MachineId;
    ({ workspace: project } = await makeWorkspace(
      things,
      Project,
      {
        workspace: await things.pi({}, ctx),
        name: "Shop",
        input: { folder: ids.folder(repo), machine },
        by: { kind: "person", person: person.person },
      },
      ctx,
    ));
  }, context);
  const as: World["as"] = async (fn) => (await t.client(person, context)).root(fn, context);
  return {
    t,
    person,
    project,
    machine,
    repo,
    sh,
    as,
    agent: async (code) => {
      const out = join(temp, `answer-${uuidv7()}.json`);
      const script = `const t = tools, p = "createos__sandboxes__tools__"; let value;
try { value = { ok: await (async () => { ${code} })() }; } catch (error) { value = { threw: String(error?.message ?? error) }; }
if (JSON.stringify(value) !== "{}") await tools.write({ path: ${JSON.stringify(out)}, content: JSON.stringify(value) });`;
      const provider = await testModelProvider(
        t,
        {
          workspace: project,
          by: person,
          script: [callAnswer("codemode", { code: script }), "Done."],
        },
        context,
      );
      const model = { provider, model: ids.model("faux-1"), thinking: "off" } as const;
      const session = await t.host.root(async (ctx) => {
        const things = await ctx.get(Things, {});
        const by = { kind: "person", person: person.person } as const;
        const made = await makeWorkspace(
          things,
          SessionWorkspace,
          {
            workspace: project,
            name: "Agent",
            input: {
              model,
              location: { kind: "folder", location: { folder: ids.folder(repo), machine } },
            },
            by,
          },
          ctx,
        );
        return sessionOf(made.workspace);
      }, context);
      await as(async (ctx) => {
        const list = await ctx.get(ThingsList, {
          workspace: session,
          kind: AgentKind.name,
          from: "",
        });
        const [row] = (
          await until(list.list, (now) => now.rows.length > 0, within("the agent", ctx))
        ).rows;
        const held = await ctx.get(AgentKind.contract, {
          workspace: session,
          thing: idOf(AgentKind, row!)!,
        });
        const main = (await until(
          held.main,
          (key) => key !== null,
          within("the conversation", ctx),
        ))!;
        const feed = await ctx.get(AgentConversation, { session, conversation: main });
        await withTicks(feed, "send")!.submit(
          { parts: ["Go."], whenBusy: "steer", requestId: uuidv7() },
          ctx,
        );
      });
      for (const end = Date.now() + 170_000; !existsSync(out); ) {
        if (Date.now() > end) throw new Error("the agent didn't answer");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      const value = JSON.parse(readFileSync(out, "utf8")) as { ok?: unknown; threw?: string };
      rmSync(out);
      if (value.threw !== undefined) throw new Error(value.threw);
      return { session, value: value.ok };
    },
    close: async () => {
      await t.close(context);
      await rm(temp, { recursive: true, force: true });
    },
  };
}
