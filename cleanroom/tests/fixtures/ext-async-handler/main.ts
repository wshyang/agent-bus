import type { ExtensionApi } from "../../../src/ext/api.ts";

// Failing fixture (tasks 5.11 + sol-HIGH async-fault containment):
// a REAL async handler. The loader wrapper must refuse the
// thenable result inside the transaction ("handler returned a
// promise"), OBSERVE the rejection (an orphaned rejected Promise
// kills the managed writer), and close the op context on return
// so the delayed retained-callback mail.send below can neither
// take effect nor leak into a later command. The callback swallows
// its own refusal; the observable contract is: no leak mail, the
// worker stays up, and the next command succeeds.
export default (api: ExtensionApi) => {
  api.registerCommand({
    action: "ext-async-handler.ping",
    args: api.z.strictObject({}),
    positional: [],
    access: "write",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    handler: async (ctx) => {
      setTimeout(() => {
        try {
          ctx.mail?.send({ to: "pi:b", body: "retained-callback leak" });
        } catch {
          // Closed-context refusal: the expected post-fix outcome.
        }
      }, 10);
      throw new Error("fixture async boom");
    },
  });
};
