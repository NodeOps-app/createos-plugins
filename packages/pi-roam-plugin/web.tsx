// The plugin on the page: a sandbox's make form and Settings, and the seeded thing's Settings with the Pi's sign-in.

import { Button, Field, Input, SegmentedControl, Stack, Text } from "@earendil-works/elanor-react";
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import {
  ComputerIcon,
  ErrorLine,
  type MakeProps,
  type MakeState,
  RowHeading,
  type ThingSettingsProps,
  thingPage,
  useAction,
  useHeld,
  useMakeState,
  useMessages,
  useMessageText,
  useWatch,
} from "@earendil-works/pi-roam/v1/web";
import { SignInForm } from "@earendil-works/pi-roam/v1/web/auth";
import { MachineSettingsExtras } from "@earendil-works/pi-roam/v1/web/environments";
import { useState } from "react";
import {
  DEFAULT_SIZE,
  DEFAULT_IMAGE,
  SandboxMachine,
  type SandboxInput,
  SandboxTools,
  Size,
} from "./contract.ts";
import { messages } from "./messages.ts";
import { OAUTH, SIGN_IN_FLOW, SignIn } from "./own.ts";

/** What the page follows of the Pi's sign-in. */
const SIGN_IN = ["signedIn", "owner", "status"] as const;
const METHODS = [OAUTH] as const;
const SIZES: readonly Size[] = ["1x2", "2x4", "4x8", "8x8", "8x16"];

export default defineFacet((_host, self) => {
  thingPage(self, SandboxMachine, {
    title: messages.message("machineTitle"),
    icon: ComputerIcon,
    views: [],
    configuration: true,
    make: { component: SandboxMake },
    settings: { component: SandboxSettings },
  });
  thingPage(self, SandboxTools, {
    title: messages.message("toolsTitle"),
    icon: ComputerIcon,
    views: [],
    configuration: true,
    settings: { component: ToolsSettings },
  });
  self.contribute(Translations, messages.translations);
});

/** The person's hold on the Pi's sign-in, and its state once ready. */
function useSignIn() {
  const holding = useHeld(SignIn, {}, SIGN_IN);
  const held = holding.kind === "ready" ? holding.held : undefined;
  return { holding, held };
}

/** Signing the Pi in: in the browser, or with an API key. An owner's; others are told to ask one. */
function SignInPart({
  held,
}: {
  readonly held: NonNullable<ReturnType<typeof useSignIn>["held"]>;
}) {
  const { t } = useMessages(messages);
  const signing = useAction(held);
  const pasting = useAction(held);
  const [paste, setPaste] = useState(false);
  const [token, setToken] = useState("");
  if (held.data.owner !== true) return <Text data-createos-owner-needed="">{t("ownerOnly")}</Text>;
  return (
    <Stack data-createos-sign-in="" gap="small">
      <Text>{t("signInHelp")}</Text>
      {signing.pending ? (
        <Text>{t("signingIn")}</Text>
      ) : (
        <SignInForm
          flow={SIGN_IN_FLOW}
          label={t("signIn")}
          methods={METHODS}
          name={t("toolsTitle")}
          onDone={(attempt) => signing.run((ctx) => held.plain.signIn({ attempt }, ctx))}
          secondary={
            paste ? undefined : (
              <Button data-createos-paste="" hierarchy="tertiary" onClick={() => setPaste(true)}>
                {t("tokenInstead")}
              </Button>
            )
          }
        />
      )}
      <ErrorLine text={signing.error} />
      {paste ? (
        <Stack gap="small">
          <Field.Root>
            <Field.Label>{t("tokenLabel")}</Field.Label>
            <Input
              autoComplete="off"
              data-createos-token=""
              disabled={pasting.pending}
              onValueChange={(value: string) => setToken(value)}
              type="password"
              value={token}
            />
            <Field.Description>{t("tokenHelp")}</Field.Description>
          </Field.Root>
          <Button
            data-createos-use-token=""
            disabled={token.trim() === ""}
            hierarchy="secondary"
            onClick={() =>
              pasting.run(async (ctx) => {
                await held.plain.keepToken({ token: token.trim() }, ctx);
                setToken("");
              })
            }
            pending={pasting.pending}
          >
            {t("tokenUse")}
          </Button>
          <ErrorLine text={pasting.error} />
        </Stack>
      ) : null}
    </Stack>
  );
}

