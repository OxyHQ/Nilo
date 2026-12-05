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

  it('has version 1.2.0 for the title-migration changes', () => {
    expect(MEMORIES_CAPABILITY_CATALOG.version).toBe('1.2.0');
  });

  it('has title at maxLength 120, name as deprecated alias, detail as required for some kinds', () => {
    const fields = (
      MEMORIES_CAPABILITY_CATALOG.tools.find((t) => t.name === 'remember') as {
        inputSchema: { properties: Record<string, unknown> };
      }
    ).inputSchema.properties;

    expect(fields.title.maxLength).toBe(120);
    expect(fields.name).toBeDefined();
    expect(fields.name.description).toContain('Deprecated');
    expect(fields.detail.description).toContain('Required for kind project');
  });

  it('recallMemories has titlesOnly option', () => {
    const recall = MEMORIES_CAPABILITY_CATALOG.tools.find((t) => t.name === 'recallMemories');
    expect(recall).toBeDefined();
    expect(
      (recall as { inputSchema: { properties: Record<string, unknown> } }).inputSchema.properties
        .titlesOnly,
    ).toBeDefined();
  });

  it('includes decision kind in the description', () => {
    const remember = MEMORIES_CAPABILITY_CATALOG.tools.find((t) => t.name === 'remember');
    expect(
      (remember as { inputSchema: { properties: Record<string, unknown> } }).inputSchema.properties
        .kind.description,
    ).toContain('decision');
  });
});
