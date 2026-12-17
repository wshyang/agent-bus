import { guard, type Decoder } from "../sdk/safe.ts";

// Command Code v1 is messaging/liveness only: it has no approved content,
// transcript, metadata or headless source, so the one-shot hook path
// (status/inbox/ack/heartbeat) never decodes records. This stub satisfies
// the host() SDK factory contract and yields no events. Content, sample,
// metadata and native-bridge modes are unreachable for cmd: the package
// manifest carries no demand/publish/signal grants, there is no cmd content
// profile, and `ext bridge` is gated on the rollout host set (which cmd does
// not join until a real host Mod + canary evidence lands).
export function cmd(_session: string): Decoder {
  return guard(() => []);
}
export const decoder = cmd;
