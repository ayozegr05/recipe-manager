import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, StyleSheet, View } from 'react-native';
import { router, type Href } from 'expo-router';
import { displayNameSchema, type SessionInfo } from '@recipe-manager/shared';
import { ApiError, ApiNetworkError, ApiTimeoutError } from '@/lib/api-client';
import { useI18n } from '@/i18n';
import { spacing } from '@/design-system/tokens';
import {
  AppText,
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorState,
  LoadingState,
  Screen,
  TextInput,
} from '@/design-system/components';
import { useAuth } from '@/features/auth/AuthProvider';
import {
  AuthSessionError,
  NotAuthenticatedError,
  StaleGenerationError,
} from '@/features/auth/auth-controller';
import { createAccountApi, type AccountApi } from './api-account';
import { SessionRow, type RowOutcome } from './SessionRow';

type SectionState = 'loading' | 'ready' | 'error';
type SaveNotice = 'saved' | 'savedQualified' | 'unconfirmed' | 'blocked' | 'failed';

const uncertain = (e: unknown) => e instanceof ApiNetworkError || e instanceof ApiTimeoutError;
const silent = (e: unknown) =>
  e instanceof StaleGenerationError ||
  e instanceof NotAuthenticatedError ||
  (e instanceof AuthSessionError && e.outcome !== 'transient') ||
  (e as Error).name === 'AbortError';

/**
 * /settings/account — profile + session management (Phase 3E).
 * Every call is generation-bound through `authedRequest`; reads are applied
 * under the originating `ownerContext` binding and local fencing. Sections
 * fail independently; a timed-out mutation is an UNCERTAIN outcome — the UI
 * reports unconfirmed states honestly, never a guaranteed final state while
 * `unresolvedWrites` is raised.
 */
