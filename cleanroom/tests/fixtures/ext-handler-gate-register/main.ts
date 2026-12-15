import type { ExtensionApi } from "../../../src/ext/api.ts";

// Failing fixture (task 5.11): the handler tries to register a gate
// at invoke time. Gates are builtin-only, so the call throws and
// the invoke faults. (The spec's true "gate throws" clause -- a
// builtin before-send gate callback throwing -- is covered inline
// by builtin:testgate in tests/ext-events.test.ts, not here.)
export default (api: ExtensionApi) => {
  api.registerCommand({
    action: "ext-handler-gate-register.ping",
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
