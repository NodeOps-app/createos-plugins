// The CreateOS sign-in flow (Auth's `CredentialFlows`): OAuth's device code, so it works the same on a laptop and on a
// server without a browser. The person approves the code on any device. The flow answers the credential; the seeded thing
// keeps it in the vault and renews it (`account.ts`). Its failures are written for the person.

import type { JsonValue } from "@earendil-works/pi-roam/v1";
import type { CredentialFlow } from "@earendil-works/pi-roam/v1/server/auth";
import { messages } from "./messages.ts";
import { OAUTH, SIGN_IN_FLOW } from "./own.ts";

const issuer = () =>
  (process.env.CREATEOS_AUTH_URL ?? "https://id.createos.sh").replace(/\/+$/, "");

// shortcut: the createos command's public client, until CreateOS registers one for this plugin.
const CLIENT_ID = "1dc45580-20d7-4cc6-8bbf-072e42268059";

/** A finished browser sign-in as it is kept: its tokens and what renewing them needs. */
export type OAuthCredential = {
  readonly kind: "oauth";
  readonly accessToken: string;
  readonly refreshToken: string;
  /** When the access token runs out, in milliseconds since the epoch (0: not said). */
  readonly expiresAt: number;
  readonly clientId: string;
  readonly tokenEndpoint: string;
};

type Answer = Readonly<Record<string, unknown>>;

async function post(
  url: string,
  form: Record<string, string>,
  signal: AbortSignal,
): Promise<Answer> {
  const response = await fetch(url, {
    method: "POST",
    headers: { Accept: "application/json" },
    body: new URLSearchParams(form),
    signal,
  });
  return (await response.json()) as Answer;
}

/** Signs in with a device code: `tell` shows the person the code, then it asks until they approved it. */
export async function deviceSignIn(
  tell: (code: { userCode: string; url: string; urlWithCode?: string; seconds: number }) => void,
  signal: AbortSignal,
): Promise<OAuthCredential> {
  const tokenEndpoint = `${issuer()}/oauth2/token`;
  const start = await post(
    `${issuer()}/oauth2/device/auth`,
    { client_id: CLIENT_ID, scope: "openid offline_access" },
    signal,
  );
  if (typeof start.device_code !== "string" || typeof start.user_code !== "string")
    throw new Error("CreateOS gave no sign-in code. Try again.");
  const seconds = Number(start.expires_in) || 600;
  tell({
    userCode: start.user_code,
    url: String(start.verification_uri),
    ...(typeof start.verification_uri_complete === "string"
      ? { urlWithCode: start.verification_uri_complete }
      : {}),
    seconds,
  });
  let wait = (Number(start.interval) || 5) * 1000;
  for (const end = Date.now() + seconds * 1000; Date.now() < end; ) {
    await new Promise((resolve) => setTimeout(resolve, wait));
    signal.throwIfAborted();
    const now = await post(
      tokenEndpoint,
      {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: start.device_code,
        client_id: CLIENT_ID,
      },
      signal,
    );
    if (typeof now.access_token === "string" && typeof now.refresh_token === "string")
      return {
        kind: "oauth",
        accessToken: now.access_token,
        refreshToken: now.refresh_token,
        expiresAt: typeof now.expires_in === "number" ? Date.now() + now.expires_in * 1000 : 0,
        clientId: CLIENT_ID,
        tokenEndpoint,
      };
    if (now.error === "slow_down") wait += 5000;
    else if (now.error === "access_denied")
      throw new Error("The sign-in was declined at CreateOS.");
    else if (now.error !== "authorization_pending") break;
  }
  throw new Error("The sign-in code ran out. Try again.");
}

/** The CreateOS sign-in flow. */
export const signInFlow: CredentialFlow = {
  flow: SIGN_IN_FLOW,
  failures: "own",
  methods: [{ method: OAUTH, label: messages.message("signIn") }],
  run: async (interaction) =>
    (await deviceSignIn(
      ({ userCode, url, urlWithCode, seconds }) =>
        interaction.notify({
          type: "device_code",
          userCode,
          verificationUri: url,
          ...(urlWithCode === undefined ? {} : { verificationUriComplete: urlWithCode }),
          expiresInSeconds: seconds,
        }),
      interaction.signal,
    )) as unknown as JsonValue,
};
