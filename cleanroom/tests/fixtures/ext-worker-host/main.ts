import type { ExtensionApi } from "../../../src/ext/api.ts";

// Failing fixture (task 5.11): benign code, but the manifest asks
// for the reserved worker host. The loader refuses worker hosts in
// phase 1 and skips the extension without importing the entry.
export default (api: ExtensionApi) => {
  api.registerCommand({
    action: "ext-worker-host.ping",
    args: api.z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    handler: () => ({ ok: true }),
  });
};
