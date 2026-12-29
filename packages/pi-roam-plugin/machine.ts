// The two kinds on the server. A sandbox is created in its thing's `making` and destroyed in its `deleted`, both by the
// thing's id as a label: Pi runs `deleted` after a refused or interrupted make too, and again until it succeeds, so no
// sandbox outlives its machine in Pi.

import {
  arr,
  type Ctx,
  type FacetHost,
  forbidden,
  nul,
  type PiRoamPrincipal,
  Problem,
  union,
} from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { Forward } from "@earendil-works/pi-roam/v1/ports";
import {
  callerOfPrincipal,
  givesTo,
  makeThing,
  Things,
  thingServer,
} from "@earendil-works/pi-roam/v1/server";
import {
  machineGone,
  machineStatus,
  reconnectMachine,
} from "@earendil-works/pi-roam/v1/server/environments";
import { createSandbox, destroySandbox, pauseSandbox, said, sandboxesOf, whoAmI } from "./api.ts";
import { SandboxChannels } from "./channels.ts";
import {
  DEFAULT_IMAGE,
  DEFAULT_SIZE,
  MAX_SANDBOXES,
  Sandbox,
  SandboxMachine,
  type SandboxMachineId,
  SandboxTools,
} from "./contract.ts";
import { messages } from "./messages.ts";
import { Keeper, SandboxFacts } from "./own.ts";
import { sandboxesPlugin } from "./plugin.ts";
import { sandboxError } from "./problems.ts";
import { works } from "./works.ts";

const NONE: Sandbox = { id: "", name: "", size: "", image: "", account: "", expires: null };

/** A machine's sandbox, written by its make. */
export const SandboxValue = sandboxesPlugin.thingValue(SandboxMachine, "sandbox", {
  version: 1,
  schema: Sandbox,
  empty: NONE,
});

/** The last problem reaching it (`null`: none since a connection worked). */
const ProblemValue = sandboxesPlugin.thingValue(SandboxMachine, "problem", {
  version: 1,
  schema: union([Problem, nul()]),
  empty: null,
});

/** Its ports open to the web (`forwards.ts`). */
export const ForwardsValue = sandboxesPlugin.thingValue(SandboxMachine, "forwards", {
  version: 1,
  schema: arr(Forward),
  empty: [],
});

const authOf = async (ctx: Ctx<PiRoamPrincipal>) => (await ctx.get(Keeper, {})).auth({}, ctx);

/** Serves both kinds and `SandboxFacts` on `host`. */
export function serveKinds(host: FacetHost<PiRoamPrincipal>): void {
  thingServer(host, SandboxMachine, {
    values: [SandboxValue, ProblemValue, ForwardsValue],
    implement: ({ thing, self }) => {
      const sandbox = SandboxValue.at(self, thing);
      const problem = ProblemValue.at(self, thing);
      return {
        status: machineStatus(self, thing),
        sandbox: () => sandbox.value,
        problem: () => problem.value,
        pause: async (_args, ctx) => {
          const { id } = sandbox.value.value;
          // Closed first: a connection a pause catches hangs, and so would the command on it.
          await (await ctx.get(SandboxChannels, {})).close({ machine: thing }, ctx);
          await reconnectMachine(thing as string as MachineId, ctx);
          await pauseSandbox(await authOf(ctx), id).catch((error: unknown) => {
            throw said(error, "refused");
          });
          // One opened just before the pause took hold.
          await (await ctx.get(SandboxChannels, {})).close({ machine: thing }, ctx);
          return null;
        },
      };
    },
    making: async ({ thing, input, by }, ctx) => {
      const { size, image = DEFAULT_IMAGE } = input;
      const auth = await authOf(ctx);
      try {
        const account = await whoAmI(auth);
        // Kept first: were this make cut off, `deleted` still knows whose account to look on.
        await SandboxValue.start(thing, { ...NONE, size, image, account }, ctx);
        const { id, name, expires_at } = await createSandbox(
          auth,
          thing,
          input,
          by.kind === "agent",
        );
        const expires = expires_at === undefined ? null : Date.parse(expires_at);
        await SandboxValue.start(thing, { id, name, size, image, account, expires }, ctx);
      } catch (error) {
        throw said(error, "refused");
      }
    },
    deleted: async (thing, ctx) => {
      await machineGone(thing, ctx);
      await (await ctx.get(SandboxChannels, {})).forget({ machine: thing }, ctx);
      // Signed out, or in to another account, it can't be destroyed: this throws, and Pi tries again until it can.
      const auth = await authOf(ctx);
      const { account, id } = (await ctx.get(SandboxFacts, { machine: thing })).sandbox.value;
      if (account !== "" && account !== (await whoAmI(auth)))
        throw sandboxError(messages.message("otherAccount"), account);
      await destroySandbox(auth, thing, id);
    },
  });

  thingServer(host, SandboxTools, {
    implement: ({ workspace, caller, self }) => {
      const keeper = self.get(Keeper, {});
      const answers = caller.kind === "agent" ? givesTo(self, workspace, caller) : undefined;
      return {
        status: () => keeper.status,
        create: async ({ request, args }, ctx) => {
          const session = sessionOf(ctx);
          const { name = "sandbox", size = DEFAULT_SIZE, image } = args;
          const { thing } = await makeThing(
            await ctx.get(Things, {}),
            SandboxMachine,
            {
              workspace: session,
              name,
              input: { name, size, hours: 24, ...(image === undefined ? {} : { image }) },
              by: { kind: "agent", session },
              key: `${session} ${request}`,
            },
            ctx,
          );
          return listed(thing, "running", ctx);
        },
        list: async (_args, ctx) => {
          sessionOf(ctx);
          const live = await sandboxesOf(await authOf(ctx)).catch((error: unknown) => {
            throw said(error, "refused");
          });
          const held = answers?.value ?? {};
          const mine = Object.keys(held).filter((thing) =>
            works(held, thing, caller),
          ) as SandboxMachineId[];
          return {
            running: live.size,
            max: MAX_SANDBOXES,
            sandboxes: await Promise.all(
              mine.map((machine) => listed(machine, live.get(machine)?.status ?? "gone", ctx)),
            ),
          };
        },
      };
    },
  });

  host.serve(SandboxFacts, ({ machine }, self) => {
    const sandbox = SandboxValue.at(self, machine);
    const problem = ProblemValue.at(self, machine);
    return {
      sandbox: sandbox.value,
      report: async ({ problem: next }, ctx) => {
        // Unchanged problems write nothing: a working connection reports `null` each time.
        if (JSON.stringify(problem.value.value) === JSON.stringify(next)) return null;
        return problem.update(() => next, ctx);
      },
    };
  });
}

/** Machine `machine` as the agents' tools answer it. */
async function listed(machine: SandboxMachineId, status: string, ctx: Ctx<PiRoamPrincipal>) {
  const { name, size, expires } = (await ctx.get(SandboxFacts, { machine })).sandbox.value;
  return {
    machine,
    name,
    status,
    size,
    expires: expires === null ? null : new Date(expires).toISOString(),
  };
}

/** The session whose agent calls. */
function sessionOf(ctx: Ctx<PiRoamPrincipal>) {
  const caller = ctx.principal === undefined ? undefined : callerOfPrincipal(ctx.principal);
  if (caller?.kind !== "agent")
    throw forbidden("createos: agents' tools", { message: messages.message("notAgent") });
  return caller.session;
}
