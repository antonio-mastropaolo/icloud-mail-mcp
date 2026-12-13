import type { ToolContext, ToolDefinition, ToolName } from "../../src/contracts.js";

// Exercise both boundaries, including Zod defaults and the public projection.
// The heterogeneous tool arrays erase the individual result types.
export async function invoke<T>(
  tools: ToolDefinition[], ctx: ToolContext, name: ToolName, args: object,
): Promise<T> {
  const tool = tools.find(tool => tool.name === name);
  if (!tool) throw new Error(`Missing tool ${name}`);
  const data = await tool.handler(tool.inputSchema.parse(args), ctx);
  return tool.outputSchema.parse(data) as T;
}
