import { Stack } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { useEffect, useMemo, useRef, useState } from 'react';
import { OxyProvider, useAccountColor, useOxy } from '@oxy.so/services/ui/client';
import { OverlayInertBoundary, PortalOutlet, PortalProvider } from '@oxy.so/bloom/portal';
import { BloomProvider } from '@oxy.so/bloom/provider';
import { BloomNativeWindTheme } from '@oxy.so/app-preset/nativewind-theme';
import { BloomScope } from '@oxy.so/bloom/appearance';
import { ImageResolverProvider } from '@oxy.so/bloom/image-resolver';
import { expoRouterScrollAdapter } from '@oxy.so/bloom/scroll/expo-router';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import * as Linking from 'expo-linking';
import { Platform } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';

import { AppErrorBoundary } from '@/components/error-boundary';
import { registerAppWorker } from '@/lib/app-worker';
import { useColorScheme } from '@/lib/useColorScheme';
import { bindApiClient, releaseApiClient } from '@/lib/api/client';
import { enterAccount, sessionEnded } from '@/lib/account-boundary';
import { configureShellQueries, openAccountQueries } from '@/lib/offline-cache';
import { BLOOM_THEME_PERSIST_KEY, BLOOM_THEME_STORAGE } from '@/lib/themePersistence';
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from '@/lib/i18n';
import { useI18nStore } from '@/lib/stores/i18n-store';
import 'react-native-reanimated';
import '../global.css';

export { ErrorBoundary } from 'expo-router';

export const unstable_settings = {
  initialRouteName: '(app)',
};

SplashScreen.preventAutoHideAsync();

const OXY_API_URL = process.env.EXPO_PUBLIC_OXY_API_URL || 'https://api.oxy.so';
const AUTH_REDIRECT_URI = Linking.createURL('/');

function AuthSetup({ children }: { children: React.ReactNode }) {
  const { oxyServices, user, isAuthResolved } = useOxy();
  const queryClient = useQueryClient();

  // What the device keeps is one account's (lib/account-boundary.ts), the
  // query cache's kept shell included: it is restored for this account alone
  // and memory is dropped when the account changes. Nothing renders until the
  // session is resolved and the device known to be this account's, so the app
  // mounts once, and another's pages never show.
  const userId = user?.id ?? null;
  const [checkedFor, setCheckedFor] = useState<string | null>(null);
  const previous = useRef<string | null>(null);
  useEffect(() => {
    if (!isAuthResolved) return;
    const left = previous.current;
    previous.current = userId;
    if (left && left !== userId) void sessionEnded(left);
    if (!userId) return;
    let live = true;
    let stopQueries: (() => void) | undefined;
    void enterAccount(queryClient, userId)
      .then(() => openAccountQueries(queryClient, userId))
      .then(({ stop }) => {
        if (live) stopQueries = stop;
        else stop();
      })
      .catch(() => undefined)
      .finally(() => {
        if (live) setCheckedFor(userId);
      });
    return () => {
      live = false;
      stopQueries?.();
      queryClient.clear();
    };
  }, [isAuthResolved, userId, queryClient]);
  const ready = isAuthResolved && (userId === null || checkedFor === userId);

  // Registered during render, not in an effect: children's mount effects fire
  // API calls before a parent effect would run. Guarded so it only re-runs if
  // the SDK instance changes.
  const registeredServicesRef = useRef<typeof oxyServices | null>(null);
  if (registeredServicesRef.current !== oxyServices) {
    registeredServicesRef.current = oxyServices;
    bindApiClient(oxyServices);
  }
  useEffect(() => {
    // Also rebind after StrictMode's effect cleanup/setup cycle.
    bindApiClient(oxyServices);
    return () => releaseApiClient(oxyServices);
  }, [oxyServices]);

  // Bloom surfaces that take a bare Oxy file id (avatars) resolve it here.
  const resolveImageSource = useMemo(
    () => (id: string, variant?: string) => oxyServices.assets.publicUrl(id, variant ?? 'thumb'),
    [oxyServices],
  );

  return (
    <ImageResolverProvider value={resolveImageSource}>
      {ready ? children : null}
    </ImageResolverProvider>
  );
}

