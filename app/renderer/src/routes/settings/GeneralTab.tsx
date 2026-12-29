import * as React from 'react';
import { ExternalLink, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { GoogleCalendarIcon } from '@/components/ui/google-calendar-icon';
import { OutlookIcon } from '@/components/ui/outlook-icon';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { cn, isLinux, isMac } from '@/lib/utils';
import { DEFAULT_RECORD_ACCELERATOR, formatAccelerator } from '@/lib/accelerator';
import { RecordShortcutRow } from './RecordShortcutRow';
import { CallerIdRow } from './CallerIdRow';
import { useTheme } from '@/hooks/useTheme';
import {
  useAutoDetectMeetingsSetting,
  useAutoInstallWhenIdleSetting,
  useAutoOpenMeetingsSetting,
  useDockIconSetting,
  useKeepRunningSetting,
  useLaunchOnLoginSetting,
  useLaunchOnLoginSupported,
  useMicrophoneSetting,
  useNotificationsSetting,
  usePremeetingNotificationsSetting,
  useRecordHotkeySetting,
  useSetAutoDetectMeetings,
  useSetAutoInstallWhenIdle,
  useSetAutoOpenMeetings,
  useSetDockIcon,
  useSetKeepRunning,
  useSetLaunchOnLogin,
  useSetSpellcheck,
  useSpellcheckSetting,
  useSetMicrophone,
  useSetNotifications,
  useSetRecordHotkey,
  useSetPremeetingNotifications,
  useSetShowMenuBarIcon,
  useSetSilenceAutoStopEnabled,
  useSetSilenceAutoStopMinutes,
  useSetSystemAudio,
  useSetUserName,
  useShowMenuBarIconSetting,
  useSilenceAutoStopSetting,
  useSystemAudioSetting,
  useSystemAudioSupport,
  useUserName,
} from '@/hooks/useSettings';
import { useAudioInputDevices } from '@/hooks/useAudioInputDevices';
import { SYSTEM_DEFAULT_MICROPHONE } from '@/lib/microphone';
import {
  useGoogleCalendarAuth,
  useOutlookCalendarAuth,
} from '@/hooks/useCalendarEvents';
import { COMPACT_BTN, COMPACT_INPUT, COMPACT_TRIGGER, SectionHeading, SettingRow, SubSettings } from './primitives';
import { t } from '@/i18n';
import type { AutoOpenMode, AutoOpenProvider } from '@/lib/ipc';
import { AutoRecordRow } from './AutoRecordRow';

// No choice: Auto detect on Linux, the system default elsewhere.
const DEFAULT_MIC_VALUE = 'default';
const LEAD_PRESETS = [0, 1, 2, 5];
const MAX_LEAD_MINUTES = 30;
const OPEN_PROVIDERS: AutoOpenProvider[] = ['meet', 'zoom', 'teams'];

export function GeneralTab() {
  const autoStopDescriptionId = React.useId();
  const { theme, setTheme } = useTheme();
  const notifications = useNotificationsSetting();
  const setNotifications = useSetNotifications();
  const premeetingNotifications = usePremeetingNotificationsSetting();
  const setPremeetingNotifications = useSetPremeetingNotifications();
  const systemAudio = useSystemAudioSetting();
  const setSystemAudio = useSetSystemAudio();
  const systemAudioSupport = useSystemAudioSupport();
  const systemAudioDescription = (() => {
    if (systemAudioSupport.data && !systemAudioSupport.data.supported) {
      return t('settings.general.systemAudio.unsupported', {
        osVersion: systemAudioSupport.data.osVersion || t('settings.general.olderVersion'),
      });
    }
    return t('settings.general.systemAudio.description');
  })();
  const autoDetect = useAutoDetectMeetingsSetting();
  const setAutoDetect = useSetAutoDetectMeetings();
  // Auto-detect needs macOS 14+ (the mic-monitor binary only has a reliable
  // per-app signal there — see #116) or PipeWire on Linux. Mirror main's
  // isAutoDetectSupported() exactly so the toggle isn't a no-op-but-enabled
  // control: Windows, darwin < 14 and Linux without PipeWire are unsupported. While the probe is loading (data undefined) we
  // don't disable (matching the other rows); a darwin osVersion that won't parse
  // stays permissive (a real 14+ user must never lose the feature over a hiccup).
  const autoDetectSupported = (() => {
    const data = systemAudioSupport.data;
    if (!data) return true; // probe still loading — don't disable prematurely
    // Linux watches PipeWire, the same requirement as system audio.
    if (data.platform === 'linux') return data.supported === true;
    if (data.platform !== 'darwin') return false; // macOS and Linux only
    const major = parseInt(String(data.osVersion).split('.')[0], 10);
    if (!Number.isFinite(major)) return true; // permissive on parse failure
    return major >= 14;
  })();
  const launchOnLogin = useLaunchOnLoginSetting();
  const setLaunchOnLogin = useSetLaunchOnLogin();
  const launchSupported = useLaunchOnLoginSupported();
  const autoInstallWhenIdle = useAutoInstallWhenIdleSetting();
  const setAutoInstallWhenIdle = useSetAutoInstallWhenIdle();
  const recordHotkey = useRecordHotkeySetting();
  const setRecordHotkey = useSetRecordHotkey();
  const recordAccel = formatAccelerator(recordHotkey.data?.accelerator ?? DEFAULT_RECORD_ACCELERATOR);
  const silenceAutoStop = useSilenceAutoStopSetting();
  const setSilenceAutoStopEnabled = useSetSilenceAutoStopEnabled();
  const setSilenceAutoStopMinutes = useSetSilenceAutoStopMinutes();
  const autoOpen = useAutoOpenMeetingsSetting();
  const setAutoOpen = useSetAutoOpenMeetings();
  const [customLead, setCustomLead] = React.useState(false);
  const [leadDraft, setLeadDraft] = React.useState(String(autoOpen.data?.leadMinutes ?? 1));
  const leadEditingRef = React.useRef(false);
  const skipLeadCommitRef = React.useRef(false);
  const leadInputRef = React.useRef<HTMLInputElement>(null);
  const focusLeadOnCloseRef = React.useRef(false);
  const keepRunning = useKeepRunningSetting();
  const setKeepRunning = useSetKeepRunning();
  const spellcheck = useSpellcheckSetting();
  const setSpellcheck = useSetSpellcheck();
  const dockIcon = useDockIconSetting();
  const setDockIcon = useSetDockIcon();
  const menuBarIcon = useShowMenuBarIconSetting();
  const setMenuBarIcon = useSetShowMenuBarIcon();
  const microphone = useMicrophoneSetting();
  const setMicrophone = useSetMicrophone();
  const audioInputDevices = useAudioInputDevices();
  const savedMicrophone = microphone.data?.device_id ?? DEFAULT_MIC_VALUE;
  const isSystemDefault = savedMicrophone === SYSTEM_DEFAULT_MICROPHONE;
  const google = useGoogleCalendarAuth();
  const outlook = useOutlookCalendarAuth();
  const userName = useUserName();
  const setUserName = useSetUserName();
  const [nameDraft, setNameDraft] = React.useState('');
  const nameSeededRef = React.useRef(false);
  // Tracks in-flight typing so a late initial fetch can't clobber the user's
  // draft. Set on the first edit, and released again by persistName on blur —
  // the danger window is only mount → first commit, so once the edit is
  // committed the seeding effect is free to re-sync from userName.data.
  const nameDirtyRef = React.useRef(false);
  // Wait for the real query (not the sessionStorage placeholder) before
  // seeding — otherwise we lock onto a stale empty string and ignore the
  // canonical value when it arrives from disk.
  React.useEffect(() => {
    if (nameSeededRef.current) return;
    if (nameDirtyRef.current) return;
    if (userName.isPending || userName.isPlaceholderData) return;
    if (userName.data !== undefined) {
      setNameDraft(userName.data);
      nameSeededRef.current = true;
    }
  }, [userName.data, userName.isPending, userName.isPlaceholderData]);
  const persistName = () => {
    const trimmed = nameDraft.trim();
    if (trimmed !== (userName.data ?? '')) {
      setUserName.mutate(trimmed);
    }
    // The editing session is over (committed on blur/Enter), so there's no more
    // in-flight typing to protect. Release the dirty guard so the seeding effect
    // can re-sync from any later userName.data change — the backend's canonical
    // value, or a refetch after the mutation invalidates. Otherwise a no-op
    // commit (draft equal to the not-yet-resolved placeholder) would leave the
    // guard stuck and the field stranded on a stale/blank draft.
    nameDirtyRef.current = false;
  };

  const calendarConnected =
    google.status.data?.connected || outlook.status.data?.connected;
  const openMode = autoOpen.data?.mode ?? 'off';
  const leadMinutes = autoOpen.data?.leadMinutes ?? 1;
  const leadIsCustom = customLead || !LEAD_PRESETS.includes(leadMinutes);
  React.useEffect(() => {
    if (!leadEditingRef.current) setLeadDraft(String(leadMinutes));
  }, [leadMinutes]);
  const commitLead = () => {
    leadEditingRef.current = false;
    if (skipLeadCommitRef.current) {
      skipLeadCommitRef.current = false;
      return;
    }
    const raw = leadDraft.trim();
    const n = Math.round(Number(raw));
    if (raw === '' || !Number.isFinite(n)) {
      setLeadDraft(String(leadMinutes));
      return;
    }
    const clamped = Math.min(MAX_LEAD_MINUTES, Math.max(0, n));
    setLeadDraft(String(clamped));
    if (clamped !== leadMinutes) setAutoOpen.mutate({ lead_minutes: clamped });
  };
  const selectedProviders = autoOpen.data?.providers ?? [];
  const toggleProvider = (id: AutoOpenProvider, on: boolean) => {
    setAutoOpen.mutate({
      providers: on ? [...selectedProviders, id] : selectedProviders.filter((p) => p !== id),
    });
  };
  const providerLabels: Record<AutoOpenProvider, string> = {
    meet: t('settings.general.openMeetings.meet'),
    zoom: t('settings.general.openMeetings.zoom'),
    teams: t('settings.general.openMeetings.teams'),
  };
  const calendarProvider = google.status.data?.connected
    ? t('settings.general.provider.google')
    : outlook.status.data?.connected
      ? t('settings.general.provider.outlook')
      : null;
  // Only populated for connections made after the email-capture change —
  // pre-existing connections fall back to the provider name below.
  const calendarEmail = google.status.data?.connected
    ? google.status.data.email
    : outlook.status.data?.connected
      ? outlook.status.data.email
      : null;

  const [oauth, setOauth] = React.useState<
    | {
        provider: 'google' | 'outlook';
        state: 'pending' | 'error';
        message?: string;
      }
    | null
  >(null);

  React.useEffect(() => {
    if (!oauth) return;
    if (oauth.provider === 'google' && google.status.data?.connected) {
      setOauth(null);
    }
    if (oauth.provider === 'outlook' && outlook.status.data?.connected) {
      setOauth(null);
    }
  }, [oauth, google.status.data?.connected, outlook.status.data?.connected]);

  // Synchronous in-flight lock. react-query's isPending only flips true on the
  // NEXT render, so two clicks handled in the same tick both read a stale
  // false and slip past an isPending-based guard; a ref set before the first
  // mutate closes that exact window. The token distinguishes attempts so a
  // superseded attempt's settle (a cancel or a newer startConnect took over)
  // can't release a still-active attempt's lock.
  const connectingRef = React.useRef(false);
  const connectTokenRef = React.useRef(0);

  const startConnect = async (provider: 'google' | 'outlook') => {
    if (connectingRef.current) return;
    connectingRef.current = true;
    const token = ++connectTokenRef.current;
    setOauth({ provider, state: 'pending' });
    try {
      if (provider === 'google') await google.connect.mutateAsync();
      else await outlook.connect.mutateAsync();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // A user-initiated Cancel rejects the connect mutation with "Cancelled"
      // (see useGoogleCalendarAuth/useOutlookCalendarAuth) — not an error to
      // surface back to the user.
      if (message === 'Cancelled') return;
      // Only surface the error if THIS attempt is still the active one. The
      // token check catches a cancel-then-immediate-retry of the same provider,
      // where a newer attempt is also `pending`/same-provider — provider+state
      // alone can't tell the stale rejection apart from the fresh dialog. It
      // also covers a dismissed dialog or a switch to a different provider.
      setOauth((current) =>
        connectTokenRef.current === token &&
        current?.provider === provider &&
        current.state === 'pending'
          ? { provider, state: 'error', message }
          : current,
      );
    } finally {
      // Release only if this is still the active attempt — a cancel or a newer
      // startConnect may have superseded it and now owns the lock.
      if (connectTokenRef.current === token) connectingRef.current = false;
    }
  };

  const cancelConnect = () => {
    // Abort the in-flight handshake so we don't leak a loopback OAuth server
    // that could silently complete the connection (and save tokens) after the
    // user has already backed out of the dialog.
    if (oauth?.state === 'pending') {
      if (oauth.provider === 'google') google.cancel.mutate();
      else outlook.cancel.mutate();
    }
    // Release the lock immediately so the user can retry or switch providers
    // without waiting for the abandoned mutation to reject.
    connectingRef.current = false;
    setOauth(null);
  };

  // Both the menu bar icon and the dock icon are ways back into a hidden
  // window (see Sidebar's requestSingleInstanceLock recovery via
  // Applications/Spotlight relaunch) — hiding both isn't blocked, just
  // called out, since it's easy to miss that the recovery path still works.
  const bothIconsHidden = (dockIcon.data ?? false) && !(menuBarIcon.data ?? true);

  return (
    <section data-settings-tab="general">
      <SettingRow
        label={t('settings.general.name.label')}
        description={t('settings.general.name.description')}
      >
        <Input
          value={nameDraft}
          onChange={(e) => {
            nameDirtyRef.current = true;
            setNameDraft(e.target.value);
          }}
          onBlur={persistName}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              // Just blur — onBlur runs persistName, so calling it directly
              // here would queue a duplicate setUserName mutation.
              (e.target as HTMLInputElement).blur();
            }
          }}
          placeholder={t('settings.general.name.placeholder')}
          autoComplete="given-name"
          className="h-[30px] w-[180px] rounded-[6px] bg-[color:var(--surface-raised)] text-[13px]"
          data-testid="user-name-input"
        />
      </SettingRow>

      <SettingRow
        label={t('settings.general.appearance')}
        description={t('settings.general.chooseLightDark')}
        noBorder
      >
        <Select
          value={theme}
          onValueChange={(v) => setTheme(v as 'light' | 'dark' | 'system')}
        >
          <SelectTrigger
            className={COMPACT_TRIGGER}
            data-testid="theme-select"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="system">{t('settings.general.system')}</SelectItem>
            <SelectItem value="light">{t('settings.general.light')}</SelectItem>
            <SelectItem value="dark">{t('settings.general.dark')}</SelectItem>
          </SelectContent>
        </Select>
      </SettingRow>

      <SectionHeading>{t('settings.general.calendar')}</SectionHeading>

      <SettingRow
        label={t('settings.general.calendar.label')}
        description={
          calendarConnected
            ? t('settings.general.calendar.connectedTo', { account: calendarEmail || calendarProvider })
            : t('settings.general.calendar.description')
        }
        noBorder
      >
        {calendarConnected ? (
          <Button
            variant="outline"
            size="sm"
            className={COMPACT_BTN}
            onClick={() => {
              if (google.status.data?.connected) google.disconnect.mutate();
              else outlook.disconnect.mutate();
            }}
          >
            {google.status.data?.connected ? (
              <GoogleCalendarIcon size={13} />
            ) : (
              <OutlookIcon size={13} />
            )}
            {t('settings.general.disconnect')}
          </Button>
        ) : (
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              className={COMPACT_BTN}
              onClick={() => void startConnect('google')}
            >
              <GoogleCalendarIcon size={13} />
              {t('settings.general.provider.google')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className={COMPACT_BTN}
              onClick={() => void startConnect('outlook')}
            >
              <OutlookIcon size={13} />
              {t('settings.general.provider.outlook')}
            </Button>
          </div>
        )}
      </SettingRow>

      <OAuthPrompt
        state={oauth}
        onClose={cancelConnect}
        onRetry={() => oauth && void startConnect(oauth.provider)}
      />

      <SectionHeading>{t('settings.general.whenMeetingStarts')}</SectionHeading>

      <SettingRow
        label={t('settings.general.scheduledMeetings')}
        description={t('settings.general.showNotificationBefore')}
      >
        <Switch
          checked={premeetingNotifications.data ?? true}
          onCheckedChange={(v) => setPremeetingNotifications.mutate(v)}
          disabled={premeetingNotifications.data === undefined}
        />
      </SettingRow>

      {calendarConnected && (
        <>
          <SettingRow
            label={t('settings.general.openMeetings')}
            description={openMode === 'auto'
              ? `${t('settings.general.openMeetings.description')} ${t('settings.general.openMeetings.guardHint')}`
              : t('settings.general.openMeetings.description')}
            descriptionId="open-meetings-description"
          >
            <Select
              value={openMode}
              onValueChange={(v) => setAutoOpen.mutate({ mode: v as AutoOpenMode })}
              disabled={autoOpen.data === undefined}
            >
              <SelectTrigger
                className="h-8 w-40 text-sm"
                aria-label={t('settings.general.openMeetings')}
                aria-describedby="open-meetings-description"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="off">{t('settings.general.openMeetings.off')}</SelectItem>
                <SelectItem value="ask">{t('settings.general.openMeetings.ask')}</SelectItem>
                <SelectItem value="auto">{t('settings.general.openMeetings.auto')}</SelectItem>
              </SelectContent>
            </Select>
          </SettingRow>

          {openMode !== 'off' && (
            <SubSettings divider>
              <SettingRow
                label={t('settings.general.openMeetings.when')}
                description={t('settings.general.openMeetings.whenDescription')}
                descriptionId="open-meetings-when-description"
              >
                <div className="flex items-center gap-2">
                  <Select
                    value={leadIsCustom ? 'custom' : String(leadMinutes)}
                    onValueChange={(v) => {
                      if (v === 'custom') {
                        setLeadDraft(String(leadMinutes));
                        setCustomLead(true);
                        focusLeadOnCloseRef.current = true;
                        return;
                      }
                      setCustomLead(false);
                      setAutoOpen.mutate({ lead_minutes: Number(v) });
                    }}
                    disabled={autoOpen.data === undefined}
                  >
                    <SelectTrigger
                      className="h-8 w-40 text-sm"
                      aria-label={t('settings.general.openMeetings.when')}
                      aria-describedby="open-meetings-when-description"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    {/* Radix returns focus to the trigger on close; send it to the new input instead. */}
                    <SelectContent
                      onCloseAutoFocus={(e) => {
                        if (!focusLeadOnCloseRef.current) return;
                        focusLeadOnCloseRef.current = false;
                        e.preventDefault();
                        leadInputRef.current?.focus();
                      }}
                    >
                      {LEAD_PRESETS.map((m) => (
                        <SelectItem key={m} value={String(m)}>
                          {m === 0
                            ? t('settings.general.openMeetings.atStart')
                            : m === 1
                              ? t('settings.general.openMeetings.oneMinuteBefore')
                              : t('settings.general.openMeetings.minutesBefore', { minutes: m })}
                        </SelectItem>
                      ))}
                      <SelectItem value="custom">{t('settings.general.openMeetings.custom')}</SelectItem>
                    </SelectContent>
                  </Select>
                  {leadIsCustom && (
                    <Input
                      type="number"
                      size="sm"
                      min={0}
                      max={MAX_LEAD_MINUTES}
                      ref={leadInputRef}
                      className={cn(COMPACT_INPUT, 'w-16')}
                      aria-label={t('settings.general.openMeetings.customAria')}
                      value={leadDraft}
                      onFocus={() => {
                        leadEditingRef.current = true;
                      }}
                      onChange={(e) => setLeadDraft(e.target.value)}
                      onBlur={commitLead}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') e.currentTarget.blur();
                        if (e.key === 'Escape') {
                          skipLeadCommitRef.current = true;
                          setLeadDraft(String(leadMinutes));
                          e.currentTarget.blur();
                        }
                      }}
                    />
                  )}
                  {leadIsCustom && (
                    <span className="text-[13px]" style={{ color: 'var(--fg-2)' }}>
                      {t('settings.general.openMeetings.minutesUnit')}
                    </span>
                  )}
                </div>
              </SettingRow>

              <SettingRow
                label={t('settings.general.openMeetings.onlyFor')}
                description={t('settings.general.openMeetings.onlyForHint')}
                descriptionId="open-meetings-only-for-description"
                align="start"
              >
                <div
                  role="group"
                  aria-label={t('settings.general.openMeetings.onlyForAria')}
                  aria-describedby="open-meetings-only-for-description"
                  className="flex flex-col gap-2"
                >
                  <label className="flex items-center justify-between gap-4 text-[13px]">
                    {t('settings.general.openMeetings.anyLink')}
                    <Switch
                      checked={selectedProviders.length === 0}
                      onCheckedChange={(v) => {
                        setAutoOpen.mutate({ providers: v ? [] : [...OPEN_PROVIDERS] });
                      }}
                      disabled={autoOpen.data === undefined}
                    />
                  </label>
                  {OPEN_PROVIDERS.map((id) => {
                    const isLast = selectedProviders.length === 1 && selectedProviders[0] === id;
                    return (
                      <label key={id} className="flex items-center justify-between gap-4 text-[13px]">
                        {providerLabels[id]}
                        <Switch
                          checked={selectedProviders.includes(id)}
                          onCheckedChange={(v) => toggleProvider(id, v)}
                          disabled={autoOpen.data === undefined || isLast}
                          title={isLast ? t('settings.general.openMeetings.keepOne') : undefined}
                        />
                      </label>
                    );
                  })}
                </div>
              </SettingRow>

              <SettingRow
                label={t('settings.general.openMeetings.accepted')}
                description={t('settings.general.openMeetings.acceptedDescription')}
                descriptionId="open-meetings-accepted-description"
                noBorder
              >
                <Switch
                  aria-label={t('settings.general.openMeetings.accepted')}
                  aria-describedby="open-meetings-accepted-description"
                  checked={autoOpen.data?.acceptedOnly ?? true}
                  onCheckedChange={(v) => setAutoOpen.mutate({ accepted_only: v })}
                  disabled={autoOpen.data === undefined}
                />
              </SettingRow>
            </SubSettings>
          )}
        </>
      )}

      <SettingRow
        label={t('settings.general.autoDetectedMeetings')}
        description={
          autoDetectSupported
            ? t('settings.general.autoDetect.description')
            : systemAudioSupport.data?.platform === 'linux'
              ? t('settings.general.autoDetect.requiresPipewire')
              : systemAudioSupport.data?.osVersion
                ? t('settings.general.autoDetect.requiresMacosWithVersion', {
                    osVersion: systemAudioSupport.data.osVersion,
                  })
                : t('settings.general.autoDetect.requiresMacos')
        }
      >
        <Switch
          checked={autoDetectSupported && (autoDetect.data ?? true)}
          onCheckedChange={(v) => setAutoDetect.mutate(v)}
          disabled={autoDetect.data === undefined || !autoDetectSupported}
        />
      </SettingRow>

      {/* Both act on what meeting detection detects, so they sit under it. */}
      <SubSettings>
        <AutoRecordRow
          detectionSupported={autoDetectSupported}
          detectionOn={autoDetectSupported && autoDetect.data === true}
          linux={systemAudioSupport.data?.platform === 'linux'}
        />
        <CallerIdRow />
      </SubSettings>

      <SectionHeading>{t('settings.general.afterMeeting')}</SectionHeading>

      <SettingRow
        label={t('settings.general.postMeetingNotifications')}
        description={t('settings.general.notifyWhenNotes')}
        noBorder
      >
        <Switch
          checked={notifications.data ?? false}
          onCheckedChange={(v) => setNotifications.mutate(v)}
          disabled={notifications.data === undefined}
        />
      </SettingRow>

      <SectionHeading>{t('settings.general.recording')}</SectionHeading>

      <SettingRow
        label={t('settings.general.microphone')}
        description={isLinux ? t('settings.general.whichInputDeviceLinux') : t('settings.general.whichInputDevice')}
      >
        <Select
          value={isSystemDefault && !isLinux ? DEFAULT_MIC_VALUE : savedMicrophone}
          onValueChange={(deviceId) => {
            if (deviceId === DEFAULT_MIC_VALUE || deviceId === SYSTEM_DEFAULT_MICROPHONE) {
              setMicrophone.mutate({ deviceId, label: '' });
              return;
            }
            const device = audioInputDevices.find((d) => d.deviceId === deviceId);
            // Re-selecting the already-pinned-but-disconnected device (the
            // synthetic SelectItem below) won't be found in audioInputDevices
            // — fall back to its already-known stored label instead of
            // overwriting it with an empty string.
            const label =
              device?.label ??
              (deviceId === microphone.data?.device_id ? microphone.data?.label ?? '' : '');
            setMicrophone.mutate({ deviceId, label });
          }}
          disabled={microphone.data === undefined}
        >
          <SelectTrigger className="h-8 w-56 text-sm" data-testid="microphone-select">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {isLinux && <SelectItem value={DEFAULT_MIC_VALUE}>{t('settings.general.autoDetect')}</SelectItem>}
            <SelectItem value={isLinux ? SYSTEM_DEFAULT_MICROPHONE : DEFAULT_MIC_VALUE}>
              {t('settings.general.systemDefault')}
            </SelectItem>
            {audioInputDevices.map((d, i) => (
              <SelectItem key={d.deviceId} value={d.deviceId}>
                {d.label || t('settings.general.microphoneNumber', { number: i + 1 })}
              </SelectItem>
            ))}
            {/* The selected device was unplugged / isn't in the current device
                list — keep it selectable so the dropdown doesn't silently jump
                back to "System Default" out from under the user. */}
            {microphone.data?.device_id && !isSystemDefault &&
              !audioInputDevices.some((d) => d.deviceId === microphone.data?.device_id) && (
                <SelectItem value={microphone.data.device_id}>
                  {microphone.data.label || t('settings.general.unknownDeviceDisconnected')}
                </SelectItem>
              )}
          </SelectContent>
        </Select>
      </SettingRow>

      {/* macOS only: chooses mic-only vs mic+system. Windows and Linux always
          record mic+system (toggle hidden), so this control isn't shown
          there. */}
      {isMac && (
        <SettingRow label={t('settings.general.recordSystemAudio')} description={systemAudioDescription}>
          <Switch
            checked={(systemAudio.data ?? true) && (systemAudioSupport.data?.supported ?? true)}
            onCheckedChange={(v) => setSystemAudio.mutate(v)}
            disabled={systemAudio.data === undefined || systemAudioSupport.data?.supported === false}
          />
        </SettingRow>
      )}

      <SettingRow
        label={t('settings.general.autoStopSilence')}
        description={t('settings.general.endRecordingStart')}
        descriptionId={autoStopDescriptionId}
        noBorder
      >
        <div className="flex items-center gap-3">
          <Select
            value={String(silenceAutoStop.data?.minutes ?? 2)}
            onValueChange={(v) => setSilenceAutoStopMinutes.mutate(Number(v))}
            disabled={
              silenceAutoStop.data === undefined || silenceAutoStop.data.enabled === false
            }
          >
            {/* Neither control is the row's direct child, so SettingRow
                cannot name or describe them. */}
            <SelectTrigger
              aria-label={t('settings.general.autoStopSilence.duration')}
              aria-describedby={autoStopDescriptionId}
              className="h-8 w-28 text-sm"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(silenceAutoStop.data?.supportedMinutes ?? [2, 5, 10, 15, 30]).map((m) => (
                <SelectItem key={m} value={String(m)}>
                  {t('settings.general.silenceMinutes', { minutes: m })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Switch
            aria-label={t('settings.general.autoStopSilence')}
            aria-describedby={autoStopDescriptionId}
            checked={silenceAutoStop.data?.enabled ?? true}
            onCheckedChange={(v) => setSilenceAutoStopEnabled.mutate(v)}
            disabled={silenceAutoStop.data === undefined}
          />
        </div>
      </SettingRow>

      <SectionHeading>{t('settings.general.systemSection')}</SectionHeading>

      <SettingRow
        label={t('settings.general.launchLogin')}
        description={
          launchSupported === false
            ? t('settings.general.launchLoginUnsupported')
            : isMac
              ? t('settings.general.startStenoAutomatically')
              : t('settings.general.startStenoAutomaticallyTray')
        }
      >
        <Switch
          checked={launchSupported !== false && (launchOnLogin.data ?? true)}
          onCheckedChange={(v) => setLaunchOnLogin.mutate(v)}
          // One write at a time: a failed write rolls the switch back to the
          // value before it, which is only right if no other write overlapped.
          disabled={
            launchSupported !== true || launchOnLogin.data === undefined || setLaunchOnLogin.isPending
          }
          aria-label={t('settings.general.launchLogin')}
        />
      </SettingRow>

      {!isMac && (
        <SettingRow
          label={t('settings.general.keepRunning')}
          description={t('settings.general.keepRunning.description')}
        >
          <Switch
            checked={keepRunning.data ?? false}
            onCheckedChange={(v) => setKeepRunning.mutate(v)}
            disabled={keepRunning.data === undefined || setKeepRunning.isPending}
          />
        </SettingRow>
      )}

      <SettingRow
        label={t('settings.general.installUpdatesAutomatically')}
        description={
          autoInstallWhenIdle.data?.fromSystem
            ? t('settings.general.whenAppIdleFromSystem')
            : autoInstallWhenIdle.data?.supported === false
              ? t('settings.general.whenAppIdleUnsupported')
              : t('settings.general.whenAppIdle')
        }
      >
        <Switch
          checked={autoInstallWhenIdle.data ? autoInstallWhenIdle.data.enabled && autoInstallWhenIdle.data.supported : true}
          onCheckedChange={(v) => setAutoInstallWhenIdle.mutate(v)}
          disabled={!autoInstallWhenIdle.data?.supported}
        />
      </SettingRow>

      <SettingRow
        label={isMac ? t('settings.general.showMenuBar') : t('settings.general.showSystemTray')}
        description={
          bothIconsHidden
            ? t('settings.general.hideBothIcons')
            : isMac
              ? t('settings.general.showStenoIcon')
              : t('settings.general.showStenoIcon2')
        }
      >
        <Switch
          checked={menuBarIcon.data ?? true}
          onCheckedChange={(v) => setMenuBarIcon.mutate(v)}
          disabled={menuBarIcon.data === undefined}
        />
      </SettingRow>

      {!isMac && (
        <SettingRow
          label={t('settings.general.spellcheck')}
          description={t('settings.general.spellcheck.description')}
        >
          <Switch
            checked={spellcheck.data ?? false}
            onCheckedChange={(v) => setSpellcheck.mutate(v)}
            disabled={spellcheck.data === undefined || setSpellcheck.isPending}
          />
        </SettingRow>
      )}

      {/* The dock is a macOS-only concept and the apply logic in main.js is
          darwin-gated, so this toggle is a no-op off-mac. Hide it entirely on
          Windows/Linux rather than show a broken control. (Unlike the tray
          row above, which is cross-platform — Electron's Tray API covers the
          macOS menu bar and the Windows system tray alike.) */}
      {isMac && (
        <SettingRow
          label={t('settings.general.hideDock.label')}
          description={
            bothIconsHidden
              ? t('settings.general.hideBothIcons')
              : t('settings.general.hideDock.description')
          }
          noBorder
        >
          <Switch
            checked={dockIcon.data ?? false}
            onCheckedChange={(v) => setDockIcon.mutate(v)}
            disabled={dockIcon.data === undefined}
          />
        </SettingRow>
      )}

      <SectionHeading>{t('settings.general.keyboardShortcut')}</SectionHeading>

      <SettingRow
        label={t('settings.general.globalRecordShortcut')}
        description={
          <>
            {t('settings.general.shortcut.description', { shortcut: recordAccel })}
            {recordHotkey.data?.enabled === true &&
              recordHotkey.data.registered === false && (
                <span className="mt-1 block" style={{ color: 'var(--fg-2)' }}>
                  {t('settings.general.couldnTRegister')}
                </span>
              )}
          </>
        }
      >
        <Switch
          checked={recordHotkey.data?.enabled ?? true}
          onCheckedChange={(v) => setRecordHotkey.mutate(v)}
          disabled={recordHotkey.data === undefined}
        />
      </SettingRow>
      <RecordShortcutRow />
    </section>
  );
}

interface OAuthPromptProps {
  state:
    | {
        provider: 'google' | 'outlook';
        state: 'pending' | 'error';
        message?: string;
      }
    | null;
  onClose: () => void;
  onRetry: () => void;
}

function OAuthPrompt({ state, onClose, onRetry }: OAuthPromptProps) {
  const open = !!state;
  const providerName = state?.provider === 'outlook' ? t('settings.general.provider.outlook') : t('settings.general.provider.google');
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md" data-oauth-prompt>
        <DialogHeader>
          <DialogTitle>
            {state?.state === 'error'
              ? t('settings.general.oauth.errorTitle', { provider: providerName })
              : t('settings.general.oauth.connectingTitle', { provider: providerName })}
          </DialogTitle>
          <DialogDescription>
            {state?.state === 'error'
              ? state.message || t('settings.general.oauth.errorFallback')
              : t('settings.general.oauth.waitingHint')}
          </DialogDescription>
        </DialogHeader>

        {state?.state === 'pending' && (
          <div className="flex items-center gap-3 rounded-md border border-border bg-paper-0 p-3 text-sm text-muted-foreground dark:bg-paper-1">
            <Loader2 className="size-4 animate-spin text-foreground" />
            <span className="flex-1">{t('settings.general.oauth.waiting')}</span>
            <ExternalLink className="size-3.5" />
          </div>
        )}

        <DialogFooter>
          {state?.state === 'error' ? (
            <>
              <Button variant="outline" onClick={onClose}>
                {t('settings.general.close')}
              </Button>
              <Button onClick={onRetry}>{t('settings.general.tryAgain')}</Button>
            </>
          ) : (
            <Button variant="outline" onClick={onClose}>
              {t('settings.general.cancel')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
