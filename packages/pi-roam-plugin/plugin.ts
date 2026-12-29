import { plugin } from "@earendil-works/pi-roam/v1";

/** The maker of the plugin's names. A module of its own, so every file declaring a name imports it without a cycle. */
export const sandboxesPlugin = plugin("createos.sandboxes");
