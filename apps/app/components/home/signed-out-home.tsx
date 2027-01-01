import * as React from 'react';
import { View } from 'react-native';
import { Link } from 'expo-router';
import { OxySignInButton } from '@oxy.so/services/ui/client';
import { EmptyState } from '@oxy.so/bloom/empty-state';
import { Screen, ScreenScrollView } from '@oxy.so/bloom/screen';
import { H1, H2, Text } from '@oxy.so/bloom/typography';
import { WorkspaceEmptyArt } from '@/components/workspace/WorkspaceEmptyArt';
import { useTranslation } from '@/hooks/useTranslation';
import about from '@/lib/i18n/locales/en/about.json';
import {
  HEALTH_PRIVACY_URL,
  MENTION_URL,
  OXY_URL,
  PRIVACY_URL,
  SOURCE_URL,
  TERMS_URL,
} from '@/lib/public-links';

const SECTIONS = Object.keys(about.sections);

const FOOTER_LINKS = [
  ['about.footer.privacy', PRIVACY_URL],
  ['about.footer.healthPrivacy', HEALTH_PRIVACY_URL],
  ['about.footer.terms', TERMS_URL],
  ['about.footer.source', SOURCE_URL],
  ['about.footer.mention', MENTION_URL],
] as const;

/**
 * The home page of someone who is signed out: the way in, what Nilo is, and
 * who makes it. The web Worker writes the same words into the page for readers
 * without script (`worker/document.js`), so both read `about.json`.
 */
export function SignedOutHome() {
  const { t } = useTranslation();
  return (
    <Screen scroll="auto">
      <ScreenScrollView contentContainerClassName="px-6 py-8 md:px-10">
        <View className="w-full max-w-2xl gap-8 self-center">
          <EmptyState
            illustration={<WorkspaceEmptyArt name="writing" />}
            title={t('home.signInTitle')}
            description={t('home.signInPrompt')}
            footer={<OxySignInButton variant="contained" />}
          />
          <View className="gap-3">
            <H1 className="text-left">{t('about.title')}</H1>
            <Text className="text-base text-foreground">{t('about.intro')}</Text>
          </View>
          {SECTIONS.map((id) => (
            <View key={id} className="gap-2">
              <H2 className="text-xl">{t(`about.sections.${id}.heading`)}</H2>
              <Text className="text-base text-foreground">{t(`about.sections.${id}.body`)}</Text>
            </View>
          ))}
          <View role="contentinfo" className="gap-2 border-t border-border pt-4">
            <Text className="text-sm text-muted-foreground">
              {t('about.footer.madeBy')}{' '}
              <Link href={OXY_URL}>
                <Text className="text-sm text-foreground underline">Oxy</Text>
              </Link>
              .
            </Text>
            <View className="flex-row flex-wrap gap-4">
              {FOOTER_LINKS.map(([label, href]) => (
                <Link key={href} href={href}>
                  <Text className="text-sm text-muted-foreground underline">{t(label)}</Text>
                </Link>
              ))}
            </View>
          </View>
        </View>
      </ScreenScrollView>
    </Screen>
  );
}
