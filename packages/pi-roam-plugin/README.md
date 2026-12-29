# CreateOS sandboxes

Cloud Linux machines from [CreateOS](https://createos.sh) in [Pi Roam](https://pi.dev/roam), for your sessions,
subagents and boards. Agents decide when they need one: they make it, copy the code there, run it, bring the commits back
and remove it. Nothing is pushed to your Git remote.

You need a CreateOS account, and **sandboxes are billed to it by CreateOS's [pricing](https://createos.sh/pricing)**.
Agents make them without asking you first; to be asked, say so in your `AGENTS.md`.

## Install

Needs Pi Roam 1.12 or newer. Run this on the computer Pi's server runs on, not on the machines your sessions work on:

```sh
git clone https://github.com/NodeOps-app/createos-plugins
pi-roam plugin install "$PWD/createos-plugins/packages/pi-roam-plugin"
```

Then sign in once: **Global Settings → Agent tools → CreateOS sandboxes → Sign in with CreateOS**, and approve the code
in any browser. An API key works too. If `CREATEOS_API_KEY` is set for Pi's server, or the `createos` command saved an
API key there, Pi uses that until you sign in.

## Use

Just ask: "run the tests on a cloud machine", "try these three ideas side by side, each on a machine of its own". You
don't call the tools yourself; agents use them from their scripts (Pi Roam's code mode):

| Tool            | What it does                                                                                               |
| --------------- | ---------------------------------------------------------------------------------------------------------- |
| `create`        | Makes a sandbox: 8 vCPU and 8 GB, or 1x2 to 8x16, `devbox:1` or another image, gone after 24 hours at most |
| `send`          | Puts the repository there as it is now, uncommitted changes too; ignored files (`.env`) only when named    |
| `run`           | Runs a command there: exit code and output                                                                 |
| `bring`         | Brings the commits made there back: your branch moves on, or they wait on a `sandbox/…` branch             |
| `pause`, `list` | Pauses one; the ones you have                                                                              |

A sandbox is a Pi Roam machine, so a subagent or a session can also work in it, and its Files and terminals open as on
any machine. You can add one yourself: a place's Settings → **New here → Machines → CreateOS sandbox**.

On a board, cards need nothing special: write in a card, or in the board's instructions, when to use a cloud machine.

Sessions on other machines, over SSH or [Radius](https://radius.earendil.com), can use sandboxes too, with nothing
installed there. Another Pi needs its own install.

## Good to know

- **A sandbox is temporary.** It is destroyed when you remove the machine in Pi, when you delete the session that made it,
  and after 24 hours at most if an agent made it. What wasn't brought back is lost, and `bring` takes commits only.
- **Unused ones are cleaned up.** Pi removes an agent's sandbox when no command ran in it for an hour, it has no public
  address, and its git repositories hold nothing that wasn't brought back. An edited `.env` that was sent counts
  too; other files that git ignores, or outside a repository, don't. One
  you made yourself stays.
- **At most 20 at a time**, over all Pis of one CreateOS account. Your CreateOS plan may allow fewer.
- **Secrets can be sent.** Ignored files such as `.env` go only when the agent names them, which it may do without asking.
  Everything that runs in the sandbox can read them. Tell your agents which files must never go. The CreateOS sign-in
  itself stays on Pi's server: agents don't get it.
- **Tool versions may differ.** `devbox:1` has its own Bun, Node and so on. Agents are told to install the versions a
  repository pins.
- **Your git hooks don't run there.** They run here, on your own commits.
- **Nothing is on the web by default.** Agents are told to open a port only when you want to see the app. It is a
  public forward: anyone with the address gets in, to every port of that sandbox, until its last forward is closed.
- **It doesn't sleep when it is quiet.** Only `pause` pauses it. CreateOS may move one to another host for maintenance: a
  command running then is cut off, the files stay.
- **30 GB of disk, and no swap.** Out of memory, Linux ends the biggest program (exit code 137), not the sandbox.
- **A pause cuts off what runs there.** The next use starts the sandbox again. Its memory and storage are billed
  meanwhile.
- The image needs `bash`; `socat` is installed when it is missing. Git submodules and LFS files are not sent.

## Develop

```sh
npm install
npm run check
npm test                                             # against a stand-in for CreateOS
CREATEOS_LIVE=1 CREATEOS_API_KEY=… npm test          # against CreateOS: makes and destroys sandboxes
```

`transfer.ts` moves code, `api.ts` talks to CreateOS, `tools.ts` is what agents see. The relay, channels, connections and
account files are adapted from Fly.io's Sprites plugin and Pi Roam's Radius plugin (MIT).
