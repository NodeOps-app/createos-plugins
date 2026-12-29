// CreateOS on the server only (the credential never leaves it): its REST API, and a byte stream to `pi-env serve` in a
// sandbox through the API's TCP tunnel. In the sandbox, socat listens on 127.0.0.1 and starts one pi-env per connection;
// the first line of a connection is its token.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Socket } from "node:net";
import {
  piEnvDaemons,
  type Transport,
  type TransportEvents,
} from "@earendil-works/pi-roam/v1/server";
import { DEFAULT_IMAGE, MAX_SANDBOXES, type SandboxInput } from "./contract.ts";
import { messages } from "./messages.ts";
import type { Auth } from "./own.ts";
import { isSandboxError, sandboxError } from "./problems.ts";

const baseURL = () =>
  (process.env.CREATEOS_SANDBOX_URL ?? "https://api.sb.createos.sh").replace(/\/+$/, "");

/** The port socat listens on in a sandbox, on its loopback. */
const PORT = 7707;

/** Every sandbox a Pi made, on any Pi of the account, and which thing it is for. */
const PI_LABEL = "pi-roam";
const THING_LABEL = "pi-roam-thing";
/** On an agent's, which may be removed when nobody uses it (`sweep.ts`); a person's stays. */
const AGENT_LABEL = "pi-roam-agent";

/** A failed request: its HTTP status and CreateOS's words. */
export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

/** The API key this machine already has: `CREATEOS_API_KEY`, else the createos command's saved key. */
export function localKey(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CREATEOS_API_KEY?.trim()) return env.CREATEOS_API_KEY.trim();
  try {
    return readFileSync(join(homedir(), ".createos", ".token"), "utf8").trim();
  } catch {
    return "";
  }
}

