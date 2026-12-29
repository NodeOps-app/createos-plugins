// The Pi's sign-in to CreateOS on the server: `Keeper` for the plugin's own server code, and `SignIn` for pages. An owner
// signs in once, in the browser (a device code) or with a pasted API key; every sandbox then uses it. Until then the
// server uses the key this machine already has, if any (`localKey`).
//
// The credential is kept in the vault (Secrets) under the seeded thing, never in a store, a page or a worker. The table
// `credential` (one row) names its secret, how it was made and the last problem using it. A browser sign-in's token runs
// out: the keeper renews it shortly before, one renewal at a time, and replaces the secret (CreateOS gives a new refresh
// token each time, so the old one stops working). A renewal CreateOS refuses ends the sign-in until an owner signs in.

import {
  type Admission,
  type AdmitSelf,
  allow,
  type Context,
  constant,
  deny,
  EpochMs,
  eq,
  type FacetHost,
  forbidden,
  type PiRoamPrincipal,
  type Problem,
  query,
  str,
  type ThingId,
  type Watchable,
} from "@earendil-works/pi-roam/v1";
import {
  callerKey,
  callerOfPrincipal,
  OneThing,
  OwnerAccess,
} from "@earendil-works/pi-roam/v1/server";
import { saveSignInCredential } from "@earendil-works/pi-roam/v1/server/auth";
import { Secrets, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { type AccountStatus, SandboxTools } from "./contract.ts";
import { ApiError, localKey, said, whoAmI } from "./api.ts";
import type { OAuthCredential } from "./flow.ts";
import { messages } from "./messages.ts";
import { type Auth, Keeper, SIGN_IN_FLOW, SignIn } from "./own.ts";
import { sandboxesPlugin } from "./plugin.ts";
import { sandboxError } from "./problems.ts";

/** A pasted token, as the CreateOS thing keeps it. */
type TokenCredential = { readonly kind: "token"; readonly token: string };

/** What the CreateOS thing keeps in the vault. */
type Credential = OAuthCredential | TokenCredential;

/** The Pi's credential: its secret under the CreateOS thing, and what may be shown of it. */
const Credentials = sandboxesPlugin.table("credential", {
  version: 1,
  columns: {
    slot: str(),
    thing: str(),
    token: str(),
    via: str(),
    expiresAt: EpochMs,
    /** The last problem using it, as JSON (`""`: none). */
    problem: str(),
  },
  key: ["slot"],
});

/** The one row's slot. */
const PI_SLOT = "pi";

/** How long before an access token runs out the keeper refreshes it. */
const REFRESH_AHEAD_MS = 5 * 60_000;

/** The bytes of `credential` for the vault (the caller wipes them). */
function bytesOf(credential: Credential): Uint8Array {
  return new Uint8Array(Buffer.from(JSON.stringify(credential), "utf8"));
}

/** Serves the CreateOS thing, `Keeper` and `SignIn` on `host`. */
export function serveAccount(host: FacetHost<PiRoamPrincipal>): void {
  host.serve(Keeper, (_params, self) => {
    const rows = self.table(Credentials);
    const secrets = self.get(Secrets, {});
    const account = self.get(OneThing, { kind: SandboxTools.name });
    const kept = self.query(
      rows,
      query(Credentials).where((row) => eq(row.slot, PI_SLOT)),
      1,
    );
    const read = (context: Context) => self.tx((tx) => tx.get(rows, { slot: PI_SLOT }), context);
    /** The CreateOS thing's id (refused before it is seeded). */
    const accountThing = (): ThingId => {
      const thing = account.thing.value;
      if (thing === "") throw sandboxError(messages.message("accountMissing"), "");
      return thing as ThingId;
    };
    /** The credential in the vault under `thing` as `token`. */
    const credentialOf = (thing: string, token: string, context: Context) =>
      withSecret(
        secrets,
        { thing: thing as ThingId, token },
        (bytes) =>
          JSON.parse(
            Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8"),
          ) as Credential,
        context,
      );
    /** Writes `credential` in place of the Pi's, with what may be shown of it. */
    const keep = async (credential: Credential, context: Context) => {
      const thing = accountThing();
      const value = bytesOf(credential);
      try {
        const token = await secrets.put({ value, thing }, context);
        const previous = await self.tx(async (tx) => {
          const row = await tx.get(rows, { slot: PI_SLOT });
          tx.put(rows, {
            slot: PI_SLOT,
            thing,
            token,
            via: credential.kind === "oauth" ? "browser" : "token",
            expiresAt: (credential.kind === "oauth" ? credential.expiresAt : 0) as EpochMs,
            problem: "",
          });
          return row;
        }, context);
        if (previous !== undefined && previous.token !== token)
          await secrets
            .remove({ thing: previous.thing as ThingId, token: previous.token }, context)
            .catch(() => undefined);
      } finally {
        value.fill(0);
      }
    };
    /** Records `problem` on the Pi's credential (an unchanged one writes nothing). */
    const report = async (problem: Problem | null, context: Context) => {
      await self.tx(async (tx) => {
        const row = await tx.get(rows, { slot: PI_SLOT });
        const next = problem === null ? "" : JSON.stringify(problem);
        if (row === undefined || row.problem === next) return;
        tx.update(rows, { slot: PI_SLOT }, { problem: next });
      }, context);
    };
    // One refresh at a time: CreateOS rotates the refresh token, so two at once would end the sign-in.
    let tail: Promise<unknown> = Promise.resolve();
    const inLine = <T>(fn: () => Promise<T>): Promise<T> => {
      const run = tail.then(fn);
      tail = run.catch(() => undefined);
      return run;
    };
    /** The credential for a request now: see `Keeper`. */
    const authNow = (context: Context): Promise<Auth> =>
      inLine(async () => {
        const row = await read(context);
        if (row === undefined) {
          const key = localKey();
          if (key === "") throw sandboxError(messages.message("noToken"), "");
          return { header: "X-Api-Key", token: key };
        }
        const credential = await credentialOf(row.thing, row.token, context);
        if (credential.kind === "token") return { header: "X-Api-Key", token: credential.token };
        if (credential.expiresAt === 0 || credential.expiresAt - Date.now() > REFRESH_AHEAD_MS)
          return { header: "X-Access-Token", token: credential.accessToken };
        // Refused before: asking again changes nothing until an owner signs in.
        if (row.problem !== "") throw sandboxError(messages.message("signInAgain"), "");
        let next: OAuthCredential;
        try {
          next = await refresh(credential);
        } catch (error) {
          if (error instanceof ApiError && (error.status === 400 || error.status === 401)) {
            await report({ message: messages.message("signInAgain"), details: "" }, context);
            throw sandboxError(messages.message("signInAgain"), "");
          }
          throw error;
        }
        const value = bytesOf(next);
        try {
          await secrets.replace({ token: row.token, thing: row.thing as ThingId, value }, context);
        } finally {
          value.fill(0);
        }
        await self.tx(async (tx) => {
          tx.update(rows, { slot: PI_SLOT }, { expiresAt: next.expiresAt as EpochMs, problem: "" });
        }, context);
        return { header: "X-Access-Token", token: next.accessToken };
      });
    /** Refuses a credential CreateOS doesn't take. */
    const check = async (auth: Auth): Promise<void> => {
      try {
        await whoAmI(auth);
      } catch (error) {
        if (error instanceof ApiError && error.status === 401)
          throw sandboxError(messages.message("tokenRefused"), "");
        throw said(error, "connectFailed");
      }
    };
    return {
      signedIn: self.derive([kept], ([found]) => found.length > 0 || localKey() !== ""),
      status: self.derive([kept], ([found]): AccountStatus => {
        const row = found[0];
        if (row === undefined)
          return localKey() === ""
            ? { kind: "signedOut" }
            : { kind: "signedIn", via: "local", problem: null };
        return {
          kind: "signedIn",
          via: row.via === "browser" ? "browser" : "token",
          problem: row.problem === "" ? null : (JSON.parse(row.problem) as Problem),
        };
      }),
      auth: (_args, ctx) => authNow(ctx),
      signIn: async ({ person, attempt }, ctx) => {
        const thing = accountThing();
        // Taken once into the vault, read back to check it and name its organization, then kept as the Pi's.
        const { token } = await saveSignInCredential(
          { person, attempt, flow: SIGN_IN_FLOW, thing, binding: "unbound" },
          (credential) => ({ value: credential, metadata: null }),
          ctx,
        );
        let credential: Credential;
        try {
          credential = await credentialOf(thing, token, ctx);
        } finally {
          await secrets.remove({ thing, token }, ctx).catch(() => undefined);
        }
        if (credential.kind !== "oauth") throw sandboxError(messages.message("connectFailed"), "");
        await check({ header: "X-Access-Token", token: credential.accessToken });
        await inLine(() => keep(credential, ctx)); // never while the one before it is being renewed
        return null;
      },
      keepToken: async ({ token }, ctx) => {
        const trimmed = token.trim();
        await check({ header: "X-Api-Key", token: trimmed });
        await inLine(() => keep({ kind: "token", token: trimmed }, ctx));
        return null;
      },
      signOut: async (_args, ctx) => {
        const previous = await inLine(() =>
          self.tx(async (tx) => {
            const row = await tx.get(rows, { slot: PI_SLOT });
            if (row !== undefined) tx.delete(rows, { slot: PI_SLOT });
            return row;
          }, ctx),
        );
        if (previous !== undefined)
          await secrets
            .remove({ thing: previous.thing as ThingId, token: previous.token }, ctx)
            .catch(() => undefined);
        return null;
      },
    };
  });

  host.serve(
    SignIn,
    (_params, principal, _admitted, self) => {
      // Admitted only for a person (`admitPerson`).
      const { person } = principal as Extract<PiRoamPrincipal, { kind: "person" }>;
      const keeper = self.get(Keeper, {});
      const owner = self.get(OwnerAccess, {
        callerKey: callerKey({ kind: "person", person, name: "" }),
      });
      /** Refuses anyone but an owner. */
      const ownerOnly = () => {
        if (!owner.owner.value)
          throw forbidden("createos: only an owner signs in to CreateOS", {
            message: messages.message("ownerOnly"),
          });
      };
      return {
        signedIn: keeper.signedIn,
        owner: owner.owner,
        status: keeper.status,
        signIn: ({ attempt }, ctx) => {
          ownerOnly();
          return keeper.signIn({ person, attempt }, ctx);
        },
        keepToken: ({ token }, ctx) => {
          ownerOnly();
          return keeper.keepToken({ token }, ctx);
        },
        signOut: (_args, ctx) => {
          ownerOnly();
          return keeper.signOut({}, ctx);
        },
      };
    },
    { admit: admitPerson },
  );
}

/**
 * A browser sign-in's credential refreshed at its token endpoint: the new access token and the rotated refresh token.
 * A refusal is a `ApiError` with the endpoint's status (its words left out: they may echo a token).
 */
export async function refresh(
  credential: OAuthCredential,
  now = Date.now(),
): Promise<OAuthCredential> {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: credential.refreshToken,
    client_id: credential.clientId,
  });
  const response = await fetch(credential.tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body,
    signal: AbortSignal.timeout(30_000),
    redirect: "error",
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new ApiError(response.status, `refreshing the CreateOS sign-in: ${response.status}`);
  }
  const data = (await response.json()) as {
    access_token?: unknown;
    refresh_token?: unknown;
    expires_in?: unknown;
  };
  if (typeof data.access_token !== "string" || data.access_token === "")
    throw new ApiError(502, "refreshing the CreateOS sign-in: no access token");
  const rotated = typeof data.refresh_token === "string" && data.refresh_token !== "";
  return {
    ...credential,
    accessToken: data.access_token,
    refreshToken: rotated ? (data.refresh_token as string) : credential.refreshToken,
    expiresAt: typeof data.expires_in === "number" ? now + data.expires_in * 1000 : 0,
  };
}

/** A person's admission: one value, so an unchanged one re-admits nobody. */
const PERSON: Admission<Record<never, never>> = allow({});
const NOT_A_PERSON = deny(
  "createos: only a person signs in to CreateOS",
  messages.message("ownerOnly"),
);

/** Admits people, not agents or server code. */
function admitPerson(
  _params: object,
  principal: PiRoamPrincipal,
  _self: AdmitSelf,
): Watchable<Admission<object>> {
  return constant(callerOfPrincipal(principal).kind === "person" ? PERSON : NOT_A_PERSON);
}
