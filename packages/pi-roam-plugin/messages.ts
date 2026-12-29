// The plugin's texts people read.

import { sandboxesPlugin } from "./plugin.ts";

/** In English, as agents and logs get them. */
export const english = {
  machineTitle: "CreateOS sandbox",
  toolsTitle: "CreateOS sandboxes",
  tickEdit: "Edit",
  tickRun: "Run",
  tickUse: "Use",
  tickManage: "Manage",
  makeName: "Name",
  makeSize: "Size",
  makeImage: "Image",
  makeHours: "Delete after this many hours (empty: when you remove it)",
  makeHoursBad: "Enter 1 to 24 hours, or leave it empty.",
  makeNameMissing: "Enter a name.",
  settingsPause: "Pause",
  settingsPaused: "The next use starts it again.",
  settingsRemove: "Removing this machine destroys the sandbox and everything on it.",
  settingsProblem: "Last problem",
  noToken:
    "This Pi isn't signed in to CreateOS yet: an owner signs in in Global Settings, Agent tools, CreateOS sandboxes.",
  unauthorized:
    "CreateOS refused the Pi's sign-in: an owner signs in again in Global Settings, Agent tools, CreateOS sandboxes.",
  full: (max: string) => `All ${max} sandboxes are in use. Remove one first.`,
  refused: "CreateOS refused that.",
  otherAccount: "The sandbox is on another CreateOS account: sign in to that one to destroy it.",
  gone: "The sandbox is gone: it was deleted, or its time ran out. Remove this machine and make a new one.",
  connectFailed: "The sandbox can't be reached now.",
  deployFailed: "Pi couldn't start its helper in the sandbox. The image needs bash and socat.",
  notAgent: "Agents may not work on this sandbox here.",
  staleTarget: "The connection to the sandbox was replaced: try again.",
  forwardPublic: "A sandbox's address is open to anyone who has it. Ask for a public forward.",
  signIn: "Sign in with CreateOS",
  signInHelp:
    "Sign in once for this Pi. Every sandbox here uses it, and counts against that account.",
  signInAgain:
    "The CreateOS sign-in ended. An owner signs in again in Global Settings, Agent tools, CreateOS sandboxes.",
  signedIn: "Signed in to CreateOS",
  signingIn: "Signing in to CreateOS…",
  signedOut: "Not signed in to CreateOS.",
  viaBrowser: "In the browser. Pi renews it by itself.",
  viaToken: "With an API key.",
  viaLocal:
    "With the API key this machine already has (CREATEOS_API_KEY, or the createos command's).",
  signOut: "Sign out",
  tokenInstead: "Use an API key instead",
  tokenLabel: "CreateOS API key",
  tokenHelp: "Make one in the CreateOS dashboard. It is kept in this Pi's vault.",
  tokenUse: "Use key",
  tokenRefused: "CreateOS refused that key. Check it and try again.",
  ownerOnly: "Only this Pi's owner signs in to CreateOS.",
  accountMissing: "CreateOS isn't ready in this Pi yet. Try again in a moment.",
};

export const messages = sandboxesPlugin.messages({ en: english });
