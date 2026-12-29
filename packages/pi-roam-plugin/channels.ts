// The server's channels to CreateOS (`SandboxChannels`): the one place every channel opens, the server's own and each
// worker's, all through the relay (adapted from Pi Roam's Radius plugin, `machine-channels.ts`, MIT, Earendil Inc.).
// Each opens with the server's CreateOS token, only while its holder may still use the machine: an agent's Work is
// followed live, and the moment it goes its channels close, those still opening included, and its next ones are
// refused.

import {
  bool,
  type Context,
  type Ctx,
  type FacetHost,
  lit,
  method,
  num,
  obj,
  type PiRoamPrincipal,
  type Reference,
  SessionId,
  union,
  until,
  untilAborted,
  WorkspaceId,
  withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { givesTo, ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { openSandboxChannel } from "./api.ts";
import { SandboxMachineId } from "./contract.ts";
import { messages } from "./messages.ts";
import { type Auth, SandboxFacts, Keeper, SandboxTarget } from "./own.ts";
import { sandboxesPlugin } from "./plugin.ts";
import { problemOf, sandboxError } from "./problems.ts";
import { type OpenChannel, Relay, type Ticketed } from "./relay.ts";
import { works } from "./works.ts";

/** Who holds a machine's target: the server itself (its connector), or a session's agent working in a workspace. */
const Holder = union([
  obj({ kind: lit("server") }),
  obj({ kind: lit("agent"), workspace: WorkspaceId, session: SessionId }),
]);

/** The server's channels: a holder's target, and forgetting a machine. */
export const SandboxChannels = sandboxesPlugin.local("channels", {
  version: 1,
  params: {},
  members: {
    /** Machine `machine`'s target for `holder`. */
    target: method(obj({ machine: SandboxMachineId, holder: Holder }), SandboxTarget),
    /** Forgets machine `machine` (it is gone): its tickets revoked, its channels closed. */
    forget: method(obj({ machine: SandboxMachineId })),
    /** When an agent last asked for machine `machine` (0: not in this server's life): each command and file does. */
    asked: method(obj({ machine: SandboxMachineId }), num()),
    /** Notes that machine `machine` is used, otherwise than by asking for it. */
    use: method(obj({ machine: SandboxMachineId })),
    /** Closes machine `machine`'s channels; its tickets stay. */
    close: method(obj({ machine: SandboxMachineId })),
  },
});

/** Whether session `session`'s agents may work on `machine` in `workspace` now, live. */
const SandboxHolder = sandboxesPlugin.local("holder", {
  version: 1,
  params: { workspace: WorkspaceId, machine: SandboxMachineId, session: SessionId },
  members: { works: bool() },
});

/** A ticket's holder: what the relay keeps for it, and an agent's live Work. */
type Ticket = Ticketed & { readonly work: Reference<typeof SandboxHolder> | undefined };

/** What a failure to open a channel that is no problem of the plugin's says. */
const CONNECT_FAILED = messages.message("connectFailed");

/** Serves `SandboxChannels` and `SandboxHolder` on `host`. */
export function serveChannels(host: FacetHost<PiRoamPrincipal>): void {
  host.serve(SandboxHolder, ({ workspace, machine, session }, self) => {
    const caller = { kind: "agent", session } as const;
    const answers = givesTo(self, workspace, caller);
    return { works: self.derive([answers], ([now]) => works(now, machine, caller)) };
  });
  host.serve(SandboxChannels, (_params, self) => {
    const runtime = self.registry(ServerRuntime);
    // The object's own context while it is live: what channels open and agents' Work is followed under.
    const live = Promise.withResolvers<Ctx<PiRoamPrincipal>>();
    const tickets = new Map<string, Ticket>();
    const asked = new Map<SandboxMachineId, number>();
    // Each agent ticket's follow of its Work, ended when the ticket goes.
    const stops = new Map<string, AbortController>();
    const open: OpenChannel<Ticket> = async (ticket, token, events, signal) => {
      if (ticket.work !== undefined && !ticket.work.works.value)
        throw sandboxError(messages.message("notAgent"), "");
      const ctx = await live.promise;
      const facts = await ctx.get(SandboxFacts, { machine: ticket.machine });
      try {
        const keeper = await ctx.get(Keeper, {});
        let auth: Auth;
        try {
          auth = await keeper.auth({}, ctx);
        } finally {
          keeper.release();
        }
        const transport = await openSandboxChannel(
          auth,
          facts.sandbox.value.id,
          token,
          events,
          signal,
        );
        await facts.report({ problem: null }, ctx);
        return transport;
      } catch (error) {
        // An opening its holder left says nothing about the machine.
        if (!signal.aborted) await facts.report({ problem: problemOf(error, CONNECT_FAILED) }, ctx);
        throw error;
      } finally {
        facts.release();
      }
    };
    const relay = self.open(
      () => Relay.start(runtime.value.dataDir, open),
      (opened) => opened.end(),
    );
    /** Follows agent ticket `ticket`'s Work: its channels close each time it goes. */
    const follow = async (
      ticket: Ticket,
      work: Reference<typeof SandboxHolder>,
      context: Context,
    ) => {
      try {
        for (;;) {
          await until(work.works, (now) => !now, context);
          relay.value.close(ticket.key);
          await until(work.works, (now) => now, context);
        }
      } catch {
        // The ticket was revoked, or the object ended.
      }
    };
    self.onLive(async (ctx) => {
      live.resolve(ctx);
      await untilAborted(ctx);
    });
    return {
      target: async ({ machine, holder }) => {
        if (holder.kind === "agent") asked.set(machine, Date.now());
        const key =
          holder.kind === "server"
            ? `${machine} server`
            : `${machine} ${holder.workspace} ${holder.session}`;
        let ticket = tickets.get(key);
        if (ticket === undefined) {
          const own = await live.promise;
          // Held for the ticket's life, under the object's own context (released when it is revoked).
          const work =
            holder.kind === "server"
              ? undefined
              : await own.get(SandboxHolder, {
                  workspace: holder.workspace,
                  machine,
                  session: holder.session,
                });
          ticket = { key, machine, work };
          tickets.set(key, ticket);
          if (work !== undefined) {
            const stop = new AbortController();
            stops.set(key, stop);
            void follow(ticket, work, withAbortSignal(stop.signal, own));
          }
        }
        return relay.value.issue(ticket);
      },
      asked: async ({ machine }) => asked.get(machine) ?? 0,
      use: async ({ machine }) => {
        asked.set(machine, Date.now());
        return null;
      },
      close: async ({ machine }) => {
        for (const [key, ticket] of tickets) if (ticket.machine === machine) relay.value.close(key);
        return null;
      },
      forget: async ({ machine }) => {
        relay.value.revokeMachine(machine);
        asked.delete(machine);
        for (const [key, ticket] of tickets) {
          if (ticket.machine !== machine) continue;
          tickets.delete(key);
          stops.get(key)?.abort();
          stops.delete(key);
          ticket.work?.release();
        }
        return null;
      },
    };
  });
}
