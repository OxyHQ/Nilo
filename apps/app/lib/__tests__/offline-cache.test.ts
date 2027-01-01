import AsyncStorage from '@react-native-async-storage/async-storage';
import { QueryClient } from '@tanstack/react-query';
import { queryKeys } from '@/lib/hooks/query-keys';
import { teamspaceKeys } from '@/lib/hooks/use-teamspaces';
import {
  shareLinkKeys,
  workspaceAdminKeys,
  workspaceKeys,
  workspaceMemberKeys,
} from '@/lib/hooks/workspace-keys';
import {
  clearPersistedQueries,
  configureShellQueries,
  isShellQuery,
  MEMORY_ONLY_ROOTS,
  openAccountQueries,
  SHELL_MAX_AGE_MS,
  SHELL_ROOTS,
} from '../offline-cache';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('@oxy.so/services/ui/client', () => ({ useOxy: () => ({ isAuthenticated: true }) }));
jest.mock('@/lib/api/client', () => ({ __esModule: true, default: {} }));

const memoryOnly = new Set<string>(MEMORY_ONLY_ROOTS);

it('allows the shell queries needed to stand up offline to be persisted', () => {
  for (const key of [
    workspaceKeys.list,
    workspaceKeys.detail('w'),
    queryKeys.pages.list('w'),
    queryKeys.pages.shared,
    queryKeys.pages.detail('p'),
    queryKeys.databases.list('w'),
    teamspaceKeys.list('w'),
  ]) {
    expect([key, isShellQuery(key), memoryOnly.has(String(key[0]))]).toEqual([key, true, false]);
  }
});

it('keeps the specified private roots in memory only', () => {
  for (const key of [
    queryKeys.blocks.list('p'),
    queryKeys.files.url('share:token', 'f'),
    queryKeys.comments.page('p', false),
    queryKeys.search.results('w', 'q'),
    queryKeys.databases.rows('d', null),
    queryKeys.databases.detail('d'),
    queryKeys.pages.permissions('p'),
    queryKeys.versions.list('p'),
    queryKeys.versions.detail('p', 'v'),
    queryKeys.reminders.list('u'),
    queryKeys.forms.link('f', 'v'),
    queryKeys.forms.public('t'),
    queryKeys.publicPages.detail('s'),
    workspaceMemberKeys.list('w'),
    workspaceAdminKeys.invites('w'),
    workspaceAdminKeys.inviteLink('w'),
    workspaceAdminKeys.invitationPreview('t'),
    workspaceAdminKeys.linkPreview('t'),
    shareLinkKeys.list('p'),
    shareLinkKeys.public('t'),
    teamspaceKeys.members('t'),
    ['ai', 'power-levels'],
    ['notifications'],
  ]) {
    expect([key, isShellQuery(key) || memoryOnly.has(String(key[0]))]).toEqual([key, true]);
    expect([key, isShellQuery(key)]).toEqual([key, false]);
  }
  expect(SHELL_ROOTS.filter((root) => memoryOnly.has(root))).toEqual([]);
});

const SNAPSHOT_A = 'nilo:queries:account-a';

/** The write of a burst of changes is throttled; wait it out. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 1300));

beforeEach(async () => {
  await AsyncStorage.clear();
});

it('persists shell data without file or invitation credentials', async () => {
  const client = new QueryClient();
  const { stop } = await openAccountQueries(client, 'account-a');
  client.setQueryData(queryKeys.files.url('share:synthetic-token', 'f'), {
    url: 'https://example.invalid/synthetic-signed-url',
    expiresAt: 123,
  });
  client.setQueryData(workspaceAdminKeys.invites('w'), [
    { url: 'https://example.invalid/invite/synthetic-email-invite' },
  ]);
  client.setQueryData(workspaceAdminKeys.inviteLink('w'), {
    token: 'synthetic-link-token',
    url: 'https://example.invalid/join/synthetic-link-token',
  });
  client.setQueryData(workspaceAdminKeys.invitationPreview('synthetic-invite-preview'), {
    workspace: { id: 'w' },
  });
  client.setQueryData(workspaceAdminKeys.linkPreview('synthetic-link-preview'), {
    workspace: { id: 'w' },
  });
  client.setQueryData(queryKeys.pages.detail('p'), { title: 'offline shell' });
  client.setQueryData(workspaceKeys.list, [{ name: 'offline workspace' }]);
  await settled();
  const snapshot = await AsyncStorage.getItem(SNAPSHOT_A);
  expect(snapshot).toContain('offline shell');
  expect(snapshot).toContain('offline workspace');
  expect(snapshot).not.toContain('synthetic-token');
  expect(snapshot).not.toContain('synthetic-signed-url');
  expect(snapshot).not.toContain('synthetic-email-invite');
  expect(snapshot).not.toContain('synthetic-link-token');
  expect(snapshot).not.toContain('synthetic-invite-preview');
  expect(snapshot).not.toContain('synthetic-link-preview');
  stop();
  client.clear();
});

it("restores an account's kept queries, and never another account's", async () => {
  const first = new QueryClient();
  const opened = await openAccountQueries(first, 'account-a');
  first.setQueryData(queryKeys.pages.detail('p'), { title: 'offline shell' });
  await settled();
  opened.stop();
  first.clear();

  const sameAccount = new QueryClient();
  const reopened = await openAccountQueries(sameAccount, 'account-a');
  expect(sameAccount.getQueryData(queryKeys.pages.detail('p'))).toEqual({ title: 'offline shell' });
  reopened.stop();

  const otherAccount = new QueryClient();
  const other = await openAccountQueries(otherAccount, 'account-b');
  expect(otherAccount.getQueryData(queryKeys.pages.detail('p'))).toBeUndefined();
  other.stop();
});

it('removes every account from the device', async () => {
  await AsyncStorage.multiSet([
    [SNAPSHOT_A, '{}'],
    ['nilo:queries:account-b', '{}'],
    ['nilo:account', 'account-a'],
  ]);
  await clearPersistedQueries();
  expect(await AsyncStorage.getAllKeys()).toEqual(['nilo:account']);
});

it('lets kept queries live as long as they may be restored, and show offline', () => {
  const client = new QueryClient();
  configureShellQueries(client);
  expect(client.getQueryDefaults(['pages', 'w'])).toMatchObject({
    gcTime: SHELL_MAX_AGE_MS,
    networkMode: 'offlineFirst',
  });
});
