// One MCP endpoint that forwards to several upstream MCP servers.
import express from "express";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const UPSTREAMS = {
  bhav: process.env.BHAV_URL || "https://mcp.nseindia.in/bhavcopy/cm/mcp",
  mkt: process.env.MKT_URL || "https://mcp.nseindia.in/cmmkt/mcp",
};

async function withClient(key, fn) {
  const client = new Client({ name: "nse-proxy", version: "1.0.0" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(UPSTREAMS[key])));
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
  }
}

function buildServer() {
  const server = new Server({ name: "nse-proxy", version: "1.0.0" }, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const results = await Promise.allSettled(
      Object.keys(UPSTREAMS).map((key) =>
        withClient(key, async (client) => {
          const tools = [];
          let cursor;
          do {
            const page = await client.listTools({ cursor });
            tools.push(...page.tools);
            cursor = page.nextCursor;
          } while (cursor);
          // Prefix names so the two servers can't collide.
          return tools.map((t) => ({ ...t, name: `${key}__${t.name}` }));
        })
      )
    );
    results.forEach((r) => r.status === "rejected" && console.error(r.reason));
    const ok = results.filter((r) => r.status === "fulfilled");
    if (!ok.length) throw new Error("Both upstream servers are unreachable");
    return { tools: ok.flatMap((r) => r.value) };
  });

  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const [key, ...rest] = params.name.split("__");
    if (!Object.hasOwn(UPSTREAMS, key)) throw new Error(`Unknown tool: ${params.name}`);
    return withClient(key, (client) =>
      client.callTool({ name: rest.join("__"), arguments: params.arguments })
    );
  });

  return server;
}

const app = express();
app.use(express.json());
// Set PATH_SECRET so strangers can't guess your URL.
const path = process.env.PATH_SECRET ? `/${process.env.PATH_SECRET}/mcp` : "/mcp";

app.post(path, async (req, res) => {
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => server.close());
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});
app.all(path, (_req, res) => res.sendStatus(405));

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`Listening on port ${port}`));
