import type { ExtensionApi } from "../../../src/ext/api.ts";

// MCP-metadata probe (C1): externals stay off MCP — a def
// carrying mcp metadata is refused at load.
export default (api: ExtensionApi) => {
  api.registerCommand({
    action: "ext-mcp-meta.ping",
    args: api.z.strictObject({}),
    positional: [],
    access: "read",
    modes: { standalone: true, managed: true },
    scopes: { owner: "full", session: "full" },
    mcp: { description: "must never surface as a tool" },
    handler: () => ({ ran: true }),
  });
};
