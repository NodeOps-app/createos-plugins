// The browser sign-in against a stand-in for CreateOS's sign-in server: the code shown, approved, slowed down, declined,
// renewed; and, with CREATEOS_LIVE=1, that the real one gives this plugin a code.

import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, it } from "node:test";
import { refresh } from "../account.ts";
import { deviceSignIn } from "../flow.ts";

const answers: object[] = [];
const asked: URLSearchParams[] = [];
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    asked.push(new URLSearchParams(body));
    const answer = answers.shift() ?? { error: "invalid_request" };
    response.writeHead("error" in answer ? 400 : 200, { "Content-Type": "application/json" });
    response.end(JSON.stringify(answer));
  });
});
const CODE = {
  device_code: "device",
  user_code: "ABCD",
  verification_uri: "https://sign.in/verify",
  verification_uri_complete: "https://sign.in/verify?user_code=ABCD",
  expires_in: 600,
  interval: 0.01,
};

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.CREATEOS_AUTH_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

const signal = () => AbortSignal.timeout(20_000);

it("shows the code, waits for the approval and keeps what renewing needs", async () => {
  const pending = { error: "authorization_pending" };
  answers.push(CODE, pending, pending, {
    access_token: "a1",
    refresh_token: "r1",
    expires_in: 3600,
  });
  const told: object[] = [];
  const credential = await deviceSignIn((code) => told.push(code), signal());
  assert.deepEqual(told, [
    {
      userCode: "ABCD",
      url: CODE.verification_uri,
      urlWithCode: CODE.verification_uri_complete,
      seconds: 600,
    },
  ]);
  assert.equal(credential.accessToken, "a1");
  assert.ok(credential.expiresAt > Date.now() + 3_500_000);

  answers.push({ access_token: "a2", refresh_token: "r2", expires_in: 3600 });
  const next = await refresh(credential);
  assert.deepEqual([next.accessToken, next.refreshToken], ["a2", "r2"]);
  assert.equal(asked.at(-1)!.get("refresh_token"), "r1");
});

it("says when the person declined", async () => {
  answers.push(CODE, { error: "access_denied" });
  await assert.rejects(
    deviceSignIn(() => {}, signal()),
    /declined/,
  );
});

it("gets a code from CreateOS", { skip: process.env.CREATEOS_LIVE !== "1" }, async () => {
  delete process.env.CREATEOS_AUTH_URL;
  const stop = new AbortController();
  let url = "";
  await assert.rejects(
    deviceSignIn((code) => {
      url = code.urlWithCode ?? "";
      stop.abort();
    }, stop.signal),
  );
  assert.match(url, /^https:\/\/id\.createos\.sh\/oauth2\/device\/verify\?user_code=\w+$/);
});
