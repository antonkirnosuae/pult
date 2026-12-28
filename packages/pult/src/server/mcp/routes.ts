import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { redactSecrets } from "../logger.js";
import { authenticateMcpRequest, extractBearerToken, McpRateLimiter } from "./auth.js";
import { createPultMcpServer } from "./server.js";

function scrubError(error: unknown, secrets: readonly string[]): Error {
  const source = error instanceof Error ? error : new Error(String(error));
  const scrubbed = new Error(redactSecrets(source.message, secrets));
  scrubbed.name = redactSecrets(source.name, secrets);
  if (source.stack !== undefined) scrubbed.stack = redactSecrets(source.stack, secrets);
  return scrubbed;
}

function headerToken(request: FastifyRequest): string | null {
  const extracted = extractBearerToken(request.headers);
  return extracted.ok ? extracted.token : null;
}

export const mcpPlugin: FastifyPluginAsync = async (mcp) => {
  const rateLimiter = new McpRateLimiter();
  mcp.addHook("onClose", async () => {
    rateLimiter.clear();
  });

  function authenticate(request: FastifyRequest, reply: FastifyReply) {
    const token = headerToken(request);
    let auth;
    try {
      auth = authenticateMcpRequest(mcp.pultHub, request.headers, mcp.pultNow());
    } catch (error) {
      request.log.error(
        { err: scrubError(error, token ? [token] : []) },
        "Пульт: ошибка проверки ключа MCP",
      );
      return { ok: false as const, response: reply.code(503).send({ error: "mcp_unavailable" }) };
    }
    if (!auth.ok) {
      return { ok: false as const, response: reply.code(401).header("WWW-Authenticate", "Bearer").send({ error: "unauthorized" }) };
    }
    let db;
    try {
      db = mcp.pultSpaces.open(auth.person.spaceId);
      if (!db.ping()) throw new Error("пространство недоступно");
    } catch (error) {
      request.log.error(
        { err: scrubError(error, token ? [token] : []) },
        "Пульт: не удалось открыть пространство MCP",
      );
      return { ok: false as const, response: reply.code(503).send({ error: "space_unavailable" }) };
    }
    return { ok: true as const, auth, db };
  }

  mcp.post("/mcp", async (request, reply) => {
    const checked = authenticate(request, reply);
    if (!checked.ok) return checked.response;
    const token = headerToken(request);
    const secrets = token ? [token] : [];
    try {
      // MCP-протокол не кэшируется прокси/CDN. Заголовок ставим до транспорта:
      // он пишет в reply.raw напрямую.
      reply.raw.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      const server = createPultMcpServer({
        hub: mcp.pultHub,
        db: checked.db,
        person: checked.auth.person,
        isOwner: checked.auth.person.sub === mcp.pultConfig.ownerSub,
        key: checked.auth.key,
        now: mcp.pultNow,
        outages: mcp.pultAlerts.outages,
        publicUrl: mcp.pultConfig.publicUrl,
        rateLimiter,
      });
      const transport = new StreamableHTTPServerTransport({
        enableJsonResponse: true,
      });
      await server.connect(transport);
      // @hono/node-server (транзитивно из SDK) вешает drain-таймер, который
      // дёргает socket.destroySoon(); у MockSocket из light-my-request его нет.
      const sock = request.raw.socket as { destroySoon?: () => void } | undefined;
      if (sock && typeof sock.destroySoon !== "function") sock.destroySoon = () => {};
      try {
        await transport.handleRequest(request.raw, reply.raw, request.body);
      } finally {
        await transport.close().catch(() => {});
        await server.close().catch(() => {});
      }
    } catch (error) {
      request.log.error({ err: scrubError(error, secrets) }, "Пульт: ошибка MCP");
      if (!reply.raw.headersSent && !reply.sent) {
        return reply.code(500).send({ error: "mcp_error" });
      }
      if (!reply.raw.writableEnded) reply.raw.end();
    }
    return reply;
  });

  // Отдельный SSE-поток GET в stateless-режиме не нужен: по спеке клиент
  // принимает 405 как «сервер не держит GET-поток».
  mcp.get("/mcp", async (request, reply) => {
    const checked = authenticate(request, reply);
    if (!checked.ok) return checked.response;
    return reply
      .code(405)
      .header("Allow", "POST")
      .send({ error: "method_not_allowed", message: "Используйте POST /mcp" });
  });
};
