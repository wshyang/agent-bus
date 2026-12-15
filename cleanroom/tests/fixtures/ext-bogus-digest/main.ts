import type { ExtensionApi } from "../../../src/ext/api.ts";

// Failing fixture (task 5.11): benign code, but the manifest file
// digest is bogus (all zeros) from birth and never matched these
// bytes. The loader must skip it on digest mismatch; the front door
// likewise refuses to stage it. The enable->mutate->reload
// provenance clause is covered separately in ext-fixtures.test.ts.
export default (api: ExtensionApi) => {
  api.registerCommand({
    action: "ext-bogus-digest.ping",
    args: api.z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    handler: () => ({ ok: true }),
  });
};
