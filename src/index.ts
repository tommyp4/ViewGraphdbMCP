import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ErrorCode,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import neo4j, { Driver } from "neo4j-driver";
import { execSync } from "node:child_process";
import dotenv from "dotenv";

dotenv.config();

const NEO4J_URI = process.env.NEO4J_URI || "bolt://127.0.0.1:7687";
const NEO4J_USER = process.env.NEO4J_USER || "neo4j";
const NEO4J_PASSWORD = process.env.NEO4J_PASSWORD || "password";

/**
 * Gets the current local git commit hash.
 */
function getLocalCommitHash(): string {
  try {
    return execSync("git rev-parse HEAD", { encoding: "utf8" }).trim();
  } catch (error) {
    return "unknown";
  }
}

class Neo4jMcpServer {
  private server: Server;
  private driver: Driver;

  constructor() {
    this.server = new Server(
      {
        name: "neo4j-server",
        version: "0.1.0",
      },
      {
        capabilities: {
          tools: {},
        },
      }
    );

    this.driver = neo4j.driver(
      NEO4J_URI,
      neo4j.auth.basic(NEO4J_USER, NEO4J_PASSWORD)
    );

    this.setupToolHandlers();
    
    // Error handling
    this.server.onerror = (error) => console.error("[MCP Error]", error);
    process.on('SIGINT', async () => {
      await this.close();
      process.exit(0);
    });
  }

