import { createInterface } from "node:readline";
export function object(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === "object" && !Array.isArray(x);
}
export function send(x: unknown) {
  const line = JSON.stringify(x);
  if (Buffer.byteLength(line) > 65536) throw Error("oversize");
  process.stdout.write(line + "\n");
}
const input = createInterface({ input: process.stdin, crlfDelay: Infinity })[
  Symbol.asyncIterator
]();
export async function receive() {
  const line = (await input.next()).value;
  if (typeof line !== "string" || Buffer.byteLength(line) > 220000)
    throw Error("invalid");
  const x: unknown = JSON.parse(line);
  if (!object(x)) throw Error("invalid");
  return x;
}
export async function start() {
  const h = await receive();
  if (
    h["v"] !== 1 ||
    typeof h["nonce"] !== "string" ||
    typeof h["generation"] !== "string" ||
    typeof h["digest"] !== "string"
  )
    throw Error();
  send(h);
  return h;
}
