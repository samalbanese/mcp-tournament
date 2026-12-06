import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ListToolsRequestSchema, type ListToolsResult, type Tool } from '@modelcontextprotocol/sdk/types.js';

/**
 * Makes tools/list publish every tool schema without a `$schema` keyword, so clients read it
 * as JSON Schema 2020-12 (the MCP default dialect).
 *
 * The SDK (1.x) turns our zod shapes into JSON Schema with zod-to-json-schema, whose default
 * target stamps the root with `"$schema": "http://json-schema.org/draft-07/schema#"`. Clients
 * that validate with a 2020-12-only engine reject a tool that declares any other dialect, so
 * the tool fails before it ever runs. The keywords the converter emits mean the same thing in
 * both dialects (tests/unit/mcp-schema-dialect.test.ts compiles them under 2020-12), so only
 * the declaration has to go.
 *
 * McpServer installs its tools/list handler on the first registerTool call, so this must run
 * before any tool is registered.
 */
export function publishToolSchemasAsDefaultDialect(server: McpServer): void {
  const inner = server.server;
  const setRequestHandler = inner.setRequestHandler.bind(inner);
  type Handler = Parameters<typeof setRequestHandler>[1];

  inner.setRequestHandler = ((requestSchema: typeof ListToolsRequestSchema, handler: Handler) => {
    if (requestSchema !== ListToolsRequestSchema) return setRequestHandler(requestSchema, handler);
    return setRequestHandler(requestSchema, async (request, extra) => {
      const result = (await handler(request, extra)) as ListToolsResult;
      return { ...result, tools: result.tools.map(withoutDialect) };
    });
  }) as typeof inner.setRequestHandler;
}

function withoutDialect(tool: Tool): Tool {
  const { $schema: _inputDialect, ...inputSchema } = tool.inputSchema as Tool['inputSchema'] & { $schema?: unknown };
  const listed: Tool = { ...tool, inputSchema };
  if (tool.outputSchema) {
    const { $schema: _outputDialect, ...outputSchema } = tool.outputSchema as NonNullable<Tool['outputSchema']> & {
      $schema?: unknown;
    };
    listed.outputSchema = outputSchema;
  }
  return listed;
}
