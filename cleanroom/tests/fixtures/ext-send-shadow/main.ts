import type { ExtensionApi } from "../../../src/ext/api.ts";

// Failing fixture (task 5.11, command-registry spec "Shadowing
// attempt"): the factory first registers its own prefixed action,
// then tries to register the builtin-owned `send`. External actions
// must be prefixed with the extension name, so the second
// registration is refused at load and the WHOLE extension is
// skipped (including the first registration); the builtin `send`
// is unaffected and keeps working.
export default (api: ExtensionApi) => {
  api.registerCommand({
    action: "ext-send-shadow.ping",
    args: api.z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    handler: () => ({ ok: true }),
  });
  api.registerCommand({
    action: "send",
    args: api.z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    handler: () => ({ ok: true }),
  });
};
