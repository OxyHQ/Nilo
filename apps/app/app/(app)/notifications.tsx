import { GroupedSection, GroupedSectionItem } from '@oxy.so/bloom/grouped-section';
import { RiCloseLine } from '@oxy.so/bloom/icons/RiCloseLine';
import { Screen, ScreenScrollView } from '@oxy.so/bloom/screen';
import { PageAssignedNotification } from '@/components/sharing/page-assigned-notification';
import { PageEditedNotification } from '@/components/sharing/page-edited-notification';
import { ReminderList } from '@/components/reminders/reminder-list';
import { PageSharedNotification } from '@/components/sharing/page-shared-notification';
import { View, Pressable } from 'react-native';
import { Button } from '@oxy.so/bloom/button';
import { EmptyState } from '@oxy.so/bloom/empty-state';
import { Loading } from '@oxy.so/bloom/loading';
import { PageHeader } from '@oxy.so/bloom/page-header';

import { Switch } from '@oxy.so/bloom/switch';
import { Text } from '@oxy.so/bloom/typography';
import { useRouter } from 'expo-router';
import { RiPencilLine } from '@oxy.so/bloom/icons/RiPencilLine';
import { RiNotification3Line } from '@oxy.so/bloom/icons/RiNotification3Line';
import { RiNotificationOffLine } from '@oxy.so/bloom/icons/RiNotificationOffLine';
import { RiCheckDoubleLine } from '@oxy.so/bloom/icons/RiCheckDoubleLine';
import { RiMessage2Line } from '@oxy.so/bloom/icons/RiMessage2Line';
import { RiUserAddLine } from '@oxy.so/bloom/icons/RiUserAddLine';
import { useState, useEffect, useCallback } from 'react';
import { useAuth } from '@oxy.so/services/ui/client';
import Animated, { FadeIn, FadeOut } from 'react-native-reanimated';

import { useTranslation } from '@/hooks/useTranslation';
import { useColorScheme } from '@/lib/useColorScheme';
import i18n from '@/lib/i18n';
import { type PushState, readPushState, setPushEnabled } from '@/lib/push-registration';
import {
  useNotifications,
  useMarkAsRead,
  useMarkAllAsRead,
  useDismissNotification,
  type Notification,
} from '@/lib/hooks/use-notifications';

const TYPE_ICONS: Record<Notification['type'], typeof RiMessage2Line> = {
  page_edited: RiPencilLine,
  page_shared: RiUserAddLine,
  reminder: RiNotification3Line,
  mention: RiMessage2Line,
  comment_reply: RiMessage2Line,
  page_comment: RiMessage2Line,
  assigned: RiUserAddLine,
  verification_expired: RiNotification3Line,
  automation: RiNotification3Line,
};

const PRIORITY_COLORS: Record<Notification['priority'], string> = {
  urgent: 'border-l-red-500',
  high: 'border-l-orange-400',
  normal: 'border-l-blue-400',
  low: 'border-l-muted-foreground',
};