async function call<T>(
  auth: Auth,
  method: string,
  path: string,
  body?: object | Uint8Array,
  signal: AbortSignal = AbortSignal.timeout(60_000),
): Promise<T> {
  const raw = body instanceof Uint8Array;
  for (let tries = 1; ; tries++) {
    const response = await fetch(`${baseURL()}/v1${path}`, {
      method,
      headers: {
        [auth.header]: auth.token,
        ...(body === undefined
          ? {}
          : { "Content-Type": raw ? "application/octet-stream" : "application/json" }),
      },
      ...(body === undefined ? {} : { body: raw ? new Uint8Array(body) : JSON.stringify(body) }),
      signal,
      redirect: "error", // it would take the credential along
    });
    const text = await response.text();
    const answer = parsed(text);
    if (response.ok) return answer?.data as T;
    // Too many at this moment, not a used-up quota.
    if (response.status === 429 && tries < 4 && /rate limit|busy/.test(text)) {
      await sleep(tries * 2000);
      continue;
    }
    const said = answer?.data ?? answer?.message ?? text;
    throw new ApiError(
      response.status,
      `${response.status} ${typeof said === "string" ? said : JSON.stringify(said)}`.slice(0, 500),
    );
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function parsed(text: string): { data?: unknown; message?: unknown } | undefined {
  try {
    return JSON.parse(text) as { data?: unknown; message?: unknown };
  } catch {
    return undefined;
  }
}

/** A failure as people read it. */
export function said(error: unknown, otherwise: "refused" | "connectFailed"): Error {
  if (isSandboxError(error)) return error;
  const text = error instanceof Error ? error.message : String(error);
  const status = error instanceof ApiError ? error.status : 0;
  return sandboxError(
    messages.message(status === 401 ? "unauthorized" : status === 404 ? "gone" : otherwise),
    text,
  );
}

/** The account a credential is of; refused when CreateOS doesn't take it. */
export async function whoAmI(auth: Auth): Promise<string> {
  return (await call<{ user_id?: string }>(auth, "GET", "/whoami")).user_id ?? "";
}

/** A sandbox as the API has it. */
export type Remote = {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly expires_at?: string;
  readonly ingress_url_template?: string;
};

const OVER: ReadonlySet<string> = new Set(["destroyed", "destroying", "failed"]);

const LIVE = ["creating", "running", "pausing", "paused", "resuming", "forking", "error"];

/** The account's sandboxes made by a Pi that still exist, by the thing each is for. */
export async function sandboxesOf(auth: Auth): Promise<ReadonlyMap<string, Remote>> {
  return new Map((await madeByPi(auth)).map((one) => [thingOf(one), one]));
}

const thingOf = (one: Remote) => one.labels?.[THING_LABEL] ?? one.id;

/** The running ones agents made, by thing, but for those open to the web: a page may be all that is used of one. */
export async function agentsRunning(auth: Auth): Promise<ReadonlyMap<string, Remote>> {
  const all = await page(auth, { [AGENT_LABEL]: "1" }, "&status=running");
  return new Map(all.filter((one) => !one.ingress_url_template).map((one) => [thingOf(one), one]));
}

/** Asked for by status: the list keeps every sandbox there ever was. */
async function madeByPi(auth: Auth): Promise<readonly Remote[]> {
  const pages = await Promise.all(
    LIVE.map((status) => page(auth, { [PI_LABEL]: "1" }, `&status=${status}`)),
  );
  // One that changed meanwhile can be in two.
  return [...new Map(pages.flat().map((one) => [one.id, one])).values()];
}

/** The sandboxes made for `thing` that still exist. */
const madeFor = async (auth: Auth, thing: string) =>
  (await page(auth, { [THING_LABEL]: thing })).filter((one) => !OVER.has(one.status));

async function page(auth: Auth, labels: Record<string, string>, more = "") {
  const query = `limit=200&labels=${encodeURIComponent(JSON.stringify(labels))}${more}`;
  return (await call<{ data: Remote[] | null }>(auth, "GET", `/sandboxes?${query}`)).data ?? [];
}

// The things whose create is under way and which the API may not list yet, and the last check of the count: one at a
// time, so makes at the same moment can't pass the limit together.
// shortcut: two Pis of one account making their last one in the same second may pass it by one; CreateOS's own limit for
// the account still holds. Ask for one there per label once that matters.
const starting = new Set<string>();
/** The sandboxes being started again, which can be missing in every status asked for. */
const waking = new Set<string>();
let counting: Promise<unknown> = Promise.resolve();

/** 30 GB: what CreateOS gives by itself (10) fills with a few Docker images; it takes steps of 10, up to 60. */
const DISK_MIB = 30 * 1024;

/** Makes `thing`'s sandbox, or answers the one an earlier try made. */
export async function createSandbox(
  auth: Auth,
  thing: string,
  input: SandboxInput,
  byAgent = false,
): Promise<Remote> {
  const check = counting.then(async () => {
    // Those starting before the list was asked for count too: one may be done, and missing in it, by the time it comes.
    const before = [...starting];
    const awaking = new Set(waking);
    const live = await madeByPi(auth);
    const things = new Set(live.map(thingOf));
    if (things.has(thing)) return live.find((one) => thingOf(one) === thing);
    for (const one of live) awaking.delete(one.id);
    const missing = before.filter((one) => !things.has(one)).length + awaking.size;
    if (live.length + missing >= MAX_SANDBOXES)
      throw sandboxError(messages.message("full", String(MAX_SANDBOXES)), "");
    starting.add(thing);
    return undefined;
  });
  counting = check.catch(() => undefined);
  const found = await check;
  if (found !== undefined) return found;
  const [vcpu, memory] = input.size.split("x");
  const wanted = {
    name: hostName(input.name, thing),
    shape: `s-${vcpu}vcpu-${memory}gb`,
    rootfs: input.image ?? DEFAULT_IMAGE,
    disk_mib: DISK_MIB,
    labels: { [PI_LABEL]: "1", [THING_LABEL]: thing, ...(byAgent ? { [AGENT_LABEL]: "1" } : {}) },
    // Never pauses by itself: CreateOS does that only when asked to (`auto_pause_after_seconds`).
    ...(input.hours === undefined ? {} : { timeout_minutes: input.hours * 60 }),
  };
  // An image a host doesn't have yet is fetched first.
  const signal = AbortSignal.timeout(240_000);
  try {
    for (let tries = 1; ; tries++) {
      try {
        const made = await call<Remote>(auth, "POST", "/sandboxes", wanted, signal);
        return made.status === "running" ? made : await awake(auth, made.id, signal);
      } catch (error) {
        if (error instanceof ApiError && error.status < 500) throw error;
        // No host has room now, or the answer was lost: then the sandbox is this thing's all the same.
        await sleep(tries * 2000);
        const [made] = await madeFor(auth, thing);
        // With time of its own: the create may have used up all of its.
        if (made?.status === "running") return made;
        if (made !== undefined) return await awake(auth, made.id, AbortSignal.timeout(240_000));
        if (tries === 3 || signal.aborted) throw error;
      }
    }
  } finally {
    starting.delete(thing);
  }
}

/** A name as CreateOS takes it (at most 22 of a-z, 0-9 and -, one per account): `name` with a piece of the thing's id. */
export function hostName(name: string, thing: string): string {
  const plain = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 13)
    .replace(/-+$/, "");
  return `${plain || "pi"}-${createHash("sha256").update(thing).digest("hex").slice(0, 8)}`;
}

/** Destroys sandbox `known` (`""`: its make was cut off) and every other made for `thing`; one already gone is fine. */
export async function destroySandbox(auth: Auth, thing: string, known: string): Promise<void> {
  const found = await madeFor(auth, thing);
  for (const id of new Set([...(known === "" ? [] : [known]), ...found.map((one) => one.id)]))
    await call(auth, "DELETE", `/sandboxes/${id}`).catch((error: unknown) => {
      if (!(error instanceof ApiError && error.status === 404)) throw error;
    });
}

/** Pauses sandbox `id`: its memory and disk stay, its programs stand still. */
export async function pauseSandbox(auth: Auth, id: string): Promise<void> {
  const paused = call(auth, "POST", `/sandboxes/${id}/pause`, {});
  // A connection asked for meanwhile waits for it, then starts the sandbox again.
  const settled = paused.then(
    () => {},
    () => {},
  );
  pausing.set(id, settled);
  ready.delete(id);
  try {
    await paused;
  } finally {
    if (pausing.get(id) === settled) pausing.delete(id);
  }
}

/** The public address of `port` on sandbox `id`; opens the sandbox to the web. */
export async function openToWeb(auth: Auth, id: string, port: number): Promise<string> {
  const now = await call<Remote>(auth, "PATCH", `/sandboxes/${id}`, { ingress_enabled: true });
  if (!now.ingress_url_template) throw new ApiError(502, "no public address for this sandbox");
  return now.ingress_url_template.replace("<port>", String(port));
}

/** Closes sandbox `id` to the web, every port at once. */
export async function closeToWeb(auth: Auth, id: string): Promise<void> {
  await call(auth, "PATCH", `/sandboxes/${id}`, { ingress_enabled: false });
}

/** Sandbox `id` once it runs: resumed when paused, waited for while it changes (a host's maintenance moves it too). */
async function awake(auth: Auth, id: string, signal: AbortSignal): Promise<Remote> {
  waking.add(id);
  try {
    return await woken(auth, id, signal);
  } finally {
    waking.delete(id);
  }
}

async function woken(auth: Auth, id: string, signal: AbortSignal): Promise<Remote> {
  let why = "";
  let failed = 0;
  const start = Date.now();
  for (;;) {
    const now = await call<Remote>(auth, "GET", `/sandboxes/${id}`, undefined, signal);
    if (now.status === "running") return now;
    if (OVER.has(now.status)) throw new ApiError(404, `the sandbox is ${now.status}`);
    // One that failed to start may be tried again, on another host.
    if (now.status === "error" && ++failed > 3)
      throw new ApiError(502, `the sandbox doesn't start again ${why}`);
    // Another caller may have resumed it meanwhile: the next look decides.
    if (now.status === "paused" || now.status === "error")
      await call(auth, "POST", `/sandboxes/${id}/resume`, {}, signal).catch((error: unknown) => {
        // No credit, or a used-up quota: waiting doesn't help.
        if (error instanceof ApiError && [402, 429].includes(error.status)) throw error;
        why = String(error);
      });
    if (Date.now() - start > 200_000)
      throw new ApiError(504, `the sandbox is still ${now.status} ${why}`);
    await sleep(Date.now() - start < 5000 ? 300 : 2000);
  }
}

/** The daemon for sandboxes (CreateOS runs x86-64 only), read once. */
let daemon: Promise<{ bytes: Uint8Array; path: string; version: string }> | undefined;
function daemonFile() {
  daemon ??= (async () => {
    const file = piEnvDaemons().for({ platform: "linux", arch: "x64" });
    if (file === undefined) throw new Error("this Pi Roam has no pi-env for linux-x64");
    const bytes = new Uint8Array(await readFile(file));
    // A build of somebody's own is on no registry.
    const own =
      process.env.PI_ROAM_PI_ENV_DAEMONS === undefined
        ? await readFile(join(file, "../../../package.json"), "utf8").catch(() => "{}")
        : "{}";
    return {
      bytes,
      version: String((JSON.parse(own) as { version?: string }).version ?? ""),
      path: `/opt/pi-roam/pi-env-${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}`,
    };
  })();
  daemon.catch(() => (daemon = undefined));
  return daemon;
}

/** `script` run by bash in sandbox `id`: its exit code and output. */
export async function bash(auth: Auth, id: string, script: string, signal: AbortSignal) {
  const { result } = await call<{
    result: { stdout?: string; stderr?: string; exit_code: number };
  }>(auth, "POST", `/sandboxes/${id}/exec`, { cmd: "bash", args: ["-c", script] }, signal);
  return { code: result.exit_code, text: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim() };
}

/** Puts pi-env in sandbox `id` when it is missing, and starts it when nothing listens. */
async function deploy(auth: Auth, id: string, signal: AbortSignal): Promise<void> {
  const { bytes, path, version } = await daemonFile();
  const up = `(: </dev/tcp/127.0.0.1/${PORT}) 2>/dev/null`;
  // Run twice at once (two sessions), the second socat finds the port taken and ends: no harm.
  const start = `${up} && exit 0
[ -x ${path} ] || exit 3
command -v socat >/dev/null || { apt-get install -y -qq -o DPkg::Lock::Timeout=60 socat || { apt-get update -qq && apt-get install -y -qq -o DPkg::Lock::Timeout=60 socat; }; } >/dev/null 2>&1
command -v socat >/dev/null || { echo "socat is missing"; exit 1; }
export HOME="\${HOME:-/root}"; cd "$HOME"
# A sandbox starts with 1024 open files, 256 MB of shared memory and few file watches: test suites, Chrome and dev
# servers need more. Where an image doesn't allow it, it stays as it is.
{ ulimit -n 1048576 || ulimit -n "$(ulimit -Hn)"; mount -o remount,size=50% /dev/shm; sysctl -qw fs.inotify.max_user_watches=1048576 fs.inotify.max_user_instances=8192; } >/dev/null 2>&1 || true
printf '#!/bin/sh\\nread -r t; exec ${path} serve --token "$t"\\n' >/opt/pi-roam/serve && chmod 755 /opt/pi-roam/serve
setsid nohup socat TCP-LISTEN:${PORT},bind=127.0.0.1,fork EXEC:/opt/pi-roam/serve </dev/null >/dev/null 2>&1 &
for i in $(seq 50); do ${up} && exit 0; sleep 0.1; done; echo "pi-env does not listen"; exit 1`;
  let ran = await bash(auth, id, start, signal);
  if (ran.code === 3) {
    const part = `${path}.${Math.random().toString(36).slice(2)}`;
    // From npm, where the sandbox is quicker than this server's line may be; else from here.
    const fetched = await bash(
      auth,
      id,
      `mkdir -p /opt/pi-roam; [ -n "${version}" ] || exit 1; set -o pipefail
curl -fsSL -m 20 https://registry.npmjs.org/@earendil-works/pi-env/-/pi-env-${version}.tgz | tar -xzO package/bin/pi-env-linux-x64/pi-env >${part} &&
  chmod 755 ${part} && [[ "$(${part} --version)" = "pi-env ${version}"* ]]`,
      signal,
    );
    if (fetched.code !== 0)
      await call(
        auth,
        "PUT",
        `/sandboxes/${id}/files?path=${encodeURIComponent(part)}`,
        bytes,
        signal,
      );
    ran = await bash(auth, id, `chmod 755 ${part} && mv -f ${part} ${path}\n${start}`, signal);
  }
  if (ran.code !== 0) throw sandboxError(messages.message("deployFailed"), ran.text);
}

/** The sandboxes whose pi-env answered in this server's life: their next stream opens in one request. */
const ready = new Map<string, Promise<void>>();
/** The pauses under way. */
const pausing = new Map<string, Promise<void>>();

function prepared(auth: Auth, id: string): Promise<void> {
  const known = ready.get(id);
  if (known !== undefined) return known;
  // Under a time limit of its own: several openings share it, and one that leaves must not end the others'.
  const signal = AbortSignal.timeout(300_000);
  const preparing = (async () => {
    await pausing.get(id);
    await awake(auth, id, signal);
    await deploy(auth, id, signal);
  })();
  ready.set(id, preparing);
  preparing.catch(() => ready.get(id) === preparing && ready.delete(id));
  return preparing;
}

/** Forgets that sandbox `id` was ready. */
function forgetReady(id: string): void {
  ready.delete(id);
}

/** The longest the tunnel may take to open. */
const TUNNEL_MS = 20_000;

/** A raw TCP stream to the sandbox's pi-env port. */
function tunnel(
  auth: Auth,
  id: string,
  signal: AbortSignal,
): Promise<{ socket: Socket; head: Buffer }> {
  const url = new URL(`${baseURL()}/v1/sandboxes/${id}/tunnel/${PORT}`);
  return new Promise((resolve, reject) => {
    const request = (url.protocol === "http:" ? httpRequest : httpsRequest)(url, {
      method: "POST",
      headers: {
        [auth.header]: auth.token,
        Connection: "Upgrade",
        Upgrade: "tcp-tunnel",
        "Content-Length": 0,
      },
      signal,
    });
    // Only until it answers: the stream itself may be silent for long.
    const late = setTimeout(
      () => request.destroy(new ApiError(504, "opening the tunnel: no answer")),
      TUNNEL_MS,
    );
    request.on("close", () => clearTimeout(late));
    request.on("upgrade", (_response, socket: Socket, head) => {
      clearTimeout(late);
      resolve({ socket, head });
    });
    request.on("response", (response) => {
      response.resume();
      reject(
        new ApiError(response.statusCode ?? 502, `opening the tunnel: ${response.statusCode}`),
      );
    });
    request.on("error", reject);
    request.end();
  });
}

/** A byte stream to `pi-env serve --token <token>` in sandbox `id`, which it wakes and sets up when needed. */
export async function openSandboxChannel(
  auth: Auth,
  id: string,
  token: string,
  events: TransportEvents,
  signal: AbortSignal,
): Promise<Transport> {
  let opened: { socket: Socket; head: Buffer };
  try {
    await prepared(auth, id);
    // Paused, or its programs gone, since it was ready: set up once more.
    opened = await tunnel(auth, id, signal).catch(async (error: unknown) => {
      if (signal.aborted) throw error;
      forgetReady(id);
      await prepared(auth, id);
      return tunnel(auth, id, signal);
    });
  } catch (error) {
    throw said(error, "connectFailed");
  }
  const { socket, head } = opened;
  let heard = false;
  const data = (chunk: Uint8Array) => {
    heard = true;
    events.data(chunk);
  };
  socket.setNoDelay(true);
  // Finds a connection a pause or a lost network left hanging.
  socket.setKeepAlive(true, 15_000);
  socket.on("data", data);
  socket.on("error", () => socket.destroy());
  socket.on("close", () => {
    // Nothing answered: whatever listened there is gone.
    if (!heard) forgetReady(id);
    events.end("The connection to the sandbox closed");
  });
  if (head.length > 0) queueMicrotask(() => data(head));
  socket.write(`${token}\n`);
  return { write: (bytes) => void socket.write(bytes), close: () => void socket.destroy() };
}
