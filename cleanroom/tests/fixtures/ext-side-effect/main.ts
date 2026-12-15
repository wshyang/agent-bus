import { writeFileSync } from "node:fs";
import type { ExtensionApi } from "../../../src/ext/api.ts";

// Factory side-effect probe (tier1b#3): the factory writes a
// marker file (path from env, inherited by spawned buses) every
// time the staged code is imported and executed. Local front-door
// commands (extensions list/inspect/stage/enable/disable) must
// not execute it; only the extensions.status path loads factories.
export default (api: ExtensionApi) => {
  const marker = process.env["EXT_SIDE_EFFECT_MARKER"];
  if (marker) writeFileSync(marker, "factory executed\n");
  api.registerCommand({
    action: "ext-side-effect.ping",
    args: api.z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    handler: () => ({ ran: true }),
  });
};
