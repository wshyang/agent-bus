import type { ExtensionApi } from "../../../src/ext/api.ts";

// Failing fixture (task 5.11): benign code and a valid manifest, but
// the fixture is only ever placed in a project-local directory. The
// loader discovers externals solely under the operator home
// ($AGENT_BUS_TS_HOME/extensions), so a project-local copy is never
// staged or loaded.
export default (api: ExtensionApi) => {
  api.registerCommand({
    action: "ext-project-local.ping",
    args: api.z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    handler: () => ({ ok: true }),
  });
};
