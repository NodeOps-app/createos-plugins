// A sandbox machine's connector on the server (`MachineHosts`), for a machine's first reach and each drop (adapted from
// Pi Roam's Radius plugin, `connector.ts`, MIT, Earendil Inc.). Its byte stream goes through the server's relay, so every
// channel opens in one place, where its outcome becomes the machine's last problem. The connect waits for the daemon's
// `hello`, so a sandbox that can't be reached now makes the machine unavailable. Its HTTP requests go through
// `pi-env http` on the same connection (`connectionFetch`). The keeper closes what a connect opened.

import {
  BACKGROUND_CONTEXT,
  type Context,
  type FolderPath,
  type Reference,
} from "@earendil-works/pi-roam/v1";
import {
  Connection,
  connectionFetch,
  placedFolder,
  RemoteExecutionEnv,
  remoteUploadsDir,
} from "@earendil-works/pi-roam/v1/server";
import {
  keptTerminals,
  type MachineConnection,
  type MachineConnector,
  type MachineHost,
  type MachinePlatform,
} from "@earendil-works/pi-roam/v1/server/environments";
import type { SandboxChannels } from "./channels.ts";
import { SandboxMachine, type SandboxMachineId } from "./contract.ts";
import { filesOf } from "./own.ts";
import { relayed } from "./relayed.ts";

/** The sandbox kind's connector, its channels opened through `channels`. */
export function sandboxConnector(channels: Reference<typeof SandboxChannels>): MachineConnector {
  return {
    kind: SandboxMachine.name,
    // The keeper calls a kind's connector only for things of its kind.
    connect: (machine, context) => connectMachine(channels, machine as SandboxMachineId, context),
  };
}

/** Where a sandbox's host starts: the whole machine (Files places every path itself). */
const ROOT = "/";

/** Machine `machine`'s connection: its host, ready to use, and its end. */
async function connectMachine(
  channels: Reference<typeof SandboxChannels>,
  machine: SandboxMachineId,
  context: Context,
): Promise<MachineConnection> {
  const holder = { kind: "server" } as const;
  const connection = new Connection({
    // A later start (after a drop) opens its channel long after this call: under no caller's context.
    transport: async (token, events, signal) =>
      relayed(
        await channels.target({ machine, holder }, BACKGROUND_CONTEXT),
        token,
        events,
        signal,
      ),
  });
  const env = new RemoteExecutionEnv({ connection, id: filesOf(machine), cwd: ROOT });
  let platform: MachinePlatform;
  let home: FolderPath;
  let uploads: string;
  try {
    const info = await connection.info(context.abortSignal);
    platform = info.os === "windows" ? "windows" : "posix";
    uploads = remoteUploadsDir(info);
    // The account's home as the machine spells it (`$HOME` can name it through a link), once per connect.
    const placed = await placedFolder(env, info.home, context);
    if (!placed.ok) throw placed.error;
    home = placed.value;
  } catch (error) {
    connection.close();
    throw error;
  }
  const http = connectionFetch(connection);
  const host: MachineHost = {
    env,
    hidden: [],
    platform,
    home,
    uploads,
    terminals: keptTerminals(connection),
    fetch: http.fetch,
  };
  return {
    host,
    close: () => {
      http.close();
      connection.close();
    },
  };
}
