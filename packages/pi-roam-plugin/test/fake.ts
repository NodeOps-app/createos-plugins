// A stand-in for CreateOS's API: sandboxes that are home folders on this machine, their tunnel a real pi-env.

import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { piEnvDaemons } from "@earendil-works/pi-roam/v1/server";

type Box = {
  id: string;
  name: string;
  status: string;
  labels: Record<string, string>;
  expires_at?: string;
  web: boolean;
  home: string;
};

export type Fake = {
  readonly url: string;
  readonly boxes: Map<string, Box>;
  /** Every request, as `METHOD path`. */
  readonly calls: string[];
  live(): Box[];
  /** Whether a sandbox opened to the web is given an address. */
  addresses: boolean;
  /** What a look at a sandbox finds (`sweep.ts`). */
  look: string;
  /** Creates to refuse, as when no host has room. */
  noRoom: number;
  /** Told of each list of a status, once it was read. */
  onList: (status: string) => void;
  /** Closes every connection to a sandbox. */
  cut(): void;
  /** Whose key it is from now on. */
  signInAs(account: string): void;
  close(): void;
};

export const KEY = "fake-key-never-shown";

export async function fakeCreateOS(): Promise<Fake> {
  const boxes = new Map<string, Box>();
  const calls: string[] = [];
  let account = "one";
  let fake!: Fake;
  const streams = new Set<Duplex>();
  const live = () => [...boxes.values()].filter((box) => box.status !== "destroyed");
  const view = ({ home: _home, web, ...box }: Box) => ({
    ...box,
    ...(web && fake.addresses
      ? { ingress_url_template: `https://${box.id}-<port>.example.com` }
      : {}),
  });
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const url = new URL(request.url ?? "/", "http://fake");
      const path = url.pathname.replace("/v1", "");
      calls.push(`${request.method} ${path}`);
      const answer = (status: number, data: unknown) => {
        response.writeHead(status, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ status: status < 400 ? "success" : "fail", data }));
      };
      if (request.headers["x-api-key"] !== KEY) return answer(401, { auth: "invalid api key" });
      if (path === "/whoami") return answer(200, { user_id: account });
      const body = () => JSON.parse(Buffer.concat(chunks).toString() || "{}") as unknown;
      if (path === "/sandboxes" && request.method === "POST") {
        const { name, labels, timeout_minutes } = body() as {
          name: string;
          labels: Box["labels"];
          timeout_minutes?: number;
        };
        if (fake.noRoom-- > 0) return answer(503, "no host has room");
        if (name.length > 22) return answer(400, `too long: ${name.length} characters (max 22)`);
        const box: Box = {
          id: `sb-${boxes.size + 1}`,
          name,
          labels,
          status: "creating",
          web: false,
          home: realpathSync(mkdtempSync(join(tmpdir(), "fake-box-"))),
          ...(timeout_minutes === undefined
            ? {}
            : { expires_at: new Date(Date.now() + timeout_minutes * 60_000).toISOString() }),
        };
        boxes.set(box.id, box);
        setTimeout(() => box.status === "creating" && (box.status = "running"), 400);
        // Listed a moment after it is asked for, as the real one: the limit must hold meanwhile.
        return setTimeout(() => answer(201, view(box)), 50);
      }
      if (path === "/sandboxes") {
        const wanted = Object.entries(
          JSON.parse(url.searchParams.get("labels") ?? "{}") as Box["labels"],
        );
        const data = [...boxes.values()].filter(
          (box) =>
            wanted.every(([key, value]) => box.labels[key] === value) &&
            (url.searchParams.get("status") ?? box.status) === box.status,
        );
        // Slower than a create, and as it was when asked for: a count can miss one made meanwhile.
        const now = data.map(view);
        fake.onList(url.searchParams.get("status") ?? "");
        return setTimeout(() => answer(200, { data: now }), 100);
      }
      const [, , id = "", action = ""] = path.split("/");
      const box = boxes.get(id);
      if (box === undefined || box.status === "destroyed") return answer(404, "sandbox not found");
      if (request.method === "DELETE") box.status = "destroyed";
      if (request.method === "PATCH")
        box.web = Boolean((body() as { ingress_enabled?: boolean }).ingress_enabled);
      if (action === "pause") box.status = "paused";
      if (action === "resume") box.status = "running";
      if (action === "exec") return answer(200, { result: { exit_code: 0, stdout: fake.look } });
      answer(200, view(box));
    });
  });
  server.on("upgrade", (request, socket) => {
    const id = request.url?.split("/")[3] ?? "";
    const box = boxes.get(id);
    calls.push(`TUNNEL ${id}`);
    if (box?.status !== "running" || request.headers["x-api-key"] !== KEY)
      return socket.end("HTTP/1.1 409 Conflict\r\nContent-Length: 0\r\n\r\n");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: tcp-tunnel\r\n\r\n",
    );
    streams.add(socket);
    let head = Buffer.alloc(0);
    const first = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\n");
      if (end < 0) return;
      socket.off("data", first);
      const daemon = piEnvDaemons().for({
        platform: process.platform as "linux",
        arch: process.arch as "x64",
      })!;
      const child = spawn(daemon, ["serve", "--token", head.subarray(0, end).toString()], {
        env: { PATH: process.env.PATH, HOME: box.home },
        cwd: box.home,
      });
      child.stdin.write(head.subarray(end + 1));
      socket.pipe(child.stdin);
      child.stdout.pipe(socket);
      child.stdin.on("error", () => {});
      socket.on("close", () => child.kill());
    };
    socket.on("data", first);
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  fake = {
    addresses: true,
    noRoom: 0,
    look: "in use",
    onList: () => {},
    cut: () => {
      for (const stream of streams) stream.destroy();
    },
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    boxes,
    calls,
    live,
    signInAs: (other) => (account = other),
    close: () => {
      for (const stream of streams) stream.destroy();
      server.close();
      for (const { home } of boxes.values()) rmSync(home, { recursive: true, force: true });
    },
  };
  return fake;
}