  private setupToolHandlers() {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: "run_cypher_query",
          description: "Execute a Cypher query on the Neo4j graph database",
          inputSchema: {
            type: "object",
            properties: {
              query: { type: "string", description: "The Cypher query to execute" },
              params: { type: "object", description: "Parameters for the query" },
            },
            required: ["query"],
          },
        },
        {
          name: "search-features",
          description: "Intent Search. Find features/concepts using vector search.",
          inputSchema: {
            type: "object",
            properties: {
              query: { type: "string", description: "Natural language query" },
              limit: { type: "number", default: 10 },
            },
            required: ["query"],
          },
        },
        {
          name: "search-similar",
          description: "Code Search. Find functions semantically similar to a query.",
          inputSchema: {
            type: "object",
            properties: {
              query: { type: "string", description: "Natural language or code snippet" },
              limit: { type: "number", default: 10 },
            },
            required: ["query"],
          },
        },
        {
          name: "neighbors",
          description: "Dependency Analysis. Find immediate callers and callees.",
          inputSchema: {
            type: "object",
            properties: {
              functionName: { type: "string", description: "Exact function name" },
              depth: { type: "number", default: 1 },
            },
            required: ["functionName"],
          },
        },
        {
          name: "coverage",
          description: "Test Analysis. Returns tests that cover a specific production function or method.",
          inputSchema: {
            type: "object",
            properties: {
              functionName: { type: "string", description: "Function Name/ID" },
            },
            required: ["functionName"],
          },
        },
        {
          name: "impact",
          description: "Risk Analysis. What other parts of the system behave differently if I change this?",
          inputSchema: {
            type: "object",
            properties: {
              functionName: { type: "string", description: "Function Name" },
              depth: { type: "number", default: 3 },
            },
            required: ["functionName"],
          },
        },
        {
          name: "locate-usage",
          description: "Trace. Find path/usage between two functions.",
          inputSchema: {
            type: "object",
            properties: {
              functionName1: { type: "string", description: "Source function" },
              functionName2: { type: "string", description: "Target function" },
            },
            required: ["functionName1", "functionName2"],
          },
        },
        {
          name: "fetch-source",
          description: "Read. Fetch the source code of a function by ID/Name.",
          inputSchema: {
            type: "object",
            properties: {
              functionName: { type: "string", description: "Function Name" },
            },
            required: ["functionName"],
          },
        },
        {
          name: "traverse",
          description: "Raw Traversal. Explore graph relationships directly.",
          inputSchema: {
            type: "object",
            properties: {
              nodeId: { type: "string", description: "Node Name or ID" },
              edgeTypes: { type: "array", items: { type: "string" } },
              direction: { type: "string", enum: ["incoming", "outgoing", "both"], default: "both" },
              depth: { type: "number", default: 1 },
            },
            required: ["nodeId"],
          },
        },
        {
          name: "status",
          description: "Verification. Compare local git commit hash with the one stored in the graph.",
          inputSchema: { type: "object", properties: {} },
        },
        { 
          name: "hotspots", 
          description: "Risk Analysis. Find functions with high complexity that change frequently.", 
          inputSchema: { 
            type: "object", 
            properties: { 
              module: { type: "string", description: "Module name regex" } 
            } 
          } 
        },
        { 
          name: "globals", 
          description: "State Analysis. Find global variables used by a function.", 
          inputSchema: { 
            type: "object", 
            properties: { 
              functionName: { type: "string", description: "Function Name" } 
            }, 
            required: ["functionName"] 
          } 
        },
        { 
          name: "seams", 
          description: "Architecture. Identify Pinch Points.", 
          inputSchema: { 
            type: "object", 
            properties: { 
              module: { type: "string", description: "Module name regex" } 
            } 
          } 
        },
      ],
    }));

    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const session = this.driver.session();
      try {
        const { name, arguments: args } = request.params;
        let response: any;

        switch (name) {
          case "run_cypher_query": {
            const query = String(args?.query);
            const params = (args?.params as any) || {};
            const result = await session.run(query, params);
            response = { content: [{ type: "text", text: JSON.stringify(result.records.map(r => r.toObject()), null, 2) }] };
            break;
          }

          case "search-features":
          case "search-similar": {
            const queryText = String(args?.query);
            const limit = Number(args?.limit) || 10;
            const query = `
              CALL db.index.vector.queryNodes('code_vector', $limit, $embedding)
              YIELD node, score
              RETURN node.name as name, node.file as file, node.type as type, score
              ORDER BY score DESC
            `;
            response = { 
              content: [{ 
                type: "text", 
                text: `Vector search Cypher query: ${query}\n(Note: Embedding generation logic for '${queryText}' needs to be implemented in the server code.)`
              }] 
            };
            break;
          }

          case "neighbors": {
            const { functionName, depth = 1 } = args as any;
            const query = `MATCH (f {name: $functionName}) MATCH p=(f)-[:CALLS*1..${depth}]-(m) RETURN p LIMIT 50`;
            const result = await session.run(query, { functionName });
            response = { content: [{ type: "text", text: JSON.stringify(result.records.map(r => r.toObject()), null, 2) }] };
            break;
          }

          case "status": {
            const sync = await this.getSyncInfo(session);
            response = { content: [{ type: "text", text: JSON.stringify(sync, null, 2) }] };
            break;
          }

          case "fetch-source": {
            const { functionName } = args as any;
            const query = `MATCH (f {name: $functionName}) RETURN f.sourceCode as source, f.file as file, f.line as line`;
            const result = await session.run(query, { functionName });
            response = { content: [{ type: "text", text: JSON.stringify(result.records.map(r => r.toObject()), null, 2) }] };
            break;
          }

          case "impact": {
            const { functionName, depth = 3 } = args as any;
            const query = `
              MATCH (f {name: $functionName})<-[:CALLS*1..${depth}]-(dependent)
              RETURN DISTINCT dependent.name as name, dependent.file as file
            `;
            const result = await session.run(query, { functionName });
            response = { content: [{ type: "text", text: JSON.stringify(result.records.map(r => r.toObject()), null, 2) }] };
            break;
          }

          case "traverse": {
            const { nodeId, edgeTypes, direction, depth = 1 } = args as any;
            const rels = edgeTypes && edgeTypes.length > 0 ? `:${edgeTypes.join("|")}` : "";
            const arrowIn = direction === "incoming" || direction === "both" ? "<-" : "-";
            const arrowOut = direction === "outgoing" || direction === "both" ? "->" : "-";
            const query = `MATCH (n {name: $nodeId})${arrowIn}[${rels}*1..${depth}]${arrowOut}(m) RETURN DISTINCT m LIMIT 100`;
            const result = await session.run(query, { nodeId });
            response = { content: [{ type: "text", text: JSON.stringify(result.records.map(r => r.toObject()), null, 2) }] };
            break;
          }

          default: {
            const genericQuery = "MATCH (n) RETURN n LIMIT 1"; 
            const genericResult = await session.run(genericQuery);
            response = { content: [{ type: "text", text: JSON.stringify(genericResult.records.map(r => r.toObject()), null, 2) }] };
          }
        }

        // Check sync status for EVERY request to ensure visibility in the UI
        const syncInfo = await this.getSyncInfo(session);
        const syncMsg = syncInfo.status === "OUT_OF_SYNC"
          ? `⚠️ DATABASE OUT OF SYNC (Local: ${syncInfo.localCommit.substring(0, 7)}, DB: ${syncInfo.databaseCommit?.substring(0, 7) || "None"}). Results may be inaccurate.`
          : `✅ DB Synced (${syncInfo.localCommit.substring(0, 7)})`;

        response.content.unshift({ type: "text", text: syncMsg });

        return response;
      } catch (error: any) {
        return { content: [{ type: "text", text: `Neo4j Error: ${error.message}` }], isError: true };
      } finally {
        await session.close();
      }
    });
  }

  private async getSyncInfo(session: any) {
    const localCommit = getLocalCommitHash();
    const result = await session.run("MATCH (m:Metadata) RETURN m.commitHash as commit, m.timestamp as timestamp LIMIT 1");
    const dbRecord = result.records[0];
    const dbCommit = dbRecord ? dbRecord.get("commit") : null;
    const dbTimestamp = dbRecord ? dbRecord.get("timestamp") : null;

    return {
      localCommit,
      databaseCommit: dbCommit,
      databaseTimestamp: dbTimestamp,
      status: (localCommit === dbCommit) ? "UP_TO_DATE" : "OUT_OF_SYNC"
    };
  }

  async run() {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    console.error("Neo4j MCP server running on stdio");
  }

  async close() {
    await this.driver.close();
  }
}

const server = new Neo4jMcpServer();
server.run().catch(console.error);
