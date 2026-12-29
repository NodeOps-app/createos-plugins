// A pi-env connection's byte stream through the server's relay, for the server's own connections and a worker's alike.
// Both facets use it.

import { connect } from "node:net";
import type { Transport, TransportEvents } from "@earendil-works/pi-roam/v1/worker";
import { english } from "./messages.ts";
import type { SandboxTarget } from "./own.ts";

/** A byte stream to the machine through the relay at `target`, for the pi-env session `token`. */
export function relayed(
  target: SandboxTarget,
  token: string,
  events: TransportEvents,
  signal: AbortSignal,
): Promise<Transport> {
  return new Promise((resolve, reject) => {
    const socket = connect(target.socket);
    let answer = Buffer.alloc(0);
    let open = false;
    const transport: Transport = {
      write: (data) => socket.write(data),
      close: () => {
        socket.end();
      },
    };
    // Its connection was closed while this opened.
    signal.addEventListener("abort", () => open || socket.destroy(), { once: true });
    socket.on("connect", () => socket.write(`${target.ticket} ${token}\n`));
    socket.on("data", (chunk: Buffer) => {
      if (open) return events.data(chunk);
      answer = Buffer.concat([answer, chunk]);
      const end = answer.indexOf("\n");
      if (end < 0) return;
      const line = answer.subarray(0, end).toString("utf8");
      if (line !== "ok") {
        const key = line.replace(/^error /, "");
        const said = (english as Readonly<Record<string, unknown>>)[key];
        return reject(new Error(`createos: ${typeof said === "string" ? said : key}`));
      }
      open = true;
      resolve(transport);
      const rest = answer.subarray(end + 1);
      if (rest.length > 0) events.data(rest);
    });
    socket.on("error", (error) => {
      if (open) events.end(`The connection through the server's relay failed: ${error.message}`);
      else reject(new Error(`createos: the server's relay can't be reached: ${error.message}`));
    });
    socket.on("close", () => {
      if (open) events.end("The connection to the sandbox closed");
      else reject(new Error("createos: the server's relay closed the connection"));
    });
  });
}
