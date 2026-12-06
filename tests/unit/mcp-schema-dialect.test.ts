import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer } from '../../src/mcp/server.js';

// Current MCP clients validate tool output with a JSON Schema 2020-12 engine. A schema with no
// `$schema` is read as 2020-12 (the MCP default dialect); any other declared dialect makes the
// client reject the tool before it runs, e.g.
//   Tool 'tournament_options' has an invalid outputSchema: JSON Schema declares an unsupported
//   dialect ("$schema": "http://json-schema.org/draft-07/schema#"). The default validator
//   supports JSON Schema 2020-12 only; ...

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_ROOT = path.join(__dirname, '..', 'fixtures', 'mcp-results');
const FIXTURE_RUN_ID = 'run-2026-07-15-093000';

const DRAFT_2020_12_URIS = new Set([
  'https://json-schema.org/draft/2020-12/schema',
  'http://json-schema.org/draft/2020-12/schema',
]);

type JsonSchema = Record<string, unknown>;

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;

/** The engine current clients build by default: Ajv 2020-12 plus ajv-formats. */
function clientValidator(): Ajv2020 {
  const ajv = new Ajv2020({ strict: false, validateFormats: true, allErrors: true });
  addFormats(ajv);
  return ajv;
}

/** Mirrors the client-side dialect gate that runs before a tool's outputSchema is compiled. */
function declaredDialectProblem(schema: JsonSchema): string | undefined {
  if (!('$schema' in schema) || typeof schema.$schema !== 'string') return undefined;
  const declared = schema.$schema.replace(/#$/, '');
  return DRAFT_2020_12_URIS.has(declared) ? undefined : `declares "$schema": "${schema.$schema}"`;
}

async function connectedClient(): Promise<{ client: Client; close: () => Promise<void> }> {
  const server = createServer({ resultsRoot: FIXTURE_ROOT });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe('MCP tool schemas use the JSON Schema 2020-12 dialect', () => {
  let client: Client;
  let close: () => Promise<void>;

  beforeEach(async () => {
    ({ client, close } = await connectedClient());
  });

  afterEach(async () => {
    await close();
  });

  it('no tool outputSchema or inputSchema declares a dialect other than 2020-12', async () => {
    const { tools } = await client.listTools();
    expect(tools.length).toBe(8);

    const problems: string[] = [];
    for (const tool of tools) {
      const output = declaredDialectProblem(tool.outputSchema as JsonSchema);
      if (output) problems.push(`${tool.name} outputSchema ${output}`);
      const input = declaredDialectProblem(tool.inputSchema as JsonSchema);
      if (input) problems.push(`${tool.name} inputSchema ${input}`);
    }
    expect(problems).toEqual([]);
  });

  it('every tool outputSchema and inputSchema compiles under a 2020-12 validator', async () => {
    const ajv = clientValidator();
    const { tools } = await client.listTools();

    for (const tool of tools) {
      for (const [label, schema] of [['outputSchema', tool.outputSchema], ['inputSchema', tool.inputSchema]] as const) {
        expect(schema, `${tool.name} ${label}`).toBeDefined();
        expect(ajv.validateSchema(schema as JsonSchema), `${tool.name} ${label}: ${ajv.errorsText()}`).toBe(true);
        expect(() => ajv.compile(schema as JsonSchema), `${tool.name} ${label}`).not.toThrow();
      }
    }
  });

  it('structuredContent from the free tools validates against the declared schema under 2020-12', async () => {
    const ajv = clientValidator();
    const { tools } = await client.listTools();
    const schemaFor = (name: string) => {
      const tool = tools.find(t => t.name === name);
      expect(tool?.outputSchema, `${name} outputSchema`).toBeDefined();
      return ajv.compile(tool!.outputSchema as JsonSchema);
    };

    const calls = [
      { name: 'tournament_list_benches', arguments: {} },
      { name: 'tournament_leaderboard', arguments: {} },
      { name: 'tournament_get_run', arguments: { runId: FIXTURE_RUN_ID } },
    ];
    for (const call of calls) {
      const result = await client.callTool(call);
      expect(result.isError, `${call.name} isError`).toBeFalsy();
      const validate = schemaFor(call.name);
      expect(validate(result.structuredContent), `${call.name}: ${ajv.errorsText(validate.errors)}`).toBe(true);
    }
  });
});
