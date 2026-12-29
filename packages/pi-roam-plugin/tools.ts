// The agents' sandbox tools, behind code mode. `create` and `list` ask the server; the others work from the session's
// worker, over the same connection the session's own tools have to the machine. The agents decide when to use them.

import {
  agentTool,
  arr,
  type Context,
  described,
  forbidden,
  int,
  invalid,
  type JsonValue,
  nul,
  obj,
  opt,
  str,
  union,
  withTicks,
} from "@earendil-works/pi-roam/v1";
import type {
  ExecutionEnv,
  PromptSection,
  ToolExecutionApi,
} from "@earendil-works/pi-roam/v1/worker";
import {
  defineTool,
  type HarnessTool,
  type HeldThing,
} from "@earendil-works/pi-roam/v1/worker/harness";
import {
  CreateArgs,
  Listed,
  Listing,
  type SandboxMachine,
  SandboxMachineId,
  SandboxTools,
} from "./contract.ts";
import { bring, send } from "./transfer.ts";

const tool = (name: string) => agentTool(SandboxTools.name, name);

export const DESCRIPTION =
  "CreateOS sandboxes: cloud Linux machines you make, send code to, run in and bring commits back from.";

/** What agents are told while they have the tools: one constant text, so the provider's cache keeps it. */
export const SECTION: PromptSection = {
  key: "createos-sandboxes",
  render: () => TEXT,
};

const TEXT = `CreateOS sandboxes: you may make cloud Linux machines and use them as you see fit, several at once: for a heavy build or test suite, work that can run side by side, something you don't trust, or a clean machine. Small things are quicker where you are. From codemode, with t = tools and p = "${tool("")}":
const { machine } = await t[p + "create"]({ name: "tests" });
const { folder } = await t[p + "send"]({ machine, files: [".env"] }); // this repository as it is now, with files git ignores
const { exitCode, output } = await t[p + "run"]({ machine, folder, command: "bun install && bun test" });
await t[p + "bring"]({ machine, from: folder }); // its new commits, here
await t.pi__things__workspace__remove({ thing: machine }); // when done with it
A subagent works there with location: { machine, folder } in spawn: tell it to commit; then bring. Commit here before you send what you will bring back. A sandbox has no git hooks of yours and no logins but what you send (~/ paths too). Its tools may be other versions than the repository pins (packageManager, .tool-versions): install those first, or tests may fail there only. Open a port to the web only when the person asks to see the app or the task can't go on without it: anyone with the address gets in, to every port of that sandbox. Then work there, serve plain HTTP on the port, open it as a public forward (a new address can take 30 seconds), and close it when it has served. Commit and bring as you go: a sandbox ends after 24 hours, maintenance at CreateOS can cut a command off, and one where no command ran for an hour is removed once its git repositories have nothing you didn't bring (new files that git ignores, or that are elsewhere, don't count).`;

type Tools = HeldThing<typeof SandboxTools>;
type Machines = readonly HeldThing<typeof SandboxMachine>[];

/** What the tools reach: the thing they come from, the sandboxes held now, and one's environment. */
export type Reach = {
  readonly tools: Tools;
  readonly machines: () => Machines;
  readonly env: (
    machine: SandboxMachineId,
    folder: string,
    context: Context,
  ) => Promise<ExecutionEnv>;
};

const MACHINE = described(SandboxMachineId, "The sandbox: `machine` of create or list.");
const HERE = opt(
  described(str(), "The repository's folder where you work; the one you are in by default."),
);

const answer = <T extends JsonValue>(text: string, structuredOutput: T) => ({
  output: [{ type: "text" as const, text }],
  structuredOutput,
});

/** The most output `run` answers; the end is what tells. */
const KEEP = 60_000;

