import type { ExtensionApi } from "../../../src/ext/api.ts";

// Failing fixture (task 5.11): the factory registers the same action
// twice (action shadowing). The second registration is refused and
// the whole extension is skipped; the first registration is dropped
// with it.
export default (api: ExtensionApi) => {
  api.registerCommand({
    action: "ext-shadow.ping",
    args: api.z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    handler: () => ({ ok: true }),
  });
  api.registerCommand({
    action: "ext-shadow.ping",
    args: api.z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    handler: () => ({ ok: true }),
  });
};
