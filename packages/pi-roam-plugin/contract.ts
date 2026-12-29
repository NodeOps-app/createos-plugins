// The plugin's contract: a CreateOS sandbox as a machine, and the one seeded thing that keeps the Pi's sign-in and
// gives agents their sandbox tools. Data only: every facet imports it.

import {
  admin,
  arr,
  described,
  editor,
  type IdOf,
  int,
  lit,
  method,
  nul,
  num,
  obj,
  oneOf,
  opt,
  Problem,
  type Static,
  str,
  union,
  viewer,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { AgentTools } from "@earendil-works/pi-roam/v1/harness";
import { messages } from "./messages.ts";
import { sandboxesPlugin } from "./plugin.ts";

export { messages } from "./messages.ts";

/** How many sandboxes Pi may have at once on one CreateOS account, whichever Pi made them. */
export const MAX_SANDBOXES = 20;

/** The sizes offered, as vCPU x GB of memory. */
export const Size = oneOf("1x2", "2x4", "4x8", "8x8", "8x16");
export type Size = Static<typeof Size>;
export const DEFAULT_SIZE: Size = "8x8";

/** The image a sandbox starts from when none is named. */
export const DEFAULT_IMAGE = "devbox:1";

/** What a make hands over. `hours`: the sandbox deletes itself after them; left out, it stays until it is removed. */
export const SandboxInput = obj({
  name: str({ min: 1, max: 40 }),
  size: Size,
  image: opt(str({ min: 1, max: 200 })),
  hours: opt(int({ min: 1, max: 24 })),
});
export type SandboxInput = Static<typeof SandboxInput>;

/** A sandbox as Pi made it; `expires` in milliseconds since the epoch, `null`: when it is removed. */
export const Sandbox = obj({
  id: str(),
  name: str(),
  size: str(),
  image: str(),
  /** The CreateOS account it is on: only that one can destroy it. */
  account: str(),
  expires: union([num(), nul()]),
});
export type Sandbox = Static<typeof Sandbox>;

/** A sandbox as a machine. Removing it from Pi destroys the sandbox. */
export const SandboxMachine = sandboxesPlugin.thing("machine", {
  implements: Machine,
  version: 1,
  // An agent's come from the tools' `create`, which this doesn't govern.
  make: { atLeast: editor, for: "people" },
  input: SandboxInput,
  state: { sandbox: Sandbox, problem: union([Problem, nul()]) },
  methods: { pause: method(obj({})) },
  ticks: {
    edit: {
      label: messages.message("tickEdit"),
      for: "people",
      gives: ["sandbox", "problem", "pause"],
      atLeast: editor,
    },
    run: {
      label: messages.message("tickRun"),
      for: "agents",
      gives: ["sandbox", "pause"],
      atLeast: viewer,
    },
  },
});
export type SandboxMachineId = IdOf<typeof SandboxMachine>;
export const SandboxMachineId = str<SandboxMachineId>();

/** How the Pi's sign-in stands; `local`: the server's own (`CREATEOS_API_KEY`, or the CLI's saved key). */
export const AccountStatus = union([
  obj({ kind: lit("signedOut") }),
  obj({
    kind: lit("signedIn"),
    via: oneOf("browser", "token", "local"),
    problem: union([Problem, nul()]),
  }),
]);
export type AccountStatus = Static<typeof AccountStatus>;

/**
 * What `create` takes: a make's input, with a name and with defaults an agent may leave out. No `hours`: agents guess too
 * few, and the sandbox is gone in the middle of the work.
 */
export const CreateArgs = obj({
  name: opt(described(str({ min: 1, max: 40 }), "What it is for, in a word or two.")),
  size: opt(
    described(
      Size,
      `vCPU x GB of memory; ${DEFAULT_SIZE} by default: leave it out unless that runs out of memory.`,
    ),
  ),
  image: opt(
    described(
      str({ min: 1, max: 200 }),
      `${DEFAULT_IMAGE} by default (Ubuntu with git, Node, Bun, Python, Go, Rust, Docker; no systemd: run \`docker info\` before anything but the docker command uses Docker); desktop:1 has a desktop and Chrome; or a template of the account.`,
    ),
  ),
});

/** A sandbox as the agents' `create` and `list` answer it. */
export const Listed = obj({
  machine: SandboxMachineId,
  name: str(),
  status: str(),
  size: str(),
  expires: union([str(), nul()]),
});
export const Listing = obj({ running: int(), max: int(), sandboxes: arr(Listed) });

/**
 * CreateOS in Pi: seeded in Global. It keeps the Pi's sign-in (Manage shows how it stands; only an owner signs in or
 * out) and gives agents the sandbox tools where they hold Use.
 */
export const SandboxTools = sandboxesPlugin.thing("tools", {
  implements: AgentTools,
  version: 1,
  seed: { name: "CreateOS sandboxes", input: {} },
  input: obj({}),
  state: { status: AccountStatus },
  methods: {
    // `request`: the call's id, so a call run again after a restart makes no second sandbox.
    create: method(obj({ request: str(), args: CreateArgs }), Listed),
    list: method(obj({}), Listing),
  },
  ticks: {
    use: {
      label: messages.message("tickUse"),
      for: "agents",
      gives: ["create", "list"],
      atLeast: viewer,
    },
    manage: {
      label: messages.message("tickManage"),
      for: "people",
      gives: ["status"],
      atLeast: admin,
    },
  },
});
