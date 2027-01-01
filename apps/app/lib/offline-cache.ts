/**
 * Which of the app's queries belong to the signed-in account, and which of
 * those it keeps on the device to stand up without a connection.
 *
 * Every query is the account's: memory is cleared when the account changes
 * (`lib/account-boundary.ts`), and queries are written to the device under that
 * account alone unless their root is explicitly memory-only. The shell below
 * is kept long enough to stand up offline; a new root is also persisted unless
 * excluded here.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createAsyncStoragePersister } from '@tanstack/query-async-storage-persister';
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { persistQueryClient } from '@tanstack/react-query-persist-client';

/** How long a kept query may serve without being read again. */
export const SHELL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** What the app needs to stand up offline: workspaces, the sidebar's lists, pages' records. */
export const SHELL_ROOTS = [
  'workspaces',
  'workspace',
  'shared-pages',
  'pages',
  'databases',
  'teamspaces',
  'page',
] as const;

/** The account's, but never written to the device: blocks, comments, search, AI output and file URLs. */
export const MEMORY_ONLY_ROOTS = [
  'breadcrumb-neighbors',
  'ai',
  'blocks',
  'comment-reaction',
  'comments',
  'database',
  'embed-preview',
  'file-url',
  'form-link',
  'forms',
  'member-profiles',
  'notifications',
  'page-permissions',
  'page-activity',
  'public-pages',
  'reminders',
  'search',
  'share-links',
  'shared-page',
  'teamspace-members',
  'unsplash',
  'version',
  'versions',
  'workspace-invitation-preview',
  'workspace-invite-link',
  'workspace-invite-link-preview',
  'workspace-invites',
  'workspace-members',
] as const;

const memoryOnly = new Set<unknown>(MEMORY_ONLY_ROOTS);

/** One key per account: another account never finds a snapshot that is not its own. */
const SNAPSHOT_KEY_PREFIX = 'nilo:queries:';

/** Bump to drop every snapshot a changed query shape could no longer read. */
const SNAPSHOT_BUSTER = '1';

/** How often a burst of query changes is written to the device. */
const SNAPSHOT_THROTTLE_MS = 1000;

/** A query the device may keep: read successfully, and not private to the session. */
export function isPersistedQuery(query: {
  queryKey: QueryKey;
  state: { status: string };
}): boolean {
  return query.state.status === 'success' && !memoryOnly.has(query.queryKey[0]);
}

export function isShellQuery(key: QueryKey): boolean {
  return (SHELL_ROOTS as readonly unknown[]).includes(key[0]);
}

/** Kept queries live as long as they may be restored, and show what they have offline. */
export function configureShellQueries(client: QueryClient): void {
  for (const root of SHELL_ROOTS) {
    client.setQueryDefaults([root], { gcTime: SHELL_MAX_AGE_MS, networkMode: 'offlineFirst' });
  }
}

/**
 * Restores the account's kept queries into `client` and keeps writing them to
 * the device under that account alone. Resolves once the restore has settled
 * (a missing, expired or unreadable snapshot restores nothing); `stop` ends
 * the writing.
 */
export async function openAccountQueries(
  client: QueryClient,
  accountId: string,
): Promise<{ stop: () => void }> {
  const persister = createAsyncStoragePersister({
    storage: AsyncStorage,
    key: `${SNAPSHOT_KEY_PREFIX}${accountId}`,
    throttleTime: SNAPSHOT_THROTTLE_MS,
  });
  const [stop, restored] = persistQueryClient({
    queryClient: client,
    persister,
    maxAge: SHELL_MAX_AGE_MS,
    buster: SNAPSHOT_BUSTER,
    dehydrateOptions: { shouldDehydrateQuery: isPersistedQuery },
  });
  await restored.catch(() => undefined);
  return { stop };
}

/** Every account's snapshot leaves the device. */
export async function clearPersistedQueries(): Promise<void> {
  const keys = await AsyncStorage.getAllKeys().catch(() => [] as readonly string[]);
  const snapshots = keys.filter((key) => key.startsWith(SNAPSHOT_KEY_PREFIX));
  if (snapshots.length > 0) await AsyncStorage.multiRemove(snapshots).catch(() => undefined);
}
