import { ProtocolErrorCode } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

/** Keep the SDK's framing and lifecycle, with strict correlation for form replies. */
export class MailStdioTransport extends StdioServerTransport {
  override start() {
    const receive = this.onmessage;
    this.onmessage = message => {
      if ("method" in message) return receive?.(message);
      // SDK 2.5 issues numeric request IDs but coerces response IDs via Number().
      // A string ID must never resolve an outstanding numeric request.
      if (typeof message.id !== "number") return;
      if ("result" in message && message.result.action === "accept") {
        const content = message.result.content;
        // Check before the SDK's Zod record parser can discard keys such as
        // __proto__. The gateway checks the exact field name and boolean value.
        if (!content || typeof content !== "object" || Array.isArray(content) ||
            Object.keys(content).length !== 1) {
          return receive?.({
            jsonrpc: "2.0", id: message.id,
            error: { code: ProtocolErrorCode.InvalidParams, message: "Invalid form response" },
          });
        }
      }
      receive?.(message);
    };
    return super.start();
  }
}
