import type { CommandContext, ExtensionApi } from "../../../src/ext/api.ts";

// ext-hello: the task-5.11 happy-path external fixture. Exercises
// own-state write/read and mail send/read through the published
// ExtensionApi only, in both modes.
export default (api: ExtensionApi) => {
  api.registerCommand({
    action: "ext-hello.note",
    args: api.z.strictObject({ text: api.z.string().min(1) }),
    positional: ["text"],
    access: "write",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    handler: (ctx: CommandContext, args: { text: string }) => {
      if (!ctx.own) ctx.fail("state.own not granted");
      ctx.own.set({ text: args.text });
      return { saved: true };
    },
  });
  api.registerCommand({
    action: "ext-hello.read",
    args: api.z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    handler: (ctx: CommandContext) => {
      if (!ctx.own) ctx.fail("state.own not granted");
      return { note: api.z.json().parse(ctx.own.get() ?? null) };
    },
  });
  api.registerCommand({
    action: "ext-hello.send",
    args: api.z.strictObject({
      to: api.z.string().min(1),
      body: api.z.string().min(1),
    }),
    positional: ["to", "body"],
    access: "write",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    handler: (ctx: CommandContext, args: { to: string; body: string }) => {
      if (!ctx.mail) ctx.fail("mail not granted");
      const out = ctx.mail.send({ to: args.to, body: args.body });
      return {
        id: out.id,
        recipients: out.recipients,
        thread: out.thread,
      };
    },
  });
  api.registerCommand({
    action: "ext-hello.inbox",
    args: api.z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    handler: (ctx: CommandContext) => {
      if (!ctx.mail) ctx.fail("mail not granted");
      return {
        mail: ctx.mail.find({ limit: 10 }).map((m) => ({
          from: m.from,
          body: m.body,
        })),
      };
    },
  });
};
