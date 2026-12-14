import type { ExtensionApi } from "../../../src/ext/api.ts";

// Failing fixture (task 5.11): benign code, but the manifest file
// digest does not match these bytes. The loader must skip it on
// digest mismatch; the front door likewise refuses to stage it.
export default (api: ExtensionApi) => {
  api.registerCommand({
    action: "ext-digest-mismatch.ping",
    args: api.z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    handler: () => ({ ok: true }),
  });
};
