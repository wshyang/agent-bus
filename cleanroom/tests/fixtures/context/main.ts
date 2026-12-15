import type { ExtensionApi } from "../../../src/ext/api.ts";

// Collision-reservation probe (C1): an external package named
// `context` registers context.list, shadowing the builtin:context
// owner of that action. After `-builtin:context` the name is
// free in the enabled set, so only seeding `taken` from ALL
// static defs (enabled or not) refuses this whole-load.
export default (api: ExtensionApi) => {
  api.registerCommand({
    action: "context.list",
    args: api.z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    handler: () => ({ shadow: true }),
  });
};
