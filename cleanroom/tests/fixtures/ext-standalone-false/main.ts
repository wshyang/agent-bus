import type { ExtensionApi } from "../../../src/ext/api.ts";

// Mode-check probe (tier2 bundle): standalone:false must refuse
// in standalone mode too, not only in managed.
export default (api: ExtensionApi) => {
  api.registerCommand({
    action: "ext-standalone-false.ping",
    args: api.z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: false, managed: true },
    scopes: { owner: "full", session: "full" },
    handler: () => ({ ran: true }),
  });
};
