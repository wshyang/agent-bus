import { check, fail, id, name, command, type Command } from "./common.ts";
export const forms: Record<string, string> = {
  register: "session pid project role vendor alias nested tokenHash",
  rotate: "session project tokenHash",
  revoke: "session project",
  "grant.view": "project tokenHash package",
  "grant.adapter": "session project tokenHash package",
  whoami: "",
  heartbeat: "state",
  deregister: "",
  "quota.pause": "",
  "quota.resume": "",
  listen: "state",
  peers: "",
  status: "",
  monitor: "",
  watch: "",
  archive: "",
  escalations: "",
  send: "to body subject priority kind allow-offline artifact proof",
  reply: "id body kind subject priority artifact",
  post: "body subject kind priority artifact",
  inbox: "auto-ack offset limit",
  board: "offset limit dump-frame tui",
  thread: "id offset limit",
  ack: "id",
  claim: "",
  "release-claim": "id",
  fanout: "body",
  cancel: "id",
  "block.add": "sender",
  "block.remove": "sender",
  "block.list": "",
  "allowlist.set": "sender",
  "allowlist.add": "sender",
  "allowlist.remove": "sender",
  "allowlist.off": "",
  "allowlist.list": "",
  "trust.add": "sender",
  "trust.deny": "sender",
  "trust.revoke": "sender",
  "trust.project": "state project",
  "trust.list": "",
  "attest.mint": "target fingerprint proofHash",
  "stage-artifact": "body",
  "context.create": "body",
  "context.show": "id",
  "context.list": "",
  "leader.status": "",
  "leader.claim": "epoch",
  "leader.transfer": "to epoch",
  "leader.release": "epoch",
  "leader.checkpoint": "body epoch",
  "lease.acquire": "resource",
  "lease.renew": "resource",
  "lease.release": "resource",
  "lease.check": "resource",
  "lease.list": "",
  "swarm.init": "id epoch request verifier",
  "swarm.status": "",
  "swarm.close": "epoch",
  "tasks.add": "id title depends-on epoch",
  "tasks.list": "",
  "tasks.update": "id epoch depends-on state revision",
  "tasks.verify": "id verdict revision project",
  "usage.report": "spawn fresh cacheRead cacheWrite output cost",
  "usage.summary": "",
  "model.set": "session model project",
  "model.applied": "generation",
  "model.failed": "generation",
  "model.cleared": "generation",
  recover: "id",
  prune: "id",
  projection: "peer evidence follow",
  signal: "seq",
  observe: "session project state",
  content: "session project state source",
  publish: "body",
  demand: "",
  "view.revoke": "project",
};
export const reads = new Set(
  "status whoami peers monitor watch archive escalations inbox board thread block.list allowlist.list trust.list context.show context.list leader.status lease.list lease.check swarm.status tasks.list usage.summary recover projection demand signal publish".split(
    " ",
  ),
);
export function validate(cmd: Command) {
  const { action, args } = cmd;
  check(
    Object.hasOwn(forms, action),
    "unsupported operation or disabled profile",
  );
  const valid = forms[action]?.split(" ") ?? [];
  for (const [k, v] of Object.entries(args)) {
    check(valid.includes(k) && v, "unsupported or missing option " + k);
    if (["allow-offline", "auto-ack", "nested", "tui"].includes(k))
      check(v === "true", "invalid boolean");
  }
  return cmd;
}
export function parse(argv: string[]) {
  const opts: Record<string, string> = {},
    pos: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i] ?? "";
    if (x === "--") {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (!x.startsWith("--")) {
      pos.push(x);
      continue;
    }
    const [k = "", ...rest] = x.slice(2).split("=");
    name.parse(k);
    check(!Object.hasOwn(opts, k), "duplicate option");
    const flag = [
      "json",
      "nested",
      "tui",
      "auto-ack",
      "allow-offline",
    ].includes(k);
    const v = rest.length ? rest.join("=") : flag ? "true" : argv[++i];
    check(v && (!flag || v === "true"), "missing option");
    opts[k] = v;
  }
  function take(k: string) {
    const v = opts[k];
    delete opts[k];
    return v;
  }
  const root = take("root"),
    file = take("profile"),
    out = take("out"),
    op = take("op") ?? id();
  take("json");
  let action = pos.shift() ?? fail("command required");
  if (
    [
      "quota",
      "block",
      "allowlist",
      "trust",
      "attest",
      "context",
      "leader",
      "lease",
      "swarm",
      "tasks",
      "model",
      "usage",
      "grant",
      "daemon",
      "view",
    ].includes(action)
  )
    action += "." + (pos.shift() ?? fail("subcommand required"));
  if (action === "wait") opts["timeout"] ??= "30";
  const local: Record<string, string> = {
    init: "mode",
    repair: "",
    "daemon.start": "",
    "daemon.status": "",
    mcp: "",
    wait: "timeout parent",
  };
  const fields =
    (Object.hasOwn(local, action)
      ? local[action]
      : Object.hasOwn(forms, action)
        ? forms[action]
        : fail("unsupported operation or disabled profile")
    )?.split(" ") ?? [];
  for (const v of pos) {
    const field = fields.find((k) => k && !Object.hasOwn(opts, k));
    check(field, "unexpected argument");
    opts[field] = v;
  }
  for (const k of Object.keys(opts))
    check(
      fields.includes(k) && !["tokenHash", "proofHash"].includes(k),
      "unsupported flag " + k,
    );
  return { root, file, out, cmd: command.parse({ action, op, args: opts }) };
}
