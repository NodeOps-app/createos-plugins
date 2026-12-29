// The plugin on the server: the two kinds, the sign-in, the channels and their relay (the only place the credential is
// used), the machines' connector, the workers' targets and the port forwards.

import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { CredentialFlows } from "@earendil-works/pi-roam/v1/server/auth";
import { MachineHosts } from "@earendil-works/pi-roam/v1/server/environments";
import { serveAccount } from "./account.ts";
import { SandboxChannels, serveChannels } from "./channels.ts";
import { sandboxConnector } from "./connector.ts";
import { signInFlow } from "./flow.ts";
import { serveForwards } from "./forwards.ts";
import { serveKinds } from "./machine.ts";
import { sandboxesPlugin } from "./plugin.ts";
import { serveSweep } from "./sweep.ts";
import { serveTargets } from "./targets.ts";

export default defineFacet((host) => {
  serveKinds(host);
  serveAccount(host);
  serveChannels(host);
  serveTargets(host);
  serveForwards(host);
  serveSweep(host);
  contribute(host, sandboxesPlugin.id("sign-in-flow"), (self) =>
    self.contribute(CredentialFlows, [signInFlow]),
  );
  contribute(host, sandboxesPlugin.id("connector"), (self) =>
    self.contribute(MachineHosts, sandboxConnector(self.get(SandboxChannels, {}))),
  );
});
