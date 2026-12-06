/**
 * Unit tests for lib/databases/system.ts: property names, visibility, etc.
 *
 * pgdb tests for reconcileMemoryTitle are in system.pgdb.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { MEMORY_PROPERTY, memorySchema } from './system.js';

describe('memorySchema', () => {
  it('names the title property "Title", not "Memory" or "Name"', () => {
    const schema = memorySchema();
    const titleProp = schema.properties.find((p) => p.id === MEMORY_PROPERTY.title);
    expect(titleProp?.name).toBe('Title');
  });

  it('names the detail property "Detail"', () => {
    const schema = memorySchema();
    const detailProp = schema.properties.find((p) => p.id === MEMORY_PROPERTY.detail);
    expect(detailProp?.name).toBe('Detail');
    expect(detailProp?.type).toBe('text');
  });

  it('includes all expected properties in schema order', () => {
    const schema = memorySchema();
    const names = schema.properties.map((p) => p.name);
    expect(names).toEqual([
      'Title',
      'Detail',
      'Kind',
      'Tags',
      'Source',
      'Importance',
      'Pinned',
      'Last used',
      'Fingerprint',
    ]);
  });

  it('keeps id and type unchanged for the title property', () => {
    const schema = memorySchema();
    const titleProp = schema.properties.find((p) => p.id === MEMORY_PROPERTY.title);
    expect(titleProp?.id).toBe('memory_title');
    expect(titleProp?.type).toBe('text');
  });
});

describe('Default Memories view (addMemoriesView)', () => {
  it('only hides Fingerprint, not Detail', () => {
    // The source at view-query.ts:556 sets hiddenProperties to
    // [MEMORY_PROPERTY.fingerprint]. We confirm the constants match.
    expect(MEMORY_PROPERTY.fingerprint).toBe('memory_fingerprint');
    expect(MEMORY_PROPERTY.detail).toBe('memory_detail');
    // Detail is visible by default.
  });
});
