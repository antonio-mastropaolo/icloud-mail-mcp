import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { loadConfig, publicConfig } from "./config.js";
import { createServer } from "./mcp/server.js";

const server = createServer(publicConfig(loadConfig()));
await server.connect(new StdioServerTransport());
