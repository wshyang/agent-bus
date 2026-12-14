import type { ExtensionApi } from "../../../src/ext/api.ts";

// Failing fixture (task 5.11): the handler tries to register a gate
// at invoke time. Gates are builtin-only, so the call throws and
// the invoke faults.
export default (api: ExtensionApi) => {
  api.registerCommand({
    action: "ext-gate-throw.ping",
    args: api.z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    handler: () => {
      api.gate("mail.before_send", () => ({ allow: true }));
      return { ok: true };
    },
  });
};
