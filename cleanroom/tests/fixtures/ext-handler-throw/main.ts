import type { ExtensionApi } from "../../../src/ext/api.ts";

// Failing fixture (task 5.11): loads fine, but the handler throws on
// every invocation. The invoke must fault and store nothing.
export default (api: ExtensionApi) => {
  api.registerCommand({
    action: "ext-handler-throw.boom",
    args: api.z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    handler: () => {
      throw new Error("handler boom fixture");
    },
  });
};