export function AccountScreen({ api }: { api?: AccountApi }) {
  // A default-parameter `createAccountApi()` would mint a NEW instance per
  // render — every useCallback below would churn and the load effects would
  // refetch on each state change. Memoize so the default is created once;
  // injected test apis keep working unchanged.
  const accountApi = useMemo(() => api ?? createAccountApi(), [api]);
  const { t } = useI18n();
  const auth = useAuth();
  // The provider value is recreated per snapshot — callbacks must read the
  // LATEST auth through a ref, otherwise their useCallback deps fire a
  // refetch on every state change (a getMe storm that can also clobber a
  // just-applied mutation echo).
  const authRef = useRef(auth);
  authRef.current = auth;
  const abortRef = useRef<AbortController | null>(null);
  if (!abortRef.current) abortRef.current = new AbortController();
  const signal = abortRef.current.signal;
  useEffect(() => () => abortRef.current?.abort(), []);

  /* ------------------------------ profile section ------------------------------ */
  const [profileState, setProfileState] = useState<SectionState>('loading');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveNotice, setSaveNotice] = useState<SaveNotice | null>(null);

  const refreshProfile = useCallback(async () => {
    const a = authRef.current;
    const ctx = a.ownerContext();
    if (!ctx) return;
    try {
      const u = await a.authedRequest((b) => accountApi.getMe(b, { signal }), { signal });
      await a.applyRemoteUser(u, ctx, 'read');
      setProfileState('ready');
    } catch (e) {
      if (silent(e)) return;
      setProfileState('error');
    }
  }, [accountApi, signal]);

  useEffect(() => {
    if (auth.status === 'authenticated' || auth.status === 'degraded') void refreshProfile();
  }, [auth.status, refreshProfile]);

  const save = async (force = false) => {
    const parsed = displayNameSchema.safeParse(draft);
    if (!parsed.success) {
      setSaveNotice('failed');
      return;
    }
    setSaving(true);
    setSaveNotice(null);
    try {
      const r = await auth.updateRemoteProfile({ displayName: parsed.data }, { signal, force });
      if (r.kind === 'saved') {
        setEditing(false);
        setSaveNotice(r.qualified ? 'savedQualified' : 'saved');
      } else if (r.kind === 'unconfirmed') {
        setSaveNotice('unconfirmed');
      } else if (r.kind === 'blocked') {
        setSaveNotice('blocked');
      } else if (r.kind === 'rejected') {
        setSaveNotice('failed');
      }
      // 'dropped' → silent: the owner superseded or the screen unmounted
    } finally {
      setSaving(false);
    }
  };

  /* ------------------------------ sessions section ------------------------------ */
  const [sessions, setSessions] = useState<SessionInfo[] | null>(null);
  const [sessionsState, setSessionsState] = useState<SectionState>('loading');
  const [revoking, setRevoking] = useState<ReadonlySet<string>>(new Set());
  const [rowOutcome, setRowOutcome] = useState<Record<string, RowOutcome>>({});
  const [listNotice, setListNotice] = useState<'revoked' | 'alreadyGone' | 'bulk' | null>(null);
  const [bulkSummary, setBulkSummary] = useState<{ done: number; pending: number } | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const listSeq = useRef(0);

  const fetchSessions = useCallback(async () => {
    const a = authRef.current;
    const seq = ++listSeq.current;
    setSessionsState((s) => (s === 'ready' ? s : 'loading'));
    try {
      const list = await a.authedRequest((b) => accountApi.listSessions(b, { signal }), { signal });
      if (seq !== listSeq.current) return; // stale epoch — a mutation settled or a newer fetch issued
      if (a.status !== 'authenticated' && a.status !== 'degraded') return;
      setSessions([...list].sort((a2, b2) => Number(b2.current) - Number(a2.current)));
      setSessionsState('ready');
    } catch (e) {
      if (silent(e)) return;
      if (seq !== listSeq.current) return;
      setSessionsState('error');
    }
  }, [accountApi, signal]);

  useEffect(() => {
    if (auth.status === 'authenticated' || auth.status === 'degraded') void fetchSessions();
  }, [auth.status, fetchSessions]);

  const guard = (sid: string) => {
    if (revoking.has(sid)) return false;
    setRevoking((prev) => new Set(prev).add(sid));
    return true;
  };
  const release = (sid: string) =>
    setRevoking((prev) => {
      const next = new Set(prev);
      next.delete(sid);
      return next;
    });
  const setRow = (sid: string, o: RowOutcome | null) =>
    setRowOutcome((prev) => {
      const next = { ...prev };
      if (o) next[sid] = o;
      else delete next[sid];
      return next;
    });

  /**
   * One revocation — individual rows and the bulk loop funnel through the
   * SAME shared `revoking` guard. Settlement always bumps `listSeq` so a
   * pre-revoke list response can never resurrect the row, then refetches
   * (uncertain outcomes reconcile against OBSERVED server state: absent →
   * revoked; present → stays unconfirmed, never "failed").
   */
  const revokeOne = useCallback(
    async (sid: string): Promise<'revoked' | 'alreadyGone' | 'failed' | 'unconfirmed'> => {
      try {
        await authRef.current.authedRequest((b) => accountApi.revokeSession(b, sid, { signal }), {
          signal,
        });
        return 'revoked';
      } catch (e) {
        if (silent(e)) return 'failed';
        if (e instanceof ApiError && e.status === 404) return 'alreadyGone';
        if (!uncertain(e)) return 'failed';
        // Timeout/network — the DELETE may have landed AND may still land.
        try {
          const seq = ++listSeq.current;
          const list = await authRef.current.authedRequest(
            (b) => accountApi.listSessions(b, { signal }),
            {
              signal,
            },
          );
          if (seq === listSeq.current)
            setSessions([...list].sort((a2, b2) => Number(b2.current) - Number(a2.current)));
          return list.some((s) => s.id === sid) ? 'unconfirmed' : 'revoked';
        } catch {
          return 'unconfirmed'; // the reconcile cannot disprove a pending DELETE
        }
      } finally {
        ++listSeq.current; // settlement invalidates any pre-revoke list response
      }
    },
    [accountApi, signal],
  );

  const revokeRow = useCallback(
    async (sid: string) => {
      if (!guard(sid)) return;
      setRow(sid, 'revoking');
      setListNotice(null);
      const outcome = await revokeOne(sid);
      release(sid);
      setRow(sid, outcome === 'revoked' || outcome === 'alreadyGone' ? null : outcome);
      if (outcome === 'revoked') setListNotice('revoked');
      if (outcome === 'alreadyGone') setListNotice('alreadyGone');
      if (outcome !== 'unconfirmed' && outcome !== 'failed') void fetchSessions();
    },
    [revokeOne, fetchSessions],
  );

  const confirmRevoke = (sid: string) =>
    Alert.alert(
      t('settings.accountScreen.sessions.revokeConfirmTitle'),
      t('settings.accountScreen.sessions.revokeConfirmBody'),
      [
        { text: t('common.cancel'), style: 'cancel' },
        {
          text: t('settings.accountScreen.sessions.revoke'),
          style: 'destructive',
          onPress: () => void revokeRow(sid),
        },
      ],
    );

  const signOutOthers = useCallback(async () => {
    const targets = (sessions ?? []).filter((s) => !s.current && !revoking.has(s.id));
    if (!targets.length) return;
    setBulkBusy(true);
    setBulkSummary(null);
    setListNotice(null);
    const settled = { revoked: 0, alreadyGone: 0, failed: 0, unconfirmed: 0 };
    for (const s of targets) {
      if (signal.aborted) break;
      if (!guard(s.id)) continue; // an individual revoke already owns this sid
      setRow(s.id, 'revoking');
      const outcome = await revokeOne(s.id);
      settled[outcome] += 1;
      release(s.id);
      setRow(s.id, outcome === 'revoked' || outcome === 'alreadyGone' ? null : outcome);
    }
    setBulkBusy(false);
    const done = settled.revoked + settled.alreadyGone;
    const pending = settled.failed + settled.unconfirmed;
    if (pending === 0) setListNotice('revoked');
    else {
      setListNotice('bulk');
      setBulkSummary({ done, pending });
    }
    void fetchSessions();
  }, [sessions, revoking, revokeOne, fetchSessions, signal]);

  const confirmSignOutOthers = () =>
    Alert.alert(
      t('settings.accountScreen.sessions.signOutOthersTitle'),
      t('settings.accountScreen.sessions.signOutOthersBody'),
      [
        { text: t('common.cancel'), style: 'cancel' },
        {
          text: t('settings.accountScreen.sessions.signOutOthers'),
          style: 'destructive',
          onPress: () => void signOutOthers(),
        },
      ],
    );

  /* ---------------------------------- states ---------------------------------- */

  if (auth.status === 'guest' || auth.status === 'loading' || !auth.user) {
    return (
      <Screen scroll>
        {auth.status === 'loading' ? (
          <LoadingState />
        ) : (
          <Card>
            <AppText variant="body" color="textSecondary">
              {t('settings.account.guestHint')}
            </AppText>
            <Button
              title={t('settings.account.signInCta')}
              style={styles.action}
              onPress={() => router.push('/login' as Href, { withAnchor: true })}
            />
          </Card>
        )}
      </Screen>
    );
  }

  const others = (sessions ?? []).filter((s) => !s.current);

  return (
    <Screen scroll>
      {auth.status === 'degraded' ? (
        <Card>
          <AppText variant="body" color="textSecondary">
            {t('settings.account.offlineHint')}
          </AppText>
        </Card>
      ) : null}

      {/* ------------------------------ profile ------------------------------ */}
      <Card>
        <View style={styles.sectionHeader}>
          <AppText variant="heading">{t('settings.accountScreen.profile.title')}</AppText>
          {auth.profileStale ? (
            <Badge label={t('settings.accountScreen.profile.stale')} variant="neutral" />
          ) : null}
        </View>
        {profileState === 'loading' ? (
          <LoadingState />
        ) : profileState === 'error' ? (
          <ErrorState
            title={t('settings.accountScreen.profile.loadError')}
            onRetry={() => {
              setProfileState('loading');
              void refreshProfile();
            }}
            retryTitle={t('common.retry')}
          />
        ) : (
          <View style={styles.sectionBody}>
            <AppText variant="body" color="textSecondary">
              {auth.user.email}
            </AppText>
            {editing ? (
              <View style={styles.editRow}>
                <TextInput
                  label={t('settings.accountScreen.profile.displayName')}
                  value={draft}
                  onChangeText={setDraft}
                  maxLength={80}
                  editable={!saving}
                  error={
                    saveNotice === 'failed' ? t('settings.accountScreen.profile.error') : undefined
                  }
                  accessibilityLiveRegion="polite"
                />
                <View style={styles.buttonRow}>
                  <Button
                    title={t('settings.accountScreen.profile.save')}
                    loading={saving}
                    onPress={() => void save()}
                  />
                  <Button
                    title={t('common.cancel')}
                    variant="ghost"
                    disabled={saving}
                    onPress={() => {
                      setEditing(false);
                      setSaveNotice(null);
                    }}
                  />
                </View>
              </View>
            ) : (
              <View style={styles.nameRow}>
                <AppText variant="heading">{auth.user.displayName}</AppText>
                <Button
                  title={t('settings.accountScreen.profile.edit')}
                  variant="secondary"
                  onPress={() => {
                    setDraft(auth.user!.displayName);
                    setSaveNotice(null);
                    setEditing(true);
                  }}
                />
              </View>
            )}
            {saveNotice === 'saved' && !auth.unresolvedWrites ? (
              <AppText variant="caption" style={styles.notice} accessibilityLiveRegion="polite">
                {t('settings.accountScreen.profile.saved')}
              </AppText>
            ) : null}
            {saveNotice === 'savedQualified' || saveNotice === 'unconfirmed' ? (
              <View style={styles.noticeBlock} accessibilityLiveRegion="polite">
                <AppText variant="caption">
                  {t(
                    saveNotice === 'savedQualified'
                      ? 'settings.accountScreen.profile.savedQualified'
                      : 'settings.accountScreen.profile.unconfirmed',
                  )}
                </AppText>
                <Button
                  title={t('settings.accountScreen.profile.checkAgain')}
                  variant="secondary"
                  style={styles.action}
                  onPress={() => void refreshProfile()}
                />
              </View>
            ) : null}
            {saveNotice === 'blocked' ? (
              <View style={styles.noticeBlock} accessibilityLiveRegion="polite">
                <AppText variant="caption">{t('settings.accountScreen.profile.blocked')}</AppText>
                <View style={styles.buttonRow}>
                  <Button
                    title={t('settings.accountScreen.profile.checkAgain')}
                    variant="secondary"
                    onPress={() => void refreshProfile()}
                  />
                  <Button
                    title={t('settings.accountScreen.profile.saveAnyway')}
                    variant="ghost"
                    loading={saving}
                    onPress={() => void save(true)}
                  />
                </View>
              </View>
            ) : null}
            {auth.unresolvedWrites && saveNotice === 'saved' ? (
              <AppText variant="caption" accessibilityLiveRegion="polite" style={styles.notice}>
                {t('settings.accountScreen.profile.savedQualified')}
              </AppText>
            ) : null}
          </View>
        )}
      </Card>

      {/* ------------------------------ sessions ------------------------------ */}
      <Card>
        <View style={styles.sectionHeader}>
          <AppText variant="heading">{t('settings.accountScreen.sessions.title')}</AppText>
          <Button
            title={t('settings.accountScreen.sessions.refresh')}
            variant="ghost"
            onPress={() => void fetchSessions()}
          />
        </View>
        {sessionsState === 'loading' ? (
          <LoadingState />
        ) : sessionsState === 'error' ? (
          <ErrorState
            title={t('settings.accountScreen.sessions.error')}
            message={
              auth.status === 'degraded' ? t('settings.accountScreen.sessions.offline') : undefined
            }
            onRetry={() => void fetchSessions()}
            retryTitle={t('common.retry')}
          />
        ) : (
          <View style={styles.sectionBody}>
            {(sessions ?? []).map((s) => (
              <SessionRow
                key={s.id}
                session={s}
                outcome={rowOutcome[s.id]}
                revoking={revoking.has(s.id)}
                onRevoke={confirmRevoke}
              />
            ))}
            {others.length === 0 ? (
              <EmptyState title={t('settings.accountScreen.sessions.noOthers')} />
            ) : (
              <Button
                title={t('settings.accountScreen.sessions.signOutOthers')}
                variant="secondary"
                loading={bulkBusy}
                style={styles.action}
                onPress={confirmSignOutOthers}
              />
            )}
            {listNotice === 'revoked' || listNotice === 'alreadyGone' ? (
              <AppText variant="caption" accessibilityLiveRegion="polite" style={styles.notice}>
                {t(
                  listNotice === 'revoked'
                    ? 'settings.accountScreen.sessions.revoked'
                    : 'settings.accountScreen.sessions.alreadyGone',
                )}
              </AppText>
            ) : null}
            {listNotice === 'bulk' && bulkSummary ? (
              <AppText variant="caption" accessibilityLiveRegion="polite" style={styles.notice}>
                {t('settings.accountScreen.sessions.bulkSummary', {
                  done: String(bulkSummary.done),
                  pending: String(bulkSummary.pending),
                })}
              </AppText>
            ) : null}
          </View>
        )}
      </Card>
    </Screen>
  );
}

const styles = StyleSheet.create({
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  sectionBody: { marginTop: spacing.md, gap: spacing.sm },
  nameRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  editRow: { gap: spacing.sm },
  buttonRow: { flexDirection: 'row', gap: spacing.sm },
  notice: { marginTop: spacing.xs },
  noticeBlock: { marginTop: spacing.xs, gap: spacing.sm },
  action: { marginTop: spacing.sm },
});
