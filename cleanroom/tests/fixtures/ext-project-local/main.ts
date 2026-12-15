import type { ExtensionApi } from "../../../src/ext/api.ts";

// Failing fixture (task 5.11): benign code and a valid manifest, but
// the fixture is only ever placed in a project-local directory and
// is NEVER settings-pinned or staged in the operator home. The
// loader discovers externals solely under the operator home
// ($AGENT_BUS_TS_HOME/extensions), so a project-local copy is
// simply absent from the load report. (The settings-pinned-but-
// not-staged case is ext-missing-staged.)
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
