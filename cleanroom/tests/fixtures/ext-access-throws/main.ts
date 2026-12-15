import type { ExtensionApi } from "../../../src/ext/api.ts";

// Discovery-safety fixture (tier2#4): the access classifier
// dereferences a required arg field, so classifying it with {}
// args throws. The loader must reject this package at load
// (contained skip) and discovery (describe/status/tools-list)
// must keep working for every other command.
export default (api: ExtensionApi) => {
  api.registerCommand({
    action: "ext-access-throws.boom",
    args: api.z.strictObject({ required: api.z.string() }),
    positional: ["required"],
    access: (a) => {
      const r = a["required"];
      if (typeof r !== "string")
        throw new Error("access classifier requires args.required");
      return r === "x" ? "read" : "write";
    },
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    handler: () => ({ ok: true }),
  });
};
