import type { ExtensionApi } from "../../../src/ext/api.ts";

// Failing fixture (task 5.11): benign code, but the manifest pins
// apiVersion 2 while the kernel implements 1. The loader must skip
// it at the manifest check without importing the entry.
export default (api: ExtensionApi) => {
  api.registerCommand({
    action: "ext-bad-version.ping",
    args: api.z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    handler: () => ({ ok: true }),
  });
};