function AppContent() {
  const { colors } = useColorScheme();
  // The Oxy account colour is the app's accent: applied once, below both the
  // Oxy and Bloom providers.
  useAccountColor();

  // Mounted only once BloomProvider has loaded Bloom's fonts, so hiding the
  // splash here leaves no unstyled-text flash.
  useEffect(() => {
    SplashScreen.hideAsync();
    registerAppWorker();
  }, []);

  // No KeyboardProvider here: OxyProvider mounts the app's one, and a second
  // provider leaves keyboard callbacks suspended after a modal closes.
  return (
    <AuthSetup>
      <Stack
        screenOptions={{
          contentStyle: {
            backgroundColor: colors.background,
          },
        }}
      >
        <Stack.Screen name="(app)" options={{ headerShown: false }} />
        <Stack.Screen name="pub/[slug]" options={{ headerShown: false }} />
        <Stack.Screen name="pub/[slug]/[pageId]" options={{ headerShown: false }} />
        <Stack.Screen name="form/[token]" options={{ headerShown: false }} />
        <Stack.Screen name="share/[token]" options={{ headerShown: false }} />
        <Stack.Screen name="join/[token]" options={{ headerShown: false }} />
        <Stack.Screen name="invite/[token]" options={{ headerShown: false }} />
      </Stack>
    </AuthSetup>
  );
}

function RootLayout() {
  const locale = useI18nStore((state) => state.locale);
  const [queryClient] = useState(() => {
    const client = new QueryClient({
      defaultOptions: {
        queries: {
          staleTime: 30_000,
          retry: 1,
          refetchOnWindowFocus: false,
        },
      },
    });
    configureShellQueries(client);
    return client;
  });

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      {/* The single Bloom root (theme, fonts, haptics, scroll restoration). It
          sits ABOVE the error boundary because the boundary's fallback reads
          the theme. Bloom no longer publishes its tokens to NativeWind, so the
          app's own classes read them through BloomNativeWindTheme. */}
      <BloomProvider
        locale={locale}
        defaultMode="system"
        defaultColorPreset="yellow"
        persistKey={BLOOM_THEME_PERSIST_KEY}
        storage={BLOOM_THEME_STORAGE}
        scrollAdapter={expoRouterScrollAdapter}
      >
        <BloomNativeWindTheme>
          <BloomScope size="md">
            <AppErrorBoundary>
              <QueryClientProvider client={queryClient}>
                <OxyProvider
                  baseURL={OXY_API_URL}
                  clientId={process.env.EXPO_PUBLIC_OXY_CLIENT_ID}
                  authRedirectUri={Platform.OS !== 'web' ? AUTH_REDIRECT_URI : undefined}
                  language={{
                    supportedLocales: SUPPORTED_LOCALES,
                    fallbackLocale: DEFAULT_LOCALE,
                    onChange: (locale) => useI18nStore.getState().setLocale(locale),
                    onError: (error, locale) =>
                      console.error('Failed to follow the Oxy-resolved language', error, locale),
                  }}
                >
                  {/* Bloom leaves its visual outlets to the app: overlays (the
                    Gemies sheet among them) render into this one outlet. */}
                  <PortalProvider>
                    <OverlayInertBoundary>
                      <AppContent />
                    </OverlayInertBoundary>
                    <PortalOutlet />
                  </PortalProvider>
                </OxyProvider>
              </QueryClientProvider>
            </AppErrorBoundary>
          </BloomScope>
        </BloomNativeWindTheme>
      </BloomProvider>
    </GestureHandlerRootView>
  );
}

export default RootLayout;
