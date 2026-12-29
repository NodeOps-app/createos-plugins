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
import { type Auth, Keeper, SandboxFacts } from "./own.ts";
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
    const keeper = self.get(Keeper, {});
    const keptOf = async (id: MachineId) =>
      (await live.promise).get(Forwards, { machine: id as string as SandboxMachineId });
    const read = async (id: MachineId) => {
      const kept = await keptOf(id);
      try {
        return kept.all.value;
      } finally {
        kept.release();
      }
    };
    // One change at a time: closing the last forward closes the whole sandbox to the web, one being opened included.
    let tail: Promise<unknown> = Promise.resolve();
    /** Changes the forwards of `id` to what `fn` answers, once it did its part at CreateOS. */
    const change = (
      id: MachineId,
      fn: (now: readonly Forward[], auth: Auth, sandbox: string) => Promise<Forward[]>,
    ): Promise<void> => {
      const run = tail.then(async () => {
        const ctx = await live.promise;
        const facts = await ctx.get(SandboxFacts, { machine: id as string as SandboxMachineId });
        const kept = await keptOf(id);
        try {
          const auth = await keeper.auth({}, ctx);
          const forwards = await fn(kept.all.value.forwards, auth, facts.sandbox.value.id);
          await kept.set({ forwards }, ctx);
        } catch (error) {
          // It may be open to the web with nothing here that says so.
          if (kept.all.value.forwards.length === 0)
            await closeToWeb(await keeper.auth({}, ctx), facts.sandbox.value.id).catch(() => {});
          throw error;
        } finally {
          facts.release();
          kept.release();
        }
      });
      tail = run.catch(() => undefined);
      return run;
    };
    const publicOnly = () =>
      invalid("args", "createos: a sandbox's address is public: open it with public: true", {
        message: messages.message("forwardPublic") as MessageData,
      });
    const carrier: ForwardCarrier = {
      kind: SandboxMachine.name,
      follow: async (machine, observer, context) => {
        const kept = await keptOf(machine);
        const watch = await kept.all.watch(context);
        watch.start(async (call, ctx) => observer.advance(call, ctx));
        return {
          value: watch.value,
          detach: () => {
            void watch.stop();
            kept.release();
          },
        };
      },
      read,
      open: async (machine, { port, name = "", public: open, opened }) => {
        if (open !== true) throw publicOnly();
        let forward!: Forward;
        await change(machine, async (now, auth, sandbox) => {
          const url = await openToWeb(auth, sandbox, port);
          const id = `p${port}` as ForwardId;
          forward = { forward: id, port, name, public: true, opened, url, publicUrl: url };
          return [...now.filter((one) => one.port !== port), forward].sort(
            (a, b) => a.port - b.port,
          );
        });
        return forward;
      },
      setPublic: async (machine, request) => {
        const now = (await read(machine)).forwards.find((one) => one.forward === request.forward);
        if (now === undefined || !request.public) throw publicOnly();
        return now;
      },
      close: (machine, forward) =>
        change(machine, async (now, auth, sandbox) => {
          const rest = now.filter((one) => one.forward !== forward);
          if (rest.length === 0) await closeToWeb(auth, sandbox);
          return rest;
        }),
    };
    self.contribute(ForwardCarriers, [carrier]);
  });
}
