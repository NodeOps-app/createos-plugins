// The plugin's own names, which its facets share: not its public contract.

import {
  bool,
  method,
  nul,
  obj,
  oneOf,
  PersonId,
  Problem,
  Server,
  type Static,
  str,
  union,
  WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { AttemptId, flowOf } from "@earendil-works/pi-roam/v1/auth";
import { AccountStatus, Sandbox, SandboxMachineId, SandboxTools } from "./contract.ts";
import { sandboxesPlugin } from "./plugin.ts";

/** The file namespace of machine `machine`'s environments: the same on the server and workers. */
export function filesOf(machine: SandboxMachineId): string {
  return `createos.sandboxes:${machine}`;
}

/** Where a worker reaches a sandbox: the server's relay socket and the machine's ticket on it. */
export const SandboxTarget = obj({ socket: str(), ticket: str() });
export type SandboxTarget = Static<typeof SandboxTarget>;

/** A session's worker's way to its sandboxes, for its agent with Work on `machine` in `workspace`. */
export const SandboxTargets = sandboxesPlugin.remote("targets", {
  version: 1,
  params: { workspace: WorkspaceId, machine: SandboxMachineId },
  hostAddress: () => Server(),
  admission: obj({}),
  methods: { target: method(undefined, SandboxTarget) },
});

/** A sandbox machine's facts on the server: its sandbox, and recording the last problem reaching it. */
export const SandboxFacts = sandboxesPlugin.local("facts", {
  version: 1,
  params: { machine: SandboxMachineId },
  members: { sandbox: Sandbox, report: method(obj({ problem: union([Problem, nul()]) })) },
});

/** The longest API key a page may paste. */
export const TOKEN_MAX = 4096;

/** The sign-in flow: named as the thing that keeps what it signs in. */
export const SIGN_IN_FLOW = flowOf(SandboxTools);
export const OAUTH = "oauth";

/** A person's page's way to the Pi's sign-in. Only an owner (`owner`) signs in or out. */
export const SignIn = sandboxesPlugin.remote("sign-in", {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({}),
  state: { signedIn: bool(), owner: bool(), status: AccountStatus },
  methods: {
    signIn: method(obj({ attempt: AttemptId })),
    keepToken: method(obj({ token: str({ min: 1, max: TOKEN_MAX }) })),
    signOut: method(obj({})),
  },
});

/** A request's credential: a browser sign-in's token and an API key go in different headers. */
export const Auth = obj({ header: oneOf("X-Api-Key", "X-Access-Token"), token: str() });
export type Auth = Static<typeof Auth>;

/** The Pi's sign-in on the server (`account.ts`). `auth` renews a browser sign-in's token when it is about to run out. */
export const Keeper = sandboxesPlugin.local("keeper", {
  version: 1,
  params: {},
  members: {
    signedIn: bool(),
    status: AccountStatus,
    auth: method(obj({}), Auth),
    signIn: method(obj({ person: PersonId, attempt: AttemptId })),
    keepToken: method(obj({ token: str({ min: 1, max: TOKEN_MAX }) })),
    signOut: method(obj({})),
  },
});
