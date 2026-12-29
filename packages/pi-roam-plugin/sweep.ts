// Removes the sandboxes agents left behind, so they don't use up the account's limit until their 24 hours are over. One
// goes when no command ran in it for an hour, it has no public address, and every git repository in it is saved: all of
// it committed and brought back, or as it was sent. Anything else stays. Nothing is kept here: the sandbox itself notes
// when it was last used, so a restart of Pi changes nothing.

import {
  BACKGROUND_CONTEXT,
  contribute,
  type Ctx,
  type FacetHost,
  type PiRoamPrincipal,
  type ThingId,
  withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { ServerRuntime, Things } from "@earendil-works/pi-roam/v1/server";
import { agentsRunning, bash } from "./api.ts";
import { SandboxMachine } from "./contract.ts";
import { type Auth, Keeper } from "./own.ts";
import { sandboxesPlugin } from "./plugin.ts";
import { UNSAVED } from "./transfer.ts";

const LOOK_MS = 5 * 60_000;
const IDLE_SECONDS = 60 * 60;

/**
 * bash: `unused` when it is, else why not. The kernel counts every process ever started: a sandbox where the number stands
 * still, but for this look, isn't used. A long quiet command is a child of its pi-env.
 */
const LOOK = (idle: number) => `${UNSAVED}
at=/opt/pi-roam/used; last=0; n=0
count() { local key value; while read -r key value; do if [ "$key" = processes ]; then n=$value; fi; done </proc/stat; }
count; trap 'count; echo "$n" >$at.count' EXIT; [ ! -r $at.count ] || read -r last <$at.count
if [ "$n" -gt $((last + 1)) ]; then echo >$at; fi
for one in $(pgrep -f 'pi-env-[0-9a-f]+ serve'); do if pgrep -P "$one" >/dev/null; then echo >$at; fi; done
[ $(($(date +%s) - $(stat -c %Y $at))) -ge ${idle} ] || { echo "in use"; exit; }
# Not in the hidden folders of the home: tools keep repositories of their own there.
while IFS= read -r -d '' one; do
  cd "$(dirname "$one")"
  if unsaved || [ -n "$(git rev-list -n 1 HEAD --branches --not --remotes --tags --glob='refs/pi/have/*')" ] || [ -n "$(git stash list)" ]; then
    echo "unsaved work in $PWD"; exit; fi
done < <(find / -xdev \\( -name node_modules -o -path /proc -o -path /sys -o -path /usr -o -path /var -o -path '/root/.*' \\) -prune -o -name .git -print0)
echo unused`;

/** Whether sandbox `id` may go; anything unclear keeps it. */
export async function look(auth: Auth, id: string, idle = IDLE_SECONDS): Promise<string> {
  const script = `set -uo pipefail\n${LOOK(idle)}`;
  const { code, text } = await bash(auth, id, script, AbortSignal.timeout(120_000));
  return code === 0 ? text : `unclear: ${text}`;
}

/** One round: removes this Pi's machines whose sandbox isn't used, as a person would. Which went. */
export async function sweep(ctx: Ctx<PiRoamPrincipal>): Promise<readonly string[]> {
  const keeper = await ctx.get(Keeper, {});
  if (!keeper.signedIn.value) return [];
  const auth = await keeper.auth({}, ctx);
  const things = await ctx.get(Things, {});
  const gone = await Promise.all(
    [...(await agentsRunning(auth))].map(async ([thing, { id }]) => {
      // Another Pi of the account looks after its own.
      if ((await things.kindOf({ thing: thing as ThingId }, ctx)) !== SandboxMachine.name) return;
      if ((await look(auth, id).catch(() => "unclear")) !== "unused") return;
      await things.remove({ thing: thing as ThingId }, ctx);
      return thing;
    }),
  );
  return gone.filter((one) => one !== undefined);
}

/** Sweeps every few minutes while Pi runs. */
export function serveSweep(host: FacetHost<PiRoamPrincipal>): void {
  contribute(host, sandboxesPlugin.id("sweep"), (self) => {
    const runtime = self.registry(ServerRuntime);
    self.open(
      async () => {
        const stop = new AbortController();
        const context = withAbortSignal(stop.signal, BACKGROUND_CONTEXT);
        let under = false;
        const timer = setInterval(() => {
          if (under) return;
          under = true;
          void runtime.value.host
            .root(sweep, context)
            .then((gone) => gone.length > 0 && console.log(`createos: removed unused ${gone}`))
            .catch((error) => stop.signal.aborted || console.error("createos: sweep:", error))
            .finally(() => (under = false));
        }, LOOK_MS);
        return () => {
          clearInterval(timer);
          stop.abort();
        };
      },
      (end) => end(),
    );
  });
}
