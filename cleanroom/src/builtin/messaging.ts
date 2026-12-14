import { fail, type Data } from "../common.ts";
import {
  ack,
  findMail,
  read,
  required,
  send,
  type Privileged,
  type PrivilegedHandler,
} from "../domain.ts";
// OJ5 escape hatch (task 1.4): receives today's Context via Privileged; removed in 5.12.
export function messaging(c: Privileged): Data {
  const { cmd } = c,
    a = cmd.args,
    k = cmd.action;
  // service.ts's post-required gate, moved with the bodies.
  required(c);
  switch (k) {
    case "send":
    case "post":
    case "reply":
      return send(c, a);
    case "ack":
      return ack(c, findMail(c));
    case "inbox":
    case "board":
    case "thread":
      return read(c);
    default:
      return fail("unsupported profile");
  }
}
export const handlers: Record<string, PrivilegedHandler> = {
  send: messaging,
  post: messaging,
  reply: messaging,
  ack: messaging,
  inbox: messaging,
  board: messaging,
  thread: messaging,
};
