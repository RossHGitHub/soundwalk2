#!/usr/bin/env node
// Soundwalk MCP server (stdio). Lets Claude manage gigs, availability, money,
// songs and set lists through the site's existing /api endpoints.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { clientFromEnv } from "../api/_mcp/apiClient.js";
import { registerTools } from "../api/_mcp/tools.js";

const server = new McpServer(
  { name: "soundwalk", version: "0.1.0" },
  {
    instructions:
      "Tools for the Soundwalk band admin (Ross, Keith, Barry; UK, Europe/London time). " +
      "Dates are UK dates as YYYY-MM-DD and money is GBP. Check availability before booking. " +
      "create_gig and cancel_gig notify the whole band, so confirm details with the user first.",
  },
);

registerTools(server, clientFromEnv());

await server.connect(new StdioServerTransport());
console.error("Soundwalk MCP server running on stdio");
