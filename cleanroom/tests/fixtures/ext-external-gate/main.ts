import type { ExtensionApi } from "../../../src/ext/api.ts";

// Failing fixture (task 5.11): an external tries to register a gate
// from its factory. Gate registration is builtin-only, so loading
// fails and the extension is skipped naming events.gate.
export default (api: ExtensionApi) => {
  api.gate("mail.before_send", () => ({ allow: true }));
};
