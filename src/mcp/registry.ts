import { ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server";
import { TOOL_ANNOTATIONS, TOOL_NAMES, type Logger, type ToolDefinition } from "../contracts.js";
import { IcloudMailError } from "../errors.js";
import { errorResult, resultSchema, successResult } from "./results.js";
import type { Session } from "./session.js";

export function orderedTools(definitions: readonly ToolDefinition[]): ToolDefinition[] {
  const byName = new Map(definitions.map(tool => [tool.name, tool]));
  if (byName.size !== definitions.length) throw new Error("Duplicate mail tool registration");
  if (byName.size !== TOOL_NAMES.length) throw new Error("Incorrect mail tool count");
  return TOOL_NAMES.map(name => {
    const tool = byName.get(name);
    if (!tool) throw new Error(`Missing mail tool ${name}`);
    return tool;
  });
}

export function registerTools(
  server: McpServer, definitions: readonly ToolDefinition[], session: Session, logger: Logger,
) {
  const tools = orderedTools(definitions);
  // SDK 2.5 performs input validation before entering the callback. Replace its
  // unstructured diagnostic (which can quote arguments) at the protocol boundary.
  server.server.use("tools/call", async (request, ctx, next) => {
    const tool = tools.find(item => item.name === request.params?.name);
    if (!tool) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Unknown mail tool");
    const args = request.params?.arguments;
    // Preserve strict-object behavior before the SDK parses arguments as a record.
    if (args && typeof args === "object" && Object.hasOwn(args, "__proto__")) {
      return errorResult(new IcloudMailError("INVALID_ARGUMENT"));
    }
    try {
      const result = await next(request, ctx);
      if (result.isError && !result.structuredContent) {
        return errorResult(new IcloudMailError("INVALID_ARGUMENT"));
      }
      return result;
    } catch {
      // Malformed JSON-RPC parameters remain protocol errors, without SDK details.
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid tool request");
    }
  });

  for (const tool of tools) {
    const { name, title, description, inputSchema } = tool;
    const annotations = TOOL_ANNOTATIONS[name];
    const outputSchema = resultSchema(tool.outputSchema);
    server.registerTool(name, {
      title, description, inputSchema, outputSchema, annotations,
    }, async (input, ctx) => {
      const start = performance.now();
      try {
        const capabilities = server.server.getClientCapabilities();
        const data = await session.run(tool, input, ctx.mcpReq, capabilities);
        const result = successResult(outputSchema, data);
        logger.log({ event: "tool", tool: name, duration_ms: Math.round(performance.now() - start) });
        return result;
      } catch (error) {
        const result = errorResult(error, annotations.readOnlyHint);
        const { code, effect, incident_id } = result.structuredContent.error;
        logger.log({
          event: "tool", tool: name, duration_ms: Math.round(performance.now() - start),
          code, effect, incident_id,
        });
        return result;
      }
    });
  }
}
