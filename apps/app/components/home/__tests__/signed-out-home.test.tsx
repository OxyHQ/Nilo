import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { Text } from 'react-native';
import { SignedOutHome } from '@/components/home/signed-out-home';
import about from '@/lib/i18n/locales/en/about.json';
import {
  HEALTH_PRIVACY_URL,
  MENTION_URL,
  OXY_URL,
  PRIVACY_URL,
  SOURCE_URL,
  TERMS_URL,
} from '@/lib/public-links';
import { BloomTestProviders } from '@/test-support/bloom-providers';

jest.mock('expo-router', () => ({
  Link: ({ href, children }: { href: string; children: React.ReactNode }) => {
    const { View } = require('react-native');
    return <View testID={`link:${href}`}>{children}</View>;
  },
}));
jest.mock('@oxy.so/services/ui/client', () => ({ OxySignInButton: () => null }));
jest.mock('@/components/workspace/WorkspaceEmptyArt', () => ({ WorkspaceEmptyArt: () => null }));

let renderer: ReactTestRenderer;
afterEach(() => act(() => renderer.unmount()));

it('says what Nilo is and links Oxy, Mention, the legal pages and the source', () => {
  act(() => {
    renderer = create(
      <BloomTestProviders>
        <SignedOutHome />
      </BloomTestProviders>,
    );
  });
  const words = renderer.root
    .findAllByType(Text)
    .flatMap((node) => node.props.children)
    .filter((child) => typeof child === 'string');
  for (const id of Object.keys(about.sections)) {
    expect(words).toContain(`about.sections.${id}.heading`);
    expect(words).toContain(`about.sections.${id}.body`);
  }
  for (const href of [
    OXY_URL,
    MENTION_URL,
    PRIVACY_URL,
    HEALTH_PRIVACY_URL,
    TERMS_URL,
    SOURCE_URL,
  ]) {
    expect(renderer.root.findAllByProps({ testID: `link:${href}` }).length).toBeGreaterThan(0);
  }
});
