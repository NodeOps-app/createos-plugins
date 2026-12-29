// Pi's port forwards for a sandbox (its Settings, the agents' forward tools, their cards): CreateOS's own public address
// of a port. It has no private kind, so a forward that isn't asked for as public is refused. CreateOS opens a sandbox to
// the web as a whole: closing the last forward closes it.

import {
  arr,
  type Ctx,
  contribute,
  type FacetHost,
  invalid,
  type MessageData,
  method,
  nul,
  obj,
  type PiRoamPrincipal,
  untilAborted,
} from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { Forward, type ForwardId, MachineForwards } from "@earendil-works/pi-roam/v1/ports";
import { type ForwardCarrier, ForwardCarriers } from "@earendil-works/pi-roam/v1/server/ports";
import { closeToWeb, openToWeb } from "./api.ts";
import { SandboxMachine, SandboxMachineId } from "./contract.ts";
import { ForwardsValue } from "./machine.ts";
import { messages } from "./messages.ts";
import { Keeper, SandboxFacts } from "./own.ts";
import { sandboxesPlugin } from "./plugin.ts";

/** One machine's forwards, live. */
const Forwards = sandboxesPlugin.local("forwards-of", {
  version: 1,
  params: { machine: SandboxMachineId },
  members: { all: MachineForwards, set: method(obj({ forwards: arr(Forward) }), nul()) },
});

/** Serves the forwards and their carrier on `host`. */
export function serveForwards(host: FacetHost<PiRoamPrincipal>): void {
  host.serve(Forwards, ({ machine }, self) => {
    const kept = ForwardsValue.at(self, machine);
    return {
      all: self.derive([kept.value], ([forwards]) => ({
        status: { kind: "ready" as const },
        forwards: [...forwards],
      })),
      set: ({ forwards }, ctx) => kept.update(() => forwards, ctx),
    };
  });
  contribute(host, sandboxesPlugin.id("forward-carrier"), (self) => {
    const live = Promise.withResolvers<Ctx<PiRoamPrincipal>>();
    self.onLive(async (ctx) => {
      live.resolve(ctx);
      await untilAborted(ctx);
    });
    const of = async (id: MachineId) => {
      const ctx = await live.promise;
      const machine = id as string as SandboxMachineId;
      const auth = await (await ctx.get(Keeper, {})).auth({}, ctx);
      const sandbox = (await ctx.get(SandboxFacts, { machine })).sandbox.value.id;
      return { ctx, auth, sandbox, kept: await ctx.get(Forwards, { machine }) };
    };
    const keptOf = async (id: MachineId) =>
      (await live.promise).get(Forwards, { machine: id as string as SandboxMachineId });
    const publicOnly = () =>
      invalid("args", "createos: a sandbox's address is public: open it with public: true", {
        message: messages.message("forwardPublic") as MessageData,
      });
    const carrier: ForwardCarrier = {
      kind: SandboxMachine.name,
      follow: async (machine, observer, context) => {
        const watch = await (await keptOf(machine)).all.watch(context);
        watch.start(async (call, ctx) => observer.advance(call, ctx));
        return { value: watch.value, detach: () => void watch.stop() };
      },
      read: async (machine) => (await keptOf(machine)).all.value,
      open: async (machine, { port, name = "", public: open, opened }) => {
        if (open !== true) throw publicOnly();
        const { ctx, auth, sandbox, kept } = await of(machine);
        const url = await openToWeb(auth, sandbox, port);
        const forward: Forward = {
          forward: `p${port}` as ForwardId,
          port,
          name,
          public: true,
          opened,
          url,
          publicUrl: url,
        };
        const others = kept.all.value.forwards.filter((one) => one.port !== port);
        await kept.set({ forwards: [...others, forward].sort((a, b) => a.port - b.port) }, ctx);
        return forward;
      },
      setPublic: async (machine, request) => {
        const now = (await keptOf(machine)).all.value.forwards.find(
          (one) => one.forward === request.forward,
        );
        if (now === undefined || !request.public) throw publicOnly();
        return now;
      },
      close: async (machine, forward) => {
        const { ctx, auth, sandbox, kept } = await of(machine);
        const rest = kept.all.value.forwards.filter((one) => one.forward !== forward);
        if (rest.length === 0) await closeToWeb(auth, sandbox);
        await kept.set({ forwards: rest }, ctx);
      },
    };
    self.contribute(ForwardCarriers, [carrier]);
  });
}
