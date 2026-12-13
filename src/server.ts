import { loadConfig } from "./config.js";
import { createLogger } from "./logger.js";
import { createServer } from "./mcp/server.js";
import { MailStdioTransport } from "./mcp/stdio.js";

export async function main(): Promise<void> {
  const logger = createLogger();
  const server = createServer(loadConfig(), logger);
  const transport = new MailStdioTransport();
  // The transport closes on either stdin end or close. Signals take the same
  // path so cancellation and cleanup happen once, even if both arrive together.
  const closed = new Promise<void>(resolve => { transport.onclose = resolve; });
  const stop = () => { void transport.close(); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    await server.connect(transport);
    logger.log({ event: "startup" });
    await closed;
  } finally {
    await server.close();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}
