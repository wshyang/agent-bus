import type { ExtensionApi } from "../../../src/ext/api.ts";

// Failing fixture (task 5.11): thenable-shape result (NOT a real
// Promise or async handler). The handler returns a plain object
// bearing a `then` key; the loader wrapper faults any thenable
// result ("handler returned a promise") inside the transaction.
// A real Promise cannot be written here: handler results are
// typed JSON records, and the runtime check is key presence
// (src/ext/load.ts duck-types `"then" in r`), so { then: true }
// exercises the same refusal branch a Promise would.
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
