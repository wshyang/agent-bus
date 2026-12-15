import type { ExtensionApi } from "../../../src/ext/api.ts";

// Failing fixture (task 5.11): the factory registers its OWN action
// twice. The second registration is refused as a duplicate action
// and the whole extension is skipped; the first registration is
// dropped with it. This is self-duplication, NOT shadowing another
// owner (that clause is ext-send-shadow).
export default (api: ExtensionApi) => {
  api.registerCommand({
    action: "ext-duplicate-action.ping",
    args: api.z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    handler: () => ({ ok: true }),
  });
  api.registerCommand({
    action: "ext-duplicate-action.ping",
    args: api.z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    handler: () => ({ ok: true }),
  });
};
