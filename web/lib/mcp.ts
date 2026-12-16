import "server-only";
import { createMcpHandler, type McpHttpHandler } from "@modelcontextprotocol/server";
import { buildMcpServer } from "../../src/mcp/server";
import type { McpPrincipal } from "../../src/mcp/oauth";
import { endpoints } from "../../src/mcp/oauth";
import { db } from "./db";
import { baseUrl } from "./oauth";

export const mcpEndpoints = () => endpoints(baseUrl());

const g = globalThis as unknown as { __saifMcp?: McpHttpHandler };

/** One stateless handler per process; each request gets a fresh server bound to the caller's connection. */
export function mcpHandler(): McpHttpHandler {
  if (!g.__saifMcp) {
    g.__saifMcp = createMcpHandler((ctx) => {
      const who = ctx.authInfo?.extra?.principal as McpPrincipal | undefined;
      if (!who) throw new Error("MCP request without a verified principal");
      return buildMcpServer(db(), who);
    }, { legacy: "stateless", maxRequestBodySize: 1_000_000, onerror: (e) => console.error("[mcp]", e.message) });
  }
  return g.__saifMcp;
}

export const noStore = { "Cache-Control": "no-store" };
