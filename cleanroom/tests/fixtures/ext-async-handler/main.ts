import type { ExtensionApi } from "../../../src/ext/api.ts";

// Failing fixture (task 5.11): the handler result bears a `then`
// key, i.e. it behaves like a promise. The loader wrapper faults any
// thenable result ("handler returned a promise") inside the
// transaction. A real Promise cannot be written here: handler
// results are typed JSON records, and the runtime check is key
// presence, so { then: true } exercises the same refusal.
export default (api: ExtensionApi) => {
  api.registerCommand({
    action: "ext-async-handler.ping",
    args: api.z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    handler: () => ({ then: true }),
  });
};
