import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Config } from "../config.js";
import { TOOL_ANNOTATIONS, TOOL_NAMES } from "../contracts.js";
import { errorSchema, IcloudMailError, toToolError } from "../errors.js";

// Discovery-only scaffold. A replaces these registrations with the four tool
// groups. Never initialize the unfinished mail adapters during discovery.
export function createServer(config: Config): McpServer {
  const server = new McpServer({ name: "icloud-mail-mcp", version: "0.1.0" });
  const outputSchema = z.strictObject({ ok: z.literal(false), error: errorSchema });
  for (const name of TOOL_NAMES) {
    server.registerTool(name, {
      title: name.replaceAll("_", " "),
      description: "Placeholder for offline discovery. Mail operations are unavailable.",
      annotations: TOOL_ANNOTATIONS[name],
      outputSchema,
    }, async () => {
      try {
        config.requireAccount();
        return toToolError(new IcloudMailError("NOT_IMPLEMENTED"));
      } catch (error) {
        return toToolError(error);
      }
    });
  }
  return server;
}
