import { createServer } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { start, receive, send } from "../sdk/channel.ts";
const hello = await start(),
  token = randomBytes(32).toString("hex");
let origin = "",
  busy = false;
const server = createServer(async (req, res) => {
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  );
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  function deny(code = 403) {
    res.writeHead(code);
    res.end();
  }
  if (
    req.method !== "GET" ||
    "http://" + req.headers.host !== origin ||
    (req.headers.origin && req.headers.origin !== origin) ||
    req.headers["sec-fetch-site"] === "cross-site"
  )
    return deny();
  const url = URL.parse(req.url ?? "/", origin);
  if (!url) return deny();
  if (url.origin !== origin) return deny();
  if (["/", "/browser.js", "/layout.js"].includes(url.pathname)) {
    res.setHeader(
      "Content-Type",
      url.pathname === "/" ? "text/html; charset=utf-8" : "text/javascript",
    );
    res.end(
      readFileSync(url.pathname === "/" ? "index.html" : url.pathname.slice(1)),
    );
    return;
  }
  if (
    url.pathname !== "/projection" ||
    req.headers.authorization !== "Bearer " + token
  )
    return deny();
  if (busy) return deny(429);
  const args: Record<string, string> = {};
  for (const [k, v] of url.searchParams) {
    if (
      !["peer", "follow", "evidence"].includes(k) ||
      !/^[a-f0-9]{1,64}$/.test(v)
    )
      return deny();
    args[k] = v;
  }
  busy = true;
  try {
    send({ action: "projection", args, op: randomUUID() });
    const r = await receive(),
      d = r["data"];
    if (
      r["code"] !== 0 ||
      !d ||
      typeof d !== "object" ||
      !("generation" in d) ||
      d.generation !== hello["generation"]
    )
      return deny();
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(d));
  } catch {
    deny(503);
  } finally {
    busy = false;
  }
});
server.maxConnections = 12;
server.requestTimeout = 4000;
server.headersTimeout = 4000;
server.listen(0, "127.0.0.1", () => {
  const a = server.address();
  if (!a || typeof a === "string") throw Error();
  origin = "http://127.0.0.1:" + a.port;
  send({ url: origin + "/#" + token });
});
process.stdin.once("end", () => process.exit(0));
