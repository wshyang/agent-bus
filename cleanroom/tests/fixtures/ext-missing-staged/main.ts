import type { ExtensionApi } from "../../../src/ext/api.ts";

// Failing fixture (task 5.11): benign code and a valid manifest,
// but settings pin this extension by name@digest while NO staged
// copy exists under the operator home. The loader must skip it as
// missing or unsafe and report it; nothing from it runs. (The
// project-local-directory clause is ext-project-local.)
export default (api: ExtensionApi) => {
  api.registerCommand({
    action: "ext-missing-staged.ping",
    args: api.z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    handler: () => ({ ok: true }),
  });
};
