import type { ExtensionApi } from "../../../src/ext/api.ts";

// Failing fixture (task 5.11): the factory throws after registering.
// The loader must skip the whole extension and drop its staged
// registrations; the kernel and builtins still load.
export default (api: ExtensionApi) => {
  api.registerCommand({
    action: "ext-factory-throw.ping",
    args: api.z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    handler: () => ({ ok: true }),
  });
  throw new Error("factory boom fixture");
};
