import { describe, expect, it } from 'vitest';
import { MEMORIES_CAPABILITY_CATALOG } from '../memories.catalog.js';
import { NILO_CAPABILITY_CATALOG } from '../nilo.catalog.js';
import { NOTES_CAPABILITY_CATALOG } from '../notes.catalog.js';

describe('Memories capability catalog', () => {
  const tools = MEMORIES_CAPABILITY_CATALOG.tools;

  it('is its own app on its own MCP host, apart from the workspace and from Noted', () => {
    expect(MEMORIES_CAPABILITY_CATALOG.appId).toBe('nilo-memories');
    expect(MEMORIES_CAPABILITY_CATALOG.externalMcp?.resource).toBe('https://mcp.memory.nilo.so');
    const hosts = [
      NILO_CAPABILITY_CATALOG,
      NOTES_CAPABILITY_CATALOG,
      MEMORIES_CAPABILITY_CATALOG,
    ].map((catalog) => catalog.externalMcp?.resource);
    expect(new Set(hosts).size).toBe(3);
  });

  it('serves the four memory tools under memory scopes only', () => {
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'forgetMemory',
      'recallMemories',
      'remember',
      'updateMemory',
    ]);
    for (const tool of tools) {
      expect(tool.requiredCapabilities).toEqual([
        tool.effect === 'read' ? 'memories.read' : 'memories.write',
      ]);
      // Alia reaches them as a first-party app (the internal route) and clients over MCP.
      expect(tool.exposure).toEqual(['internal', 'mcp']);
      // A person's memories are Alia's to use, never an agent's.
      expect(tool.actors).toEqual(['alia']);
    }
  });

  it('makes every memory write retry-safe', () => {
    for (const tool of tools.filter((t) => t.effect === 'write')) {
      expect(tool.idempotency).toBe('required');
      expect(tool.inputSchema.required).toContain('idempotencyKey');
    }
  });

  it('shares no tool name with the workspace catalog', () => {
    const pages = new Set(NILO_CAPABILITY_CATALOG.tools.map((tool) => tool.name));
    expect(tools.filter((tool) => pages.has(tool.name))).toEqual([]);
  });

  it('has version 1.2.1 (catalog fix for schema looseness)', () => {
    expect(MEMORIES_CAPABILITY_CATALOG.version).toBe('1.2.1');
  });

  it('has title at maxLength 300 in catalog (server-side cap at 120 enforces exact message)', () => {
    const remember = MEMORIES_CAPABILITY_CATALOG.tools.find((t) => t.name === 'remember')!;
    const inputSchema = remember.inputSchema as unknown as Record<string, unknown>;
    const props = (inputSchema.properties ?? {}) as Record<string, unknown>;
    // Catalog schema is loose (300): the server enforces the 120 cap with the exact error message.
    // This lets the MCP client send up to 300 chars; the server rejects at 120 with the required text.
    expect((props.title as { maxLength: number }).maxLength).toBe(300);
    expect(props.name).toBeDefined();
    expect((props.name as { description: string }).description).toContain('Deprecated');
    expect((props.detail as { description: string }).description).toContain(
      'Required for kind project',
    );
  });

  it('recallMemories has titlesOnly option', () => {
    const recall = MEMORIES_CAPABILITY_CATALOG.tools.find((t) => t.name === 'recallMemories')!;
    expect(recall).toBeDefined();
    const inputSchema = recall.inputSchema as unknown as Record<string, unknown>;
    const props = (inputSchema.properties ?? {}) as Record<string, unknown>;
    expect(props.titlesOnly).toBeDefined();
  });

  it('includes decision kind in the description', () => {
    const remember = MEMORIES_CAPABILITY_CATALOG.tools.find((t) => t.name === 'remember')!;
    const inputSchema = remember.inputSchema as unknown as Record<string, unknown>;
    const props = (inputSchema.properties ?? {}) as Record<string, unknown>;
    expect((props.kind as { description: string }).description).toContain('decision');
  });
});