function timeAgo(dateStr: string): string {
  const diff = Date.now() - new Date(dateStr).getTime();
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return i18n.t('notifications.time.justNow');
  if (minutes < 60) return i18n.t('notifications.time.minutesAgo', { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return i18n.t('notifications.time.hoursAgo', { count: hours });
  const days = Math.floor(hours / 24);
  return i18n.t('notifications.time.daysAgo', { count: days });
}

export default function NotificationsScreen() {
  const { t } = useTranslation();
  const router = useRouter();
  const { colors } = useColorScheme();
  const { isAuthenticated } = useAuth();

  // What this device really gets: its registration, in a browser too.
  const [push, setPush] = useState<PushState | null>(null);
  const [pushLoading, setPushLoading] = useState(true);
  const [showSettings, setShowSettings] = useState(false);

  const { data, isLoading, isError, refetch } = useNotifications();
  const markAsRead = useMarkAsRead();
  const markAllAsRead = useMarkAllAsRead();
  const dismiss = useDismissNotification();

  useEffect(() => {
    if (!isAuthenticated) {
      router.replace('/(app)');
    }
  }, [isAuthenticated, router]);

  useEffect(() => {
    let cancelled = false;
    readPushState()
      .catch((): PushState => ({ supported: false, permission: 'undetermined', enabled: false }))
      .then((state) => {
        if (cancelled) return;
        setPush(state);
        setPushLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Off tells the API to stop sending here; the device remembers it.
  const handleTogglePush = async (value: boolean) => {
    setPushLoading(true);
    try {
      setPush(await setPushEnabled(value));
    } finally {
      setPushLoading(false);
    }
  };
  const pushEnabled = push?.enabled ?? false;

  const handleNotificationPress = useCallback(
    (notification: Notification) => {
      const pageId = notification.data?.pageId;
      const blockId = notification.data?.blockId;
      if (typeof pageId === 'string')
        router.push({
          pathname: '/p/[pageId]',
          params: {
            pageId,
            ...(typeof blockId === 'string' ? { blockId } : {}),
            ...(['page_comment', 'comment_reply'].includes(notification.type)
              ? { comments: 'open' }
              : {}),
          },
        });
      if (notification.status !== 'read') {
        markAsRead.mutate(notification.id);
      }
    },
    [markAsRead, router],
  );

  const notifications = data?.notifications || [];
  const unreadCount = data?.unreadCount || 0;

  const StatusIcon = pushEnabled ? RiNotification3Line : RiNotificationOffLine;

  return (
    <Screen
      scroll="auto"
      header={
        <PageHeader
          presentation="bar"
          border="always"
          // The app layout already pads this route below the status bar.
          safeArea={false}
          onBack={() => router.back()}
          backLabel={t('common.back')}
          title={t('notifications.title')}
          subtitle={unreadCount > 0 ? t('notifications.unread', { count: unreadCount }) : undefined}
          actions={
            <View className="flex-row items-center gap-2">
              {unreadCount > 0 && (
                <Button
                  appearance="subtle"
                  size="sm"
                  onPress={() => markAllAsRead.mutate()}
                  leadingIcon={RiCheckDoubleLine}
                >
                  {t('notifications.markAllRead')}
                </Button>
              )}
              <Button
                appearance="subtle"
                iconOnly
                pressed={showSettings}
                accessibilityLabel={t('notifications.pushNotifications')}
                onPress={() => setShowSettings((s) => !s)}
                leadingIcon={RiNotification3Line}
              />
            </View>
          }
        />
      }
    >
      <ScreenScrollView className="flex-1">
        {/* Push Settings (collapsible) */}
        {showSettings && (
          <Animated.View entering={FadeIn.duration(200)} exiting={FadeOut.duration(150)}>
            <View className="px-6 py-4 border-b border-border">
              <GroupedSection>
                <GroupedSectionItem
                  icon={<StatusIcon width={20} height={20} fill={colors.mutedForeground} />}
                  title={t('notifications.pushNotifications')}
                  description={t('notifications.pushDescription')}
                  rightElement={
                    <Switch
                      checked={pushEnabled}
                      onCheckedChange={handleTogglePush}
                      disabled={pushLoading || push?.supported === false}
                      accessibilityLabel={t('notifications.pushNotifications')}
                    />
                  }
                />
              </GroupedSection>
              {push?.supported === false && (
                <View className="mt-3 p-3 rounded-lg bg-muted">
                  <Text className="text-xs text-muted-foreground">
                    {t('notifications.pushUnsupported')}
                  </Text>
                </View>
              )}
              {push?.permission === 'denied' && (
                <View className="mt-3 p-3 rounded-lg bg-muted">
                  <Text className="text-xs text-muted-foreground">
                    {t('notifications.permissionDenied')}
                  </Text>
                </View>
              )}
            </View>
          </Animated.View>
        )}

        <View className="p-6 border-b border-border">
          <ReminderList />
        </View>

        {/* Notification Feed */}
        {isLoading ? (
          <View className="items-center justify-center py-12">
            <Loading variant="spinner" text={t('common.loading')} />
          </View>
        ) : isError && notifications.length === 0 ? (
          <View className="px-6">
            <EmptyState
              title={t('notifications.loadFailed')}
              description={t('home.tryAgain')}
              action={{ label: t('home.retry'), onPress: () => void refetch() }}
            />
          </View>
        ) : notifications.length === 0 ? (
          <View className="px-6">
            <EmptyState
              icon={RiNotification3Line}
              title={t('notifications.emptyTitle')}
              description={t('notifications.emptyBody')}
            />
          </View>
        ) : (
          <View className="py-2">
            {notifications.map((notification) => {
              const Icon = TYPE_ICONS[notification.type] || RiNotification3Line;
              const isUnread =
                notification.status !== 'read' && notification.status !== 'dismissed';
              const priorityBorder =
                PRIORITY_COLORS[notification.priority] || PRIORITY_COLORS.normal;

              return (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t('notifications.open')}
                  key={notification.id}
                  onPress={() => handleNotificationPress(notification)}
                  className={`px-6 py-4 border-b border-border border-l-2 ${priorityBorder} ${isUnread ? 'bg-muted/20' : ''} active:bg-muted/40`}
                >
                  <View className="flex-row items-start gap-3">
                    <View className={`mt-0.5 ${isUnread ? 'opacity-100' : 'opacity-50'}`}>
                      <Icon width={16} height={16} fill={colors.mutedForeground} />
                    </View>
                    <View className="flex-1">
                      <View className="flex-row items-center justify-between mb-1">
                        {notification.type === 'page_edited' ? (
                          <PageEditedNotification notification={notification} />
                        ) : notification.type === 'page_shared' ? (
                          <PageSharedNotification notification={notification} />
                        ) : notification.type === 'assigned' ? (
                          <PageAssignedNotification notification={notification} />
                        ) : (
                          <Text
                            className={`text-sm ${isUnread ? 'font-semibold text-foreground' : 'font-medium text-muted-foreground'}`}
                            numberOfLines={1}
                          >
                            {notification.type === 'reminder'
                              ? t('notifications.reminder')
                              : notification.title}
                          </Text>
                        )}
                        <View className="flex-row items-center gap-2">
                          <Text className="text-xs text-muted-foreground">
                            {timeAgo(notification.createdAt)}
                          </Text>
                          <Button
                            appearance="outline"
                            tone="neutral"
                            iconOnly
                            leadingIcon={RiCloseLine}
                            size="xs"
                            // The row itself opens the notification.
                            stopPropagation
                            onPress={() => dismiss.mutate(notification.id)}
                            accessibilityLabel={t('notifications.dismiss')}
                          />
                        </View>
                      </View>
                      <Text className="text-xs text-muted-foreground" numberOfLines={3}>
                        {notification.body}
                      </Text>
                    </View>
                  </View>
                </Pressable>
              );
            })}
          </View>
        )}
      </ScreenScrollView>
    </Screen>
  );
}
