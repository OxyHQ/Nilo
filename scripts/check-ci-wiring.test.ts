import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { checkCiWiring, ciCommands } from './check-ci-wiring';

const runs = (text: string, command: string) =>
  text.split('\n').some((line) => line.split(/\s*&&\s*|\s*;\s*/u).includes(command));

test('the repository itself is fully wired', () => {
  expect(checkCiWiring(join(import.meta.dir, '..')).errors).toEqual([]);
});

test('a root script CI calls brings in the scripts it runs, transitively', () => {
  const text = ciCommands('      - run: bun run check', {
    check: 'bun run lint && bun run test',
    test: 'bun run --filter @a/api test && bun run test:e2e',
    'test:e2e': 'vitest run',
  });
  expect(runs(text, 'bun run --filter @a/api test')).toBe(true);
  expect(runs(text, 'vitest run')).toBe(true);
});

test('a root script nothing in CI reaches brings in nothing', () => {
  const scripts = {
    check: 'bun run --filter @a/api test',
    orphan: 'bun run --filter @a/api test:slow',
  };
  expect(
    runs(ciCommands('      - run: bun run check', scripts), 'bun run --filter @a/api test:slow'),
  ).toBe(false);
  // `bun run check:bun-pin` is not `bun run check`, and a comment runs nothing.
  const text = ciCommands('      - run: bun run check:bun-pin\n      # bun run check', scripts);
  expect(runs(text, 'bun run --filter @a/api test')).toBe(false);
});
