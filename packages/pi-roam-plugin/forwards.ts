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
import { SandboxChannels } from "./channels.ts";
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
    const channels = self.get(SandboxChannels, {});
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
    // One change of a machine at a time: closing its last forward closes the whole sandbox to the web, one being opened
    // included.
    const tails = new Map<MachineId, Promise<unknown>>();
    type Change = {
      now: () => Forward[];
      set: (forwards: Forward[]) => Promise<unknown>;
      auth: Auth;
      sandbox: string;
    };
    const change = <T>(id: MachineId, fn: (change: Change) => Promise<T>): Promise<T> => {
      const run = (tails.get(id) ?? Promise.resolve()).then(async () => {
        const ctx = await live.promise;
        // So that it isn't removed as unused in this moment (`sweep.ts`).
        await channels.use({ machine: id as string as SandboxMachineId }, ctx);
        const facts = await ctx.get(SandboxFacts, { machine: id as string as SandboxMachineId });
        const kept = await keptOf(id);
        try {
          return await fn({
            now: () => [...kept.all.value.forwards],
            set: (forwards) => kept.set({ forwards }, ctx),
            auth: await keeper.auth({}, ctx),
            sandbox: facts.sandbox.value.id,
          });
        } finally {
          facts.release();
          kept.release();
        }
      });
      const tail: Promise<unknown> = run
        .catch(() => undefined)
        .then(() => tails.get(id) === tail && tails.delete(id));
      tails.set(id, tail);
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
        // CreateOS's own: SSH, its helper in the sandbox, raw VNC.
        if (port === 22 || (port >= 1023 && port <= 1029) || (port >= 5900 && port <= 5907))
          throw invalid("args", `createos: port ${port} is never open to the web: use another`);
        return change(machine, async ({ now, set, auth, sandbox }) => {
          const before = now();
          const listed = async (url: string | null): Promise<Forward> => {
            const id = `p${port}` as ForwardId;
            const one = { forward: id, port, name, public: true, opened, url, publicUrl: url };
            const others = before.filter((other) => other.port !== port);
            await set([...others, one].sort((a, b) => a.port - b.port));
            return one;
          };
          // Listed before it is open, and until it is closed: nothing is on the web that Pi doesn't show.
          await listed(null);
          try {
            return await listed(await openToWeb(auth, sandbox, port));
          } catch (error) {
            if (before.length === 0) await closeToWeb(auth, sandbox);
            await set(before);
            throw error;
          }
        });
      },
      setPublic: async (machine, request) => {
        const now = (await read(machine)).forwards.find((one) => one.forward === request.forward);
        if (now === undefined || !request.public) throw publicOnly();
        return now;
      },
      close: (machine, forward) =>
        change(machine, async ({ now, set, auth, sandbox }) => {
          const rest = now().filter((one) => one.forward !== forward);
          if (rest.length === 0) await closeToWeb(auth, sandbox);
          await set(rest);
        }),
    };
    self.contribute(ForwardCarriers, [carrier]);
  });
}
