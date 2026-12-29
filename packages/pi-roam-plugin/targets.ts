// `SandboxTargets { workspace, machine }`: a session's worker's way to a sandbox it works on.
// Admitted for the session's agent only, while the machine rule gives it Work there. It answers the relay socket and
// the agent's ticket, never the bearer; the relay checks the same Work again at each channel it opens.

import {
  type Admission,
  type AdmitSelf,
  allow,
  constant,
  deny,
  type FacetHost,
  type PiRoamPrincipal,
  type Watchable,
  type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { callerOfPrincipal, givesTo } from "@earendil-works/pi-roam/v1/server";
import { SandboxChannels } from "./channels.ts";
import type { SandboxMachineId } from "./contract.ts";
import { messages } from "./messages.ts";
import { SandboxTargets } from "./own.ts";
import { works } from "./works.ts";

/** Serves `SandboxTargets` on `host`. */
export function serveTargets(host: FacetHost<PiRoamPrincipal>): void {
  host.serve(
    SandboxTargets,
    ({ workspace, machine }, principal, _admitted, self) => {
      const channels = self.get(SandboxChannels, {});
      // Admitted only for a session's agent (`admitWorking`): the principal is a worker's.
      const session = principal.kind === "worker" ? principal.session : undefined;
      return {
        target: async (ctx) => {
          if (session === undefined) throw new Error("createos: no session's agent");
          return channels.target({ machine, holder: { kind: "agent", workspace, session } }, ctx);
        },
      };
    },
    { admit: admitWorking },
  );
}

/** The denial of a caller that is no agent with Work on the machine there. */
const NOT_WORKING: Admission<never> = deny(
  "createos: not an agent working on this machine here",
  messages.message("notAgent"),
);

/** An admitted agent's admission: one value, so an unchanged one re-admits nobody. */
const WORKING: Admission<Record<string, never>> = allow({});

/** `SandboxTargets`' admission: an agent whose answer on `machine` in `workspace` is a sandbox's with Work, live. */
function admitWorking(
  { workspace, machine }: { readonly workspace: WorkspaceId; readonly machine: SandboxMachineId },
  principal: PiRoamPrincipal,
  self: AdmitSelf,
): Watchable<Admission<Record<string, never>>> {
  const caller = callerOfPrincipal(principal);
  if (caller.kind !== "agent") return constant(NOT_WORKING);
  const answers = givesTo(self, workspace, caller);
  return self.derive([answers], ([answers]) =>
    works(answers, machine, caller) ? WORKING : NOT_WORKING,
  );
}
