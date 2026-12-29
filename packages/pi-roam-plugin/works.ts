// The machine rule for a sandbox machine's agents: whether a caller's answers in a workspace give them Work on a sandbox
// machine. What `SandboxTargets` admits by, and what the server's channels follow for each agent's ticket.

import type { Caller } from "@earendil-works/pi-roam/v1";
import type { givesTo } from "@earendil-works/pi-roam/v1/server";
import { machineAvailable } from "@earendil-works/pi-roam/v1/server/environments";
import { SandboxMachine } from "./contract.ts";

/** Whether `answers` (a caller's, by thing) make `machine` a sandbox machine `caller` may work on. */
export function works(
  answers: ReturnType<typeof givesTo>["value"],
  machine: string,
  caller: Caller,
): boolean {
  // `machine` may be a caller's text: an inherited property of the answers object is no answer.
  const answer = Object.hasOwn(answers, machine) ? answers[machine] : undefined;
  return answer?.kind === SandboxMachine.name && machineAvailable(caller, answer);
}