/** The make step: Sign in while the Pi has no sign-in, then the sandbox's name, size, image and lifetime. */
function SandboxMake({ onState, blocked }: MakeProps<SandboxInput>) {
  const { t } = useMessages(messages);
  const { holding, held } = useSignIn();
  const [name, setName] = useState("");
  const [size, setSize] = useState<Size>(DEFAULT_SIZE);
  const [image, setImage] = useState(DEFAULT_IMAGE);
  const [hours, setHours] = useState("");
  const signedIn = held?.data.signedIn === true;
  useMakeState(onState, (): MakeState<SandboxInput> => {
    const called = name.trim();
    if (holding.kind === "loading") return { kind: "waiting", name: called };
    if (holding.kind === "unavailable")
      return { kind: "missing", line: holding.why ?? t("ownerOnly"), name: called };
    if (holding.kind === "failed") return { kind: "missing", line: holding.error, name: called };
    if (!signedIn) return { kind: "missing", line: t("signedOut"), name: called };
    if (called === "") return { kind: "missing", line: t("makeNameMissing") };
    const after = hours.trim() === "" ? undefined : Number(hours);
    if (after !== undefined && !(Number.isInteger(after) && after >= 1 && after <= 24))
      return { kind: "missing", line: t("makeHoursBad"), name: called };
    const input = { name: called.slice(0, 40), size, image: image.trim() || DEFAULT_IMAGE };
    return {
      kind: "ready",
      input: after === undefined ? input : { ...input, hours: after },
      name: called,
    };
  }, [holding, signedIn, name, size, image, hours, t]);
  if (held !== undefined && !signedIn) return <SignInPart held={held} />;
  const field = (label: string, value: string, set: (value: string) => void, key: string) => (
    <Field.Root>
      <Field.Label>{label}</Field.Label>
      <Input
        autoComplete="off"
        data-createos-make={key}
        disabled={blocked}
        onValueChange={set}
        value={value}
      />
    </Field.Root>
  );
  return (
    <Stack gap="small">
      {field(t("makeName"), name, setName, "name")}
      <RowHeading>{t("makeSize")}</RowHeading>
      <SegmentedControl.Root<Size>
        aria-label={t("makeSize")}
        disabled={blocked}
        onValueChange={([next]) => next !== undefined && setSize(next)}
        value={[size]}
      >
        {SIZES.map((each) => (
          <SegmentedControl.Item key={each} value={each}>
            {`${each.replace("x", " vCPU, ")} GB`}
          </SegmentedControl.Item>
        ))}
      </SegmentedControl.Root>
      {field(t("makeImage"), image, setImage, "image")}
      {field(t("makeHours"), hours, setHours, "hours")}
    </Stack>
  );
}

/** A sandbox's Settings: what it is, its last problem, Pause, then the parts every machine has. */
function SandboxSettings({
  workspace,
  thing,
  readOnly,
  held,
}: ThingSettingsProps<typeof SandboxMachine>) {
  const { t } = useMessages(messages);
  const text = useMessageText();
  const edit = held.can.edit;
  const sandbox = useWatch(edit?.sandbox);
  const problem = useWatch(edit?.problem);
  const pausing = useAction(held);
  return (
    <>
      {edit === undefined || sandbox === undefined ? null : (
        <Stack data-createos-settings="" gap="small">
          <Text>{[sandbox.name, sandbox.size, sandbox.image].join(" · ")}</Text>
          {sandbox.expires === null ? null : (
            <Text>{new Date(sandbox.expires).toLocaleString()}</Text>
          )}
          {problem === null || problem === undefined ? null : (
            <>
              <RowHeading>{t("settingsProblem")}</RowHeading>
              <Text>{text(problem.message)}</Text>
              {problem.details === "" ? null : <Text>{problem.details}</Text>}
            </>
          )}
          {readOnly ? null : (
            <Button
              data-createos-pause=""
              hierarchy="secondary"
              onClick={() => pausing.run((ctx) => edit.pause({}, ctx))}
              pending={pausing.pending}
            >
              {t("settingsPause")}
            </Button>
          )}
          <Text>{t("settingsPaused")}</Text>
          <ErrorLine text={pausing.error} />
          <Text>{t("settingsRemove")}</Text>
        </Stack>
      )}
      <MachineSettingsExtras machine={thing} readOnly={readOnly} workspace={workspace} />
    </>
  );
}

/** The seeded thing's Settings: how the Pi's sign-in stands, signing in, and Sign out (an owner's). */
function ToolsSettings({ readOnly }: ThingSettingsProps<typeof SandboxTools>) {
  const { t } = useMessages(messages);
  const text = useMessageText();
  const { held } = useSignIn();
  const signingOut = useAction(held);
  const status = held?.data.status;
  if (held === undefined || status === undefined) return null;
  const via = { browser: "viaBrowser", token: "viaToken", local: "viaLocal" } as const;
  const signsIn = status.kind === "signedOut" || status.via === "local" || status.problem !== null;
  return (
    <Stack data-createos-account="" gap="small">
      <RowHeading>{t(status.kind === "signedOut" ? "signedOut" : "signedIn")}</RowHeading>
      {status.kind === "signedOut" ? null : <Text>{t(via[status.via])}</Text>}
      {status.kind === "signedOut" || status.problem === null ? null : (
        <Text>{text(status.problem.message)}</Text>
      )}
      {signsIn && !readOnly ? <SignInPart held={held} /> : null}
      {status.kind === "signedIn" &&
      status.via !== "local" &&
      held.data.owner === true &&
      !readOnly ? (
        <Button
          data-createos-sign-out=""
          hierarchy="secondary"
          onClick={() => signingOut.run((ctx) => held.plain.signOut({}, ctx))}
          pending={signingOut.pending}
          semantic="negative"
        >
          {t("signOut")}
        </Button>
      ) : null}
      <ErrorLine text={signingOut.error} />
    </Stack>
  );
}
