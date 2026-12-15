import type { ExtensionApi } from "../../../src/ext/api.ts";

// Failing fixture (task 5.11): loads fine, but the handler throws on
// every invocation. The invoke must fault and store nothing.
// Slice A additions: ctx.fail with out-of-wire-range codes
// (99999 / negative) must normalize to a valid refusal reply
// without killing the managed daemon.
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
  api.registerCommand({
    action: "ext-handler-throw.failbig",
    args: api.z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    handler: (ctx) => ctx.fail("range boom", 99999),
  });
  api.registerCommand({
    action: "ext-handler-throw.failneg",
    args: api.z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    handler: (ctx) => ctx.fail("range boom", -3),
  });
};