export function sandboxTools(reach: Reach): readonly HarnessTool[] {
  const use = () => {
    const granted = withTicks(reach.tools.ref, "use");
    if (granted === undefined) throw forbidden("createos: the sandbox tools are switched off here");
    return granted;
  };
  const here = (api: ToolExecutionApi): ExecutionEnv => {
    if (api.env === undefined) throw invalid("args", "createos: you work on no machine here");
    return api.env;
  };
  /** The sandbox's name in refs and branches. */
  const nameOf = (machine: SandboxMachineId) => `s${machine.replaceAll("-", "").slice(-10)}`;
  return [
    defineTool({
      name: tool("create"),
      description:
        "Make a sandbox: a Linux machine of this session's, ready in about a second, deleted with the session. " +
        "Answers { machine, name, status, size, expires }. You work in it as root, home /root.",
      parameters: CreateArgs,
      structuredOutputSchema: Listed,
      replay: "safe", // keyed by the call: run again, it answers the same sandbox
      execute: async (args, api, context) => {
        const made = await use().create(
          { request: `${api.conversationId}:${api.callId}`, args },
          context,
        );
        return answer(`Made ${made.name} (${made.size}), machine ${made.machine}.`, made);
      },
    }),
    defineTool({
      name: tool("list"),
      description:
        "The sandboxes you may use: { running, max, sandboxes }. running counts every one of the account's Pis.",
      parameters: obj({}),
      structuredOutputSchema: Listing,
      replay: "safe",
      execute: async (_args, _api, context) => {
        const all = await use().list({}, context);
        const lines = all.sandboxes.map(
          (one) => `${one.machine} ${one.name} ${one.size} ${one.status}`,
        );
        return answer([`${all.running} of ${all.max} in use.`, ...lines].join("\n"), all);
      },
    }),
    defineTool({
      name: tool("pause"),
      description:
        "Pause a sandbox you need later: its files and memory stay, its programs stand still, a command running there is cut off. The next use starts it again, a request to its public port too. It still counts and still ends at its time.",
      parameters: obj({ machine: MACHINE }),
      structuredOutputSchema: obj({}),
      replay: "safe",
      execute: async ({ machine }, _api, context) => {
        const held = reach.machines().find((one) => one.thing === machine);
        const run = held === undefined ? undefined : withTicks(held.ref, "run");
        if (run === undefined) throw invalid("args", `createos: no sandbox ${machine} of yours`);
        await run.pause({}, context);
        return answer("Paused.", {});
      },
    }),
    defineTool({
      name: tool("send"),
      description:
        "Put a git repository in a sandbox as it is now: its history, branch and uncommitted changes. Again: only what is new; refused while the folder there has work you don't have. Answers { folder }, where it is there.",
      parameters: obj({
        machine: MACHINE,
        folder: HERE,
        to: opt(
          described(str(), "The folder there, from its home; the repository's name by default."),
        ),
        files: opt(
          described(
            arr(str()),
            'Files or folders git ignores to copy too, from the repository\'s top (".env") or your home ("~/.npmrc"). They replace the ones there.',
          ),
        ),
      }),
      structuredOutputSchema: obj({ folder: str() }),
      execute: async ({ machine, folder, to, files = [] }, api, context) => {
        const env = here(api);
        const there = await reach.env(machine, "/", context);
        const sent = await send(
          env,
          there,
          {
            folder: folder ?? env.cwd,
            name: nameOf(machine),
            files,
            ...(to === undefined ? {} : { to }),
          },
          context,
        );
        return answer(`It is in ${sent.folder}.`, sent);
      },
    }),
    defineTool({
      name: tool("run"),
      description: `Run a bash command in a sandbox and wait for it: { exitCode, output }. output is stdout and stderr together, its last ${KEEP / 1000} KB. "Killed" or 137: out of memory, so run less at once or make a sandbox of size 8x16.`,
      parameters: obj({
        machine: MACHINE,
        command: str({ min: 1 }),
        folder: opt(described(str(), "Where, there; its home by default.")),
        minutes: opt(
          described(int({ min: 1, max: 240 }), "The longest it may take; 30 by default."),
        ),
      }),
      structuredOutputSchema: obj({ exitCode: int(), output: str() }),
      execute: async ({ machine, command, folder = "/root", minutes = 30 }, api, context) => {
        const env = await reach.env(machine, folder, context);
        let output = "";
        const ran = await env.exec(
          command,
          {
            timeout: minutes * 60,
            onOutput: (text) => {
              output = (output + text).slice(-KEEP);
              api.output(text);
            },
          },
          context,
        );
        if (!ran.ok) {
          const { message } = ran.error;
          if (!/connection|pi-env/i.test(message)) throw ran.error;
          throw new Error(
            `${message}: the command may have run, or part of it. The sandbox is still there: look there before you run it again.`,
          );
        }
        const { exitCode } = ran.value;
        return answer(`${output}\nExit code ${exitCode}.`, { exitCode, output });
      },
    }),
    defineTool({
      name: tool("bring"),
      description:
        "Bring the commits made in a sandbox's copy to the repository here, whose branch moves on to them. When it can't (it has commits or changes of its own), they are on `branch` for you to merge. Answers { commits, branch, why }.",
      parameters: obj({
        machine: MACHINE,
        from: described(str(), "The repository's folder there: `folder` of send."),
        folder: HERE,
      }),
      structuredOutputSchema: obj({ commits: int(), branch: union([str(), nul()]), why: str() }),
      execute: async ({ machine, from, folder }, api, context) => {
        const env = here(api);
        const there = await reach.env(machine, "/", context);
        const got = await bring(
          env,
          there,
          { folder: folder ?? env.cwd, name: nameOf(machine), from },
          context,
        );
        return answer(
          got.commits === 0
            ? "No new commits there."
            : got.branch === null
              ? `${got.commits} new commits, on your branch now.`
              : `${got.commits} new commits, on ${got.branch}: your branch couldn't move on to them. ${got.why}`,
          got,
        );
      },
    }),
  ];
}
