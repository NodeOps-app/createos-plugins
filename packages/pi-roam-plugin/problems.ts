// What a failed request or channel says to a person: a `PluginError` carrying the problem in plain words with what to
// do, the CreateOS API's or pi-env's own words as details. The token never appears in either.

import { type MessageData, PluginError, type Problem } from "@earendil-works/pi-roam/v1";
import { english } from "./messages.ts";
import { sandboxesPlugin } from "./plugin.ts";

/** The code of the plugin's errors. */
const CODE = sandboxesPlugin.id("problem");

/** `message` in words, for agents and logs. */
function inEnglish({ key, params = [] }: MessageData): string {
  const text = (english as Readonly<Record<string, string | ((...args: never[]) => string)>>)[key];
  return typeof text === "function" ? text(...(params as never[])) : (text ?? key);
}

/** An error saying `message`, with `details` (what CreateOS or pi-env said; `""`: none). */
export function sandboxError(message: MessageData, details: string): PluginError {
  const problem: Problem = { message, details };
  return new PluginError(
    CODE,
    `createos: ${inEnglish(message)}${details === "" ? "" : ` (${details})`}`,
    problem,
  );
}

/** Whether `error` is one of the plugin's own (`sandboxError`). */
export function isSandboxError(error: unknown): error is PluginError {
  return error instanceof PluginError && error.code === CODE;
}

/** The problem `error` is: its own when it is the plugin's, else `otherwise` with its words. */
export function problemOf(error: unknown, otherwise: MessageData): Problem {
  if (isSandboxError(error)) return error.details as Problem;
  const text = error instanceof Error ? error.message : String(error);
  return { message: otherwise, details: text.trim() };
}
