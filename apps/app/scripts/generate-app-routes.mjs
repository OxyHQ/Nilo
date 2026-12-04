/**
 * Writes `worker/app-routes.generated.json`: the patterns of every address the
 * app has a screen for, so the Worker can answer anything else with a 404. They
 * come from Expo Router's own route manifest over `app/` (the web export is a
 * single page and writes none), so no route is listed by hand.
 * `bun run generate:routes` runs this; `scripts/web-worker.test.ts` fails when
 * the committed file is behind `app/`.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = (path) => fileURLToPath(new URL(path, import.meta.url));

export function appRoutePatterns() {
  const { createRoutesManifest } = require('@expo/router-server/build/routes-manifest');
  const requireContext =
    require('expo-router/build/testing-library/require-context-ponyfill').default;
  const { EXPO_ROUTER_CTX_IGNORE } = require('expo-router/_ctx-shared');
  const { expo } = JSON.parse(readFileSync(here('../app.json'), 'utf8'));

  const files = requireContext(here('../app'), true, EXPO_ROUTER_CTX_IGNORE)
    .keys()
    // Metro keeps tests out of the bundle; they are not screens.
    .filter((file) => !/__tests__\/|\.test\.[jt]sx?$/.test(file));
  const manifest = createRoutesManifest(files, expo.extra.router);

  // Not `notFoundRoutes`: `+not-found` matches everything, which must be a 404.
  return [...manifest.htmlRoutes, ...manifest.redirects, ...manifest.rewrites]
    .map((route) => route.namedRegex)
    .sort();
}

if (process.argv[1] === here('./generate-app-routes.mjs')) {
  writeFileSync(
    here('../worker/app-routes.generated.json'),
    `${JSON.stringify(appRoutePatterns(), null, 2)}\n`,
  );
}
