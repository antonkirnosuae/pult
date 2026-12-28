import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { rateLimitMessage } from "./auth.js";
import { callPultTool, listedTools, PULT_MCP_INSTRUCTIONS, type PultToolContext } from "./tools.js";

export function createPultMcpServer(ctx: PultToolContext): Server {
  const server = new Server(
    { name: "pult", version: "1.0.0" },
    {
      capabilities: { tools: {} },
      instructions: PULT_MCP_INSTRUCTIONS,
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, () => {
    const rate = ctx.rateLimiter.take(ctx.key.id, ctx.now().getTime());
    if (!rate.ok) throw new Error(rateLimitMessage(rate.retryAfterSeconds));
    return { tools: listedTools(ctx.key.access) };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    callPultTool(request.params.name, request.params.arguments, ctx),
  );

  return server;
}
