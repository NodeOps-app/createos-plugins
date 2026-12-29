// The plugin on a session's worker: the machine kind with its `MachineEnvs` entry, and the agents' tools. The worker
// never holds the credential: each environment, program and request asks the server for the machine's target
// (`SandboxTargets`) and runs through the server's relay.

import {
  type Ctx,
  contribute,
  defineFacet,
  type PiRoamPrincipal,
  untilAborted,
} from "@earendil-works/pi-roam/v1";
import {
  Connection,
  connectionFetch,
  openProcess,
  RemoteExecutionEnv,
  remoteUploadsDir,
} from "@earendil-works/pi-roam/v1/worker";
import { MachineEnvs } from "@earendil-works/pi-roam/v1/worker/environments";
import { type HeldThing, thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { MachineConnections } from "./connections.ts";
import { SandboxMachine, type SandboxMachineId, SandboxTools } from "./contract.ts";
import { SandboxTargets } from "./own.ts";
import { sandboxesPlugin } from "./plugin.ts";
import { DESCRIPTION, SECTION, sandboxTools } from "./tools.ts";

export default defineFacet((host) => {
  contribute(host, sandboxesPlugin.id("agent"), (part) => {
    const live = Promise.withResolvers<Ctx<PiRoamPrincipal>>();
    part.onLive(async (ctx) => {
      live.resolve(ctx);
      await untilAborted(ctx);
    });
    const connections = part.open(
      async () =>
        new MachineConnections({
          // Under the part's own context: Pi's prompt files ask for an environment outside a harness call.
          lookup: async (machine, workspace) => {
            const ctx = await live.promise;
            const targets = await ctx.get(SandboxTargets, { workspace, machine });
            try {
              return await targets.target(ctx);
            } finally {
              targets.release();
            }
          },
          Connection,
          RemoteExecutionEnv,
          openProcess,
          connectionFetch,
        }),
      (opened) => opened.close(),
    );
    part.contribute(MachineEnvs, [
      {
        kind: SandboxMachine.name,
        // The machine part asks a kind's entry only for machines of its kind.
        env: (machine, workspace, location, context) =>
          connections.value.env(machine as SandboxMachineId, workspace, location, context),
        process: (machine, workspace, location, options, context) =>
          connections.value.process(
            machine as SandboxMachineId,
            workspace,
            location,
            options,
            context,
          ),
        fetch: (machine, workspace, input, init, context) =>
          connections.value.fetch(machine as SandboxMachineId, workspace, input, init, context),
        uploads: async (machine, workspace, context) =>
          remoteUploadsDir(
            await connections.value.info(machine as SandboxMachineId, workspace, context),
          ),
      },
    ]);
    let machines: readonly HeldThing<typeof SandboxMachine>[] = [];
    thingHarness(part, SandboxMachine, (held) => {
      machines = held;
      return {};
    });
    thingHarness(part, SandboxTools, (held) => {
      const tools = held.at(-1);
      if (tools === undefined || !tools.granted.has("use")) return {};
      return {
        description: DESCRIPTION,
        prompt: [SECTION],
        tools: sandboxTools({
          tools,
          machines: () => machines,
          env: (machine, folder, context) =>
            connections.value.env(machine, tools.workspace, { machine, folder }, context),
        }),
      };
    });
  });
});
