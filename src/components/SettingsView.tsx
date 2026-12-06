import React, { useState, useEffect, useRef } from 'react';
import {
  Download,
  Upload,
  RotateCcw,
  Check,
  AlertCircle,
  CalendarClock,
  Cloud,
  LogIn,
  LogOut,
  Monitor,
  Sliders,
  Database,
  RefreshCw,
  FileDown,
  Volume2,
  Sun,
  Moon,
  Laptop,
  Smartphone,
  Wifi,
  WifiOff,
  CheckCircle2,
  Palette,
  EyeOff,
  User,
  Camera,
  Trash2,
  X,
  Sparkles,
  Loader2,
  Cpu,
} from 'lucide-react';
import type {
  AccentThemeId,
  AiReasoningEffort,
  AiUsageSnapshot,
  AuthUserSummary,
  ContentWidthMode,
  ExamSettings,
  GateRSyncStatus,
  SyncStatus,
  ThemeMode,
  UiScaleMode,
  UserProfile,
  WarRoomState,
} from '../types';
import { validateBackupJson } from '../utils/gateMath';
import {
  GATE_2027_EXAM_DATES,
  formatBytesCompact,
  playTimerCompletionChime,
} from '../utils/examPolish';
import { getGateRCacheSizeBytes } from '../utils/pyqIndexedDb';
import { ACCENT_THEMES, normalizeAccentThemeId } from '../utils/themeEngine';
import {
  PROFILE_BIO_MAX,
  PROFILE_DISPLAY_NAME_MAX,
  PROFILE_TARGET_GOAL_MAX,
  compressAvatarFileToDataUrl,
  estimateDataUrlBytes,
  resolveEffectiveProfile,
} from '../utils/profileHelpers';

interface SettingsViewProps {
  state: WarRoomState;
  user: AuthUserSummary | null;
  syncStatus: SyncStatus;
  authError: string;
  gaterCount: number;
  gaterSyncStatus: GateRSyncStatus;
  focusProfileToken?: number;
  onSyncGateR: (forceRefresh?: boolean) => Promise<{ ok: boolean; count: number; message: string }>;
  onSignInGoogle: () => void;
  onSignOut: () => void;
  onSetThemeMode: (mode: ThemeMode) => void;
  onSetAccentTheme: (accent: AccentThemeId) => void;
  onToggleSimpleMode: (enabled: boolean) => void;
  onUpdateProfile: (patch: Partial<UserProfile>) => void;
  onUpdateSettings: (patch: Partial<ExamSettings>) => void;
  onImportBackup: (imported: Partial<WarRoomState>) => void;
  onResetAll: () => void;
  onExportStudyReportPdf: () => void;
  pwaInstalled: boolean;
  pwaDismissed: boolean;
  pwaCanPrompt: boolean;
  isOnline: boolean;
  swActive: boolean;
  onTriggerPwaInstall: () => void;
  onDismissPwaInstall: () => void;
  onOpenPwaGuide: () => void;
  aiUsage?: AiUsageSnapshot;
  onResetAiUsage?: () => void;
}

type SettingsTab = 'profile' | 'ai' | 'exam' | 'display' | 'study' | 'data' | 'app';

export const SettingsView: React.FC<SettingsViewProps> = ({
  state,
  user,
  syncStatus,
  authError,
  gaterCount,
  gaterSyncStatus,
  focusProfileToken = 0,
  onSyncGateR,
  onSignInGoogle,
  onSignOut,
  onSetThemeMode,
  onSetAccentTheme,
  onToggleSimpleMode,
  onUpdateProfile,
  onUpdateSettings,
  onImportBackup,
  onResetAll,
  onExportStudyReportPdf,
  pwaInstalled,
  pwaDismissed,
  pwaCanPrompt,
  isOnline,
  swActive,
  onTriggerPwaInstall,
  onDismissPwaInstall,
  onOpenPwaGuide,
  aiUsage,
  onResetAiUsage,
}) => {
  const [activeTab, setActiveTab] = useState<SettingsTab>('profile');
  const avatarFileInputRef = useRef<HTMLInputElement>(null);

  // SubQ Savant connection test state
  const [testingSubq, setTestingSubq] = useState(false);
  const [subqTestResult, setSubqTestResult] = useState<{
    ok: boolean;
    connected: boolean;
    model: string;
    latencyMs: number;
    statusMessage: string;
    hasSubqKey?: boolean;
    hasGeminiFallback?: boolean;
  } | null>(null);

  const effectiveProfile = resolveEffectiveProfile(state.profile, user);
  const [profileDisplayName, setProfileDisplayName] = useState(
    () => state.profile?.displayName || user?.displayName || ''
  );
  const [profileTargetGoal, setProfileTargetGoal] = useState(
    () => state.profile?.targetGoal || ''
  );
  const [profileBio, setProfileBio] = useState(() => state.profile?.bio || '');
  const [profileAvatarDraft, setProfileAvatarDraft] = useState(
    () => state.profile?.avatarDataUrl || ''
  );
  const [avatarStatus, setAvatarStatus] = useState<{ type: 'ok' | 'err'; msg: string } | null>(null);
  const [avatarProcessing, setAvatarProcessing] = useState(false);

  const currentDatePart = state.settings.targetDateIso.slice(0, 10);
  const [dateInput, setDateInput] = useState(currentDatePart);
  const [shiftInput, setShiftInput] = useState<ExamSettings['shift']>(state.settings.shift);
  const [dailyGoalInput, setDailyGoalInput] = useState(String(state.settings.dailyGoalMinutes));
  const [workMins, setWorkMins] = useState(String(state.settings.pomodoroWorkMinutes ?? 50));
  const [shortBreakMins, setShortBreakMins] = useState(
    String(state.settings.pomodoroShortBreakMinutes ?? 10)
  );
  const [longBreakMins, setLongBreakMins] = useState(
    String(state.settings.pomodoroLongBreakMinutes ?? 25)
  );
  const [savedNotice, setSavedNotice] = useState('');
  const [backupStatus, setBackupStatus] = useState<{ type: 'ok' | 'err'; msg: string } | null>(
    null
  );
  const [confirmReset, setConfirmReset] = useState(false);
  const [cacheInfo, setCacheInfo] = useState<{ bytes: number; count: number; syncedAt: string | null }>({
    bytes: 0,
    count: gaterCount,
    syncedAt: null,
  });
  const [resyncFeedback, setResyncFeedback] = useState('');

  useEffect(() => {
    if (focusProfileToken > 0) {
      setActiveTab('profile');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }, [focusProfileToken]);

  useEffect(() => {
    setProfileDisplayName(state.profile?.displayName || user?.displayName || '');
    setProfileTargetGoal(state.profile?.targetGoal || '');
    setProfileBio(state.profile?.bio || '');
    setProfileAvatarDraft(state.profile?.avatarDataUrl || '');
  }, [
    state.profile?.displayName,
    state.profile?.targetGoal,
    state.profile?.bio,
    state.profile?.avatarDataUrl,
    user?.displayName,
  ]);

  useEffect(() => {
    let active = true;
    void getGateRCacheSizeBytes().then((info) => {
      if (active) setCacheInfo(info);
    });
    return () => {
      active = false;
    };
  }, [gaterCount, gaterSyncStatus]);

  const showSaved = (msg: string) => {
    setSavedNotice(msg);
    window.setTimeout(() => setSavedNotice(''), 2600);
  };

  const handleAvatarFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setAvatarProcessing(true);
    setAvatarStatus(null);
    try {
      const compressed = await compressAvatarFileToDataUrl(file);
      setProfileAvatarDraft(compressed.dataUrl);
      onUpdateProfile({ avatarDataUrl: compressed.dataUrl });
      const kb = (compressed.byteSize / 1024).toFixed(1);
      setAvatarStatus({
        type: 'ok',
        msg: `Photo updated (${kb} KB · 160×160).`,
      });
      showSaved('Profile photo updated.');
    } catch (err) {
      setAvatarStatus({
        type: 'err',
        msg: err instanceof Error ? err.message : 'Unable to process selected photo.',
      });
    } finally {
      setAvatarProcessing(false);
    }
  };

  const handleRemoveAvatar = () => {
    setProfileAvatarDraft('');
    onUpdateProfile({ avatarDataUrl: '' });
    setAvatarStatus({ type: 'ok', msg: 'Custom profile photo removed.' });
    showSaved('Profile photo removed.');
  };

  const handleSaveProfile = (e: React.FormEvent) => {
    e.preventDefault();
    onUpdateProfile({
      displayName: profileDisplayName.trim(),
      targetGoal: profileTargetGoal.trim(),
      bio: profileBio.trim(),
      avatarDataUrl: profileAvatarDraft,
    });
    showSaved('Profile updated live across your workspace.');
  };

  const applyDateAndShift = (isoDate: string, shift: ExamSettings['shift']) => {
    setDateInput(isoDate);
    setShiftInput(shift);
    const timePart = shift.startsWith('Forenoon') ? '09:30:00+05:30' : '14:30:00+05:30';
    onUpdateSettings({
      targetDateIso: `${isoDate}T${timePart}`,
      shift,
    });
    showSaved(`Target calibrated to ${isoDate} · ${shift}.`);
  };

  const handleSaveExamConfig = (e: React.FormEvent) => {
    e.preventDefault();
    const timePart = shiftInput.startsWith('Forenoon') ? '09:30:00+05:30' : '14:30:00+05:30';
    onUpdateSettings({
      targetDateIso: `${dateInput}T${timePart}`,
      shift: shiftInput,
    });
    showSaved('GATE 2027 countdown target updated.');
  };

  const handleSaveStudyConfig = (e: React.FormEvent) => {
    e.preventDefault();
    const goalNum = Math.max(30, Math.min(720, Number(dailyGoalInput) || 240));
    const w = Math.max(5, Math.min(180, Number(workMins) || 50));
    const sb = Math.max(1, Math.min(60, Number(shortBreakMins) || 10));
    const lb = Math.max(5, Math.min(90, Number(longBreakMins) || 25));
    onUpdateSettings({
      dailyGoalMinutes: goalNum,
      pomodoroWorkMinutes: w,
      pomodoroShortBreakMinutes: sb,
      pomodoroLongBreakMinutes: lb,
    });
    showSaved('Study targets & Pomodoro timer durations saved.');
  };

  const handleExportJson = () => {
    const json = JSON.stringify(state, null, 2);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `gate27-war-room-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    setBackupStatus({ type: 'ok', msg: 'Exported full workspace backup (.json).' });
  };

  const handleImportFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== 'string') return;
      const res = validateBackupJson(reader.result);
      if (!res.valid || !res.state) {
        setBackupStatus({ type: 'err', msg: res.error ?? 'Invalid backup JSON file.' });
        return;
      }
      onImportBackup(res.state);
      setBackupStatus({
        type: 'ok',
        msg: 'Backup restored successfully. All syllabus, logs, sketches, and mocks synced.',
      });
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  const handleResyncGateR = async () => {
    setResyncFeedback('Syncing khushit-shah/gater-frontend from GitHub...');
    const res = await onSyncGateR(true);
    setResyncFeedback(res.message);
    const info = await getGateRCacheSizeBytes();
    setCacheInfo(info);
  };

  const handleTestSubqConnection = async () => {
    if (testingSubq) return;
    setTestingSubq(true);
    try {
      const resp = await fetch('/api/ai/test-subq');
      const data = (await resp.json()) as {
        ok?: boolean;
        connected?: boolean;
        model?: string;
        modelUsed?: string;
        latencyMs?: number;
        statusMessage?: string;
        replyPreview?: string;
        errorMessage?: string;
        hasSubqKey?: boolean;
        hasGeminiFallback?: boolean;
        fallbackAvailable?: boolean;
      };
      const isConnected = Boolean(data.connected ?? data.ok);
      const resolvedModel = data.model || data.modelUsed || 'subq-savant-1.4';
      const resolvedLatency = typeof data.latencyMs === 'number' ? data.latencyMs : 0;
      const resolvedMsg =
        data.statusMessage ||
        (isConnected
          ? `Live ping succeeded${data.replyPreview ? ` ("${data.replyPreview}")` : ''}.`
          : data.errorMessage || 'SubQ Savant connection unavailable.');
      setSubqTestResult({
        ok: isConnected,
        connected: isConnected,
        model: resolvedModel,
        latencyMs: resolvedLatency,
        statusMessage: resolvedMsg,
        hasSubqKey: data.hasSubqKey,
        hasGeminiFallback: data.hasGeminiFallback ?? data.fallbackAvailable,
      });
    } catch {
      setSubqTestResult({
        ok: false,
        connected: false,
        model: 'subq-savant-1.4',
        latencyMs: 0,
        statusMessage: 'Network error while testing SubQ Savant endpoint.',
      });
    } finally {
      setTestingSubq(false);
    }
  };

  const tabs: Array<{ id: SettingsTab; label: string; icon: React.ComponentType<{ className?: string }> }> = [
    { id: 'profile', label: 'Profile', icon: User },
    { id: 'ai', label: 'AI Engine', icon: Sparkles },
    { id: 'exam', label: 'Exam & Countdown', icon: CalendarClock },
    { id: 'display', label: 'Display & Navigation', icon: Monitor },
    { id: 'study', label: 'Study & Exam', icon: Sliders },
    { id: 'data', label: 'Data & Cache', icon: Database },
    { id: 'app', label: 'App & Offline', icon: Smartphone },
  ];

  const currentThemeMode: ThemeMode = state.settings.themeMode ?? state.theme;
  const currentAccent: AccentThemeId = normalizeAccentThemeId(state.settings.accentTheme);
  const isSimpleMode = Boolean(state.settings.simpleMode);
  const currentScale: UiScaleMode = state.settings.uiScale ?? 'default';
  const currentWidth: ContentWidthMode = state.settings.contentWidth ?? 'focused';
  const currentAiEffort: AiReasoningEffort = state.settings.aiReasoningEffort ?? 'low';

  const usageBudget = aiUsage?.budgetUsd ?? 15;
  const usageCost = aiUsage?.estimatedCostUsd ?? 0;
  const usagePct = Math.min(100, Math.max(0, usageBudget > 0 ? (usageCost / usageBudget) * 100 : 0));

  return (
    <div className="max-w-4xl mx-auto space-y-6">
      {/* Header + Tabbed Segmented Control */}
      <section className="rounded-[28px] squircle border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FFFFFF] dark:bg-[#1C1714] p-5 sm:p-6 shadow-warm space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="fluid-heading font-display font-bold text-[#1C1613] dark:text-[#F5F0E8]">
              Settings Control Center
            </h1>
            <p className="text-xs sm:text-sm text-[#61554D] dark:text-[#A99B8E] mt-0.5">
              Personalize your GATE 2027 countdown, display scale, Pomodoro blocks, and offline question bank. Synced automatically across your devices.
            </p>
          </div>
          {savedNotice && (
            <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-[#EBF5EE] dark:bg-[#152B1D] text-xs font-semibold text-[#2E5E3E] dark:text-[#7BB88F]">
              <Check className="h-3.5 w-3.5" />
              {savedNotice}
            </span>
          )}
        </div>

        <div
          role="tablist"
          aria-label="Settings sections"
          className="flex flex-nowrap items-center gap-1 overflow-x-auto no-scrollbar p-1.5 rounded-[22px] bg-[#EFE9DF] dark:bg-[#241D19] border border-[#E8E0D5] dark:border-[#2E2520]"
        >
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`settings-tab-${tab.id}`}
                onClick={(e) => {
                  setActiveTab(tab.id);
                  e.currentTarget.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
                }}
                className={`shrink-0 whitespace-nowrap flex items-center justify-center gap-1.5 py-2 px-2.5 sm:px-3 rounded-[16px] text-[11px] sm:text-xs font-semibold transition-all press-tactile ${
                  active
                    ? 'bg-white dark:bg-[#1C1714] text-[#6E261A] dark:text-[#E0A92E] shadow-xs'
                    : 'text-[#61554D] dark:text-[#A99B8E] hover:text-[#1C1613] dark:hover:text-[#F5F0E8]'
                }`}
              >
                <Icon className="w-3.5 h-3.5 shrink-0" />
                {tab.label}
              </button>
            );
          })}
        </div>
      </section>

      {/* TAB 0: Profile Settings + Account Logout */}
      {activeTab === 'profile' && (
        <div className="space-y-5" data-testid="settings-profile-panel">
          <section
            data-testid="profile-settings-card"
            className="rounded-[28px] squircle border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FFFFFF] dark:bg-[#1C1714] p-6 shadow-warm space-y-6"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <User className="h-4 w-4 text-[#6E261A] dark:text-[#E0A92E]" />
                <div>
                  <h2 className="font-display text-base font-bold text-[#1C1613] dark:text-[#F5F0E8]">
                    Profile Settings
                  </h2>
                  <p className="text-xs text-[#61554D] dark:text-[#A99B8E] mt-0.5">
                    Personalize your avatar, display name, and GATE 2027 goal. Updates apply live across the menu drawer and header.
                  </p>
                </div>
              </div>
            </div>

            {/* Avatar Upload & Preview Row */}
            <div className="rounded-[22px] bg-[#FAF8F4] dark:bg-[#241D19] border border-[#E8E0D5] dark:border-[#2E2520] p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="flex items-center gap-4 min-w-0">
                <button
                  type="button"
                  onClick={() => avatarFileInputRef.current?.click()}
                  data-testid="profile-avatar-preview"
                  aria-label="Upload or change profile picture"
                  className="relative group h-20 w-20 rounded-full overflow-hidden border-2 border-[#C89216]/55 bg-[#6E261A] dark:bg-[#9E3E2E] text-white flex items-center justify-center shadow-sm shrink-0 press-tactile"
                >
                  {profileAvatarDraft || effectiveProfile.avatarUrl ? (
                    <img
                      src={profileAvatarDraft || effectiveProfile.avatarUrl || ''}
                      alt={effectiveProfile.displayName}
                      data-testid="profile-avatar-img"
                      referrerPolicy="no-referrer"
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <span className="font-display text-xl font-bold tracking-tight">
                      {effectiveProfile.initials}
                    </span>
                  )}
                  <span className="absolute inset-0 bg-[#1C1613]/45 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                    <Camera className="h-5 w-5 text-white" />
                  </span>
                </button>

                <div className="min-w-0 space-y-1">
                  <p className="font-display text-sm font-bold text-[#1C1613] dark:text-[#F5F0E8] truncate">
                    {profileDisplayName.trim() || effectiveProfile.displayName}
                  </p>
                  <p className="text-xs text-[#61554D] dark:text-[#A99B8E]">
                    {profileAvatarDraft
                      ? `Custom photo ready (${(estimateDataUrlBytes(profileAvatarDraft) / 1024).toFixed(1)} KB)`
                      : 'Square portrait auto-resized cleanly to 160×160.'}
                  </p>
                  {avatarStatus && (
                    <p
                      data-testid="profile-avatar-status"
                      className={`text-[11px] font-semibold flex items-center gap-1 ${
                        avatarStatus.type === 'ok'
                          ? 'text-[#2E5E3E] dark:text-[#7BB88F]'
                          : 'text-[#B83227] dark:text-[#F08A80]'
                      }`}
                    >
                      {avatarStatus.type === 'ok' ? (
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                      ) : (
                        <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                      )}
                      {avatarStatus.msg}
                    </p>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <input
                  ref={avatarFileInputRef}
                  type="file"
                  accept="image/*"
                  data-testid="profile-avatar-file-input"
                  onChange={(e) => void handleAvatarFileSelected(e)}
                  className="hidden"
                />
                <button
                  type="button"
                  disabled={avatarProcessing}
                  data-testid="profile-upload-photo-btn"
                  onClick={() => avatarFileInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 h-9 px-4 rounded-full bg-[#6E261A] hover:bg-[#571C13] dark:bg-[#9E3E2E] text-white text-xs font-semibold press-tactile disabled:opacity-60"
                >
                  <Camera className="h-3.5 w-3.5" />
                  {avatarProcessing
                    ? 'Processing...'
                    : profileAvatarDraft
                    ? 'Change Photo'
                    : 'Upload Photo'}
                </button>
                {profileAvatarDraft && (
                  <button
                    type="button"
                    data-testid="profile-remove-photo-btn"
                    onClick={handleRemoveAvatar}
                    className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-full border border-[#EBC7C3] dark:border-[#5E2823] bg-[#FFFFFF] dark:bg-[#1C1714] text-[#B83227] dark:text-[#F08A80] hover:bg-[#FBEAE8] dark:hover:bg-[#3A1E1B] text-xs font-semibold press-tactile"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Remove
                  </button>
                )}
              </div>
            </div>

            {/* Editable Profile Fields */}
            <form onSubmit={handleSaveProfile} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label
                    htmlFor="profile-display-name"
                    className="block text-xs font-semibold text-[#1C1613] dark:text-[#F5F0E8] mb-1.5"
                  >
                    Display Name
                  </label>
                  <input
                    id="profile-display-name"
                    data-testid="profile-display-name-input"
                    type="text"
                    maxLength={PROFILE_DISPLAY_NAME_MAX}
                    value={profileDisplayName}
                    onChange={(e) => setProfileDisplayName(e.target.value)}
                    placeholder="e.g., Nihal Pawar"
                    className="w-full h-11 rounded-full border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FAF8F4] dark:bg-[#241D19] px-4 text-sm text-[#1C1613] dark:text-[#F5F0E8] placeholder:text-[#8C7E75] focus:outline-none focus:border-[#6E261A] dark:focus:border-[#E0A92E]"
                  />
                </div>

                <div>
                  <label
                    htmlFor="profile-target-goal"
                    className="block text-xs font-semibold text-[#1C1613] dark:text-[#F5F0E8] mb-1.5"
                  >
                    Target Exam / Goal
                  </label>
                  <input
                    id="profile-target-goal"
                    data-testid="profile-target-goal-input"
                    type="text"
                    maxLength={PROFILE_TARGET_GOAL_MAX}
                    value={profileTargetGoal}
                    onChange={(e) => setProfileTargetGoal(e.target.value)}
                    placeholder="e.g., GATE CSE 2027 · AIR < 100"
                    className="w-full h-11 rounded-full border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FAF8F4] dark:bg-[#241D19] px-4 text-sm text-[#1C1613] dark:text-[#F5F0E8] placeholder:text-[#8C7E75] focus:outline-none focus:border-[#6E261A] dark:focus:border-[#E0A92E]"
                  />
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label
                    htmlFor="profile-bio"
                    className="block text-xs font-semibold text-[#1C1613] dark:text-[#F5F0E8]"
                  >
                    Short Bio / College / Note{' '}
                    <span className="font-normal text-[#61554D] dark:text-[#A99B8E]">(Optional)</span>
                  </label>
                  <span className="font-mono text-[10px] tabular-nums text-[#8C7E75] dark:text-[#9A8B7E]">
                    {profileBio.length}/{PROFILE_BIO_MAX}
                  </span>
                </div>
                <textarea
                  id="profile-bio"
                  data-testid="profile-bio-input"
                  rows={3}
                  maxLength={PROFILE_BIO_MAX}
                  value={profileBio}
                  onChange={(e) => setProfileBio(e.target.value)}
                  placeholder="e.g., Final-year CSE · Focusing on OS, DBMS, and COA daily sprints"
                  className="w-full rounded-[20px] border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FAF8F4] dark:bg-[#241D19] px-4 py-3 text-sm text-[#1C1613] dark:text-[#F5F0E8] placeholder:text-[#8C7E75] focus:outline-none focus:border-[#6E261A] dark:focus:border-[#E0A92E] resize-none"
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <p className="text-[11px] text-[#61554D] dark:text-[#A99B8E]">
                  Saved locally and synced automatically whenever you are signed in.
                </p>
                <button
                  type="submit"
                  data-testid="save-profile-btn"
                  className="inline-flex items-center gap-2 h-10 px-6 rounded-full bg-[#6E261A] hover:bg-[#571C13] dark:bg-[#9E3E2E] text-white text-xs font-semibold shadow-sm press-tactile"
                >
                  <Check className="h-3.5 w-3.5" />
                  Save Profile
                </button>
              </div>
            </form>
          </section>

          {/* Account & Log Out Card directly below Profile Settings */}
          <section
            data-testid="settings-account-logout-card"
            className="rounded-[28px] squircle border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FFFFFF] dark:bg-[#1C1714] p-6 shadow-warm flex flex-col sm:flex-row sm:items-center justify-between gap-4"
          >
            <div className="flex items-start gap-3 min-w-0">
              <div className="h-10 w-10 rounded-full bg-[#FAF8F4] dark:bg-[#241D19] border border-[#E8E0D5] dark:border-[#2E2520] flex items-center justify-center shrink-0">
                <Cloud className="h-4 w-4 text-[#6E261A] dark:text-[#E0A92E]" />
              </div>
              <div className="min-w-0">
                <h2 className="font-display text-base font-bold text-[#1C1613] dark:text-[#F5F0E8]">
                  Account &amp; Sync
                </h2>
                {user ? (
                  <p className="text-xs text-[#61554D] dark:text-[#A99B8E] mt-0.5 truncate">
                    Signed in as <span className="font-semibold text-[#1C1613] dark:text-[#F5F0E8]">{user.email}</span> ·{' '}
                    <span className="text-[#2E5E3E] dark:text-[#7BB88F] font-semibold">
                      {syncStatus === 'synced' ? 'Synced' : syncStatus === 'connecting' ? 'Connecting...' : 'Active'}
                    </span>
                  </p>
                ) : (
                  <p className="text-xs text-[#61554D] dark:text-[#A99B8E] mt-0.5">
                    Using local device workspace. Sign in with Google to sync your profile, syllabus, and mocks across devices.
                  </p>
                )}
                {authError && (
                  <p className="mt-1.5 text-xs text-[#B83227] dark:text-[#F08A80] flex items-center gap-1">
                    <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                    {authError}
                  </p>
                )}
              </div>
            </div>

            {user ? (
              <button
                type="button"
                data-testid="settings-logout-btn"
                onClick={onSignOut}
                className="inline-flex items-center justify-center gap-1.5 h-10 px-5 rounded-full border border-[#EBC7C3] dark:border-[#5E2823] bg-[#FBEAE8] dark:bg-[#3A1E1B] hover:bg-[#F5D6D2] dark:hover:bg-[#4B2521] text-xs font-semibold text-[#B83227] dark:text-[#F08A80] shrink-0 press-tactile"
              >
                <LogOut className="h-3.5 w-3.5" />
                Log Out
              </button>
            ) : (
              <button
                type="button"
                data-testid="settings-signin-btn"
                onClick={onSignInGoogle}
                className="inline-flex items-center justify-center gap-1.5 h-10 px-5 rounded-full bg-[#6E261A] hover:bg-[#571C13] dark:bg-[#9E3E2E] text-white text-xs font-semibold shrink-0 press-tactile"
              >
                <LogIn className="h-3.5 w-3.5" />
                Sign In with Google
              </button>
            )}
          </section>
        </div>
      )}

      {/* TAB AI: AI Engine (SubQ Savant) Status, Reasoning Effort & Live $15 Credit Tracker */}
      {activeTab === 'ai' && (
        <div className="space-y-5" data-testid="settings-ai-engine-panel">
          <section
            data-testid="settings-ai-engine-card"
            className="rounded-[28px] squircle border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FFFFFF] dark:bg-[#1C1714] p-6 shadow-warm space-y-6"
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="flex items-start gap-3">
                <div className="h-11 w-11 rounded-[16px] bg-[#6E261A] dark:bg-[#9E3E2E] text-white flex items-center justify-center shrink-0 shadow-sm">
                  <Cpu className="h-5 w-5" />
                </div>
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="font-display text-base sm:text-lg font-bold text-[#1C1613] dark:text-[#F5F0E8]">
                      AI Engine (SubQ Savant)
                    </h2>
                    <span className="inline-flex items-center gap-1 rounded-full bg-[#FDF6E3] dark:bg-[#2C2215] border border-[#EED89A] dark:border-[#5C441B] px-2.5 py-0.5 font-mono text-[10px] font-bold text-[#8B6209] dark:text-[#E0A92E]">
                      subq-savant-1.4
                    </span>
                  </div>
                  <p className="text-xs text-[#61554D] dark:text-[#A99B8E] mt-0.5">
                    Server-side primary engine for PYQ solving, Extra Questions, Sketchpad Vision, PDF extraction, Vault packs, CS Lab, and 7-Day Deep Audits.
                  </p>
                </div>
              </div>

              <button
                type="button"
                disabled={testingSubq}
                data-testid="test-subq-connection-btn"
                onClick={() => void handleTestSubqConnection()}
                className="shrink-0 inline-flex items-center justify-center gap-1.5 h-10 px-5 rounded-full bg-[#6E261A] hover:bg-[#571C13] dark:bg-[#9E3E2E] text-white text-xs font-semibold shadow-sm press-tactile disabled:opacity-60 whitespace-nowrap"
              >
                {testingSubq ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Sparkles className="h-3.5 w-3.5" />
                )}
                {testingSubq ? 'Testing...' : 'Test Connection'}
              </button>
            </div>

            {subqTestResult && (
              <div
                data-testid="subq-connection-result"
                className={`rounded-[20px] border p-4 text-xs flex items-start gap-2.5 ${
                  subqTestResult.connected
                    ? 'border-[#B9D6C2] dark:border-[#254A33] bg-[#EBF5EE] dark:bg-[#152B1D] text-[#2E5E3E] dark:text-[#7BB88F]'
                    : 'border-[#EED89A] dark:border-[#5C441B] bg-[#FDF6E3] dark:bg-[#2C2215] text-[#8B6209] dark:text-[#E0A92E]'
                }`}
              >
                {subqTestResult.connected ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
                ) : (
                  <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                )}
                <div className="space-y-0.5">
                  <div className="font-bold">
                    {subqTestResult.connected
                      ? `Connected · ${subqTestResult.model} · ${subqTestResult.latencyMs}ms`
                      : `Connection Check · ${subqTestResult.model}`}
                  </div>
                  <div>{subqTestResult.statusMessage}</div>
                </div>
              </div>
            )}

            {/* Default Reasoning Effort Toggle */}
            <div className="rounded-[22px] bg-[#FAF8F4] dark:bg-[#241D19] border border-[#E8E0D5] dark:border-[#2E2520] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-xs font-bold text-[#1C1613] dark:text-[#F5F0E8]">
                    Default Reasoning Effort
                  </h3>
                  <p className="text-[11px] text-[#61554D] dark:text-[#A99B8E]">
                    Choose fast low-effort responses for everyday sprints or high-effort multi-step reasoning for tough proofs.
                  </p>
                </div>
                <div className="inline-flex items-center p-1 rounded-full bg-[#FFFFFF] dark:bg-[#1C1714] border border-[#E8E0D5] dark:border-[#2E2520]">
                  {(
                    [
                      { id: 'low' as const, label: 'Fast (Low Effort)' },
                      { id: 'high' as const, label: 'Deep (High Effort)' },
                    ]
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      data-testid={`ai-effort-${opt.id}`}
                      onClick={() => {
                        onUpdateSettings({ aiReasoningEffort: opt.id });
                        showSaved(`Default AI reasoning set to ${opt.label}.`);
                      }}
                      className={`px-3.5 py-1.5 rounded-full text-xs font-semibold transition-colors press-tactile ${
                        currentAiEffort === opt.id
                          ? 'bg-[#6E261A] dark:bg-[#9E3E2E] text-white'
                          : 'text-[#61554D] dark:text-[#A99B8E] hover:text-[#1C1613] dark:hover:text-[#F5F0E8]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Live $15.00 Free-Credit Usage Tracker */}
            <div className="rounded-[22px] bg-[#FAF8F4] dark:bg-[#241D19] border border-[#E8E0D5] dark:border-[#2E2520] p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="font-display text-sm font-bold text-[#1C1613] dark:text-[#F5F0E8]">
                    Live API Credit Tracker
                  </h3>
                  <p className="text-[11px] text-[#61554D] dark:text-[#A99B8E]">
                    Rates: $0.10/1M input · $0.01/1M cached · $0.20/1M image · $0.50/1M output
                  </p>
                </div>
                {onResetAiUsage && (
                  <button
                    type="button"
                    data-testid="reset-ai-usage-btn"
                    onClick={() => {
                      onResetAiUsage();
                      showSaved('AI usage counter reset to $0.00.');
                    }}
                    className="inline-flex items-center gap-1.5 h-8 px-3.5 rounded-full border border-[#E8E0D5] dark:border-[#352A24] bg-[#FFFFFF] dark:bg-[#1C1714] hover:border-[#C89216] text-xs font-semibold text-[#61554D] dark:text-[#D8CBB8] press-tactile"
                  >
                    <RotateCcw className="h-3 w-3" />
                    Reset Counter
                  </button>
                )}
              </div>

              {/* Spend progress bar */}
              <div className="space-y-1.5">
                <div className="flex items-baseline justify-between font-mono text-xs tabular-nums">
                  <span className="font-bold text-[#6E261A] dark:text-[#E0A92E]">
                    ${usageCost.toFixed(4)} spent
                  </span>
                  <span className="text-[#61554D] dark:text-[#A99B8E]">
                    out of ${usageBudget.toFixed(2)} credit ({usagePct.toFixed(2)}%)
                  </span>
                </div>
                <div className="h-2.5 w-full rounded-full bg-[#E8E0D5] dark:bg-[#352A24] overflow-hidden">
                  <div
                    className="h-full rounded-full bg-[#C89216] dark:bg-[#E0A92E] transition-all duration-300"
                    style={{ width: `${Math.max(usageCost > 0 ? 2 : 0, usagePct)}%` }}
                  />
                </div>
              </div>

              {/* Token & Request Breakdown */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="rounded-[16px] border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FFFFFF] dark:bg-[#1C1714] p-3">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-[#8C7E75]">
                    Total Requests
                  </div>
                  <div className="mt-1 font-mono text-base font-bold tabular-nums text-[#1C1613] dark:text-[#F5F0E8]">
                    {(aiUsage?.totalRequests ?? 0).toLocaleString()}
                  </div>
                </div>
                <div className="rounded-[16px] border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FFFFFF] dark:bg-[#1C1714] p-3">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-[#8C7E75]">
                    Input Tokens
                  </div>
                  <div className="mt-1 font-mono text-base font-bold tabular-nums text-[#1C1613] dark:text-[#F5F0E8]">
                    {(aiUsage?.promptTokens ?? 0).toLocaleString()}
                  </div>
                </div>
                <div className="rounded-[16px] border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FFFFFF] dark:bg-[#1C1714] p-3">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-[#8C7E75]">
                    Cached Tokens
                  </div>
                  <div className="mt-1 font-mono text-base font-bold tabular-nums text-[#2E5E3E] dark:text-[#7BB88F]">
                    {(aiUsage?.cachedTokens ?? 0).toLocaleString()}
                  </div>
                </div>
                <div className="rounded-[16px] border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FFFFFF] dark:bg-[#1C1714] p-3">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-[#8C7E75]">
                    Output Tokens
                  </div>
                  <div className="mt-1 font-mono text-base font-bold tabular-nums text-[#6E261A] dark:text-[#E0A92E]">
                    {(aiUsage?.completionTokens ?? 0).toLocaleString()}
                  </div>
                </div>
              </div>
            </div>
          </section>
        </div>
      )}

      {/* TAB 1: Exam & Countdown + Cloud Sync */}
      {activeTab === 'exam' && (
        <div className="space-y-5">
          <section className="rounded-[28px] squircle border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FFFFFF] dark:bg-[#1C1714] p-6 shadow-warm space-y-5">
            <div className="flex items-center gap-2.5">
              <CalendarClock className="h-4 w-4 text-[#6E261A] dark:text-[#E0A92E]" />
              <h2 className="font-display text-base font-bold text-[#1C1613] dark:text-[#F5F0E8]">
                Official GATE 2027 Exam Dates &amp; Shift
              </h2>
            </div>

            <div className="space-y-2">
              <p className="text-xs font-semibold text-[#61554D] dark:text-[#A99B8E]">
                Quick Select Official GATE 2027 Exam Window
              </p>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {GATE_2027_EXAM_DATES.map((d) => {
                  const selected = dateInput === d.date;
                  return (
                    <button
                      key={d.date}
                      type="button"
                      onClick={() => applyDateAndShift(d.date, shiftInput)}
                      className={`py-2.5 px-3.5 rounded-[16px] border text-xs font-semibold press-tactile ${
                        selected
                          ? 'bg-[#6E261A] dark:bg-[#9E3E2E] border-[#6E261A] dark:border-[#9E3E2E] text-white'
                          : 'bg-[#FAF8F4] dark:bg-[#241D19] border-[#E8E0D5] dark:border-[#2E2520] text-[#1C1613] dark:text-[#F5F0E8] hover:border-[#C89216]'
                      }`}
                    >
                      {d.label}, 2027
                    </button>
                  );
                })}
              </div>
            </div>

            <form onSubmit={handleSaveExamConfig} className="space-y-4 pt-3 border-t border-[#EFE9DF] dark:border-[#2E2520]">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label
                    htmlFor="exam-target-date"
                    className="block text-xs font-semibold text-[#61554D] dark:text-[#A99B8E] mb-1.5"
                  >
                    Custom Target Date
                  </label>
                  <input
                    id="exam-target-date"
                    type="date"
                    value={dateInput}
                    onChange={(e) => setDateInput(e.target.value)}
                    className="w-full h-10 rounded-full border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FAF8F4] dark:bg-[#130F0D] px-4 font-mono text-xs text-[#1C1613] dark:text-[#F5F0E8]"
                  />
                </div>

                <div>
                  <span className="block text-xs font-semibold text-[#61554D] dark:text-[#A99B8E] mb-1.5">
                    Admit Card Shift (IST)
                  </span>
                  <div className="grid grid-cols-2 gap-2">
                    {(['Forenoon (09:30 IST)', 'Afternoon (14:30 IST)'] as const).map((s) => (
                      <button
                        key={s}
                        type="button"
                        onClick={() => applyDateAndShift(dateInput, s)}
                        className={`h-10 rounded-full border text-xs font-semibold press-tactile ${
                          shiftInput === s
                            ? 'bg-[#FDF6E3] dark:bg-[#2C2215] border-[#C89216] dark:border-[#E0A92E] text-[#6E261A] dark:text-[#E0A92E]'
                            : 'bg-[#FAF8F4] dark:bg-[#130F0D] border-[#E8E0D5] dark:border-[#2E2520] text-[#61554D] dark:text-[#A99B8E]'
                        }`}
                      >
                        {s.startsWith('Forenoon') ? 'Forenoon 9:30 AM' : 'Afternoon 2:30 PM'}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="flex justify-end">
                <button
                  type="submit"
                  className="px-5 py-2.5 rounded-full bg-[#6E261A] hover:bg-[#571C13] dark:bg-[#9E3E2E] text-white text-xs font-semibold press-tactile"
                >
                  Save Exam Target
                </button>
              </div>
            </form>
          </section>

          {/* Cloud Sync Section */}
          <section className="rounded-[28px] squircle border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FFFFFF] dark:bg-[#1C1714] p-6 shadow-warm space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <Cloud className="h-4 w-4 text-[#6E261A] dark:text-[#E0A92E]" />
                <h2 className="font-display text-base font-bold text-[#1C1613] dark:text-[#F5F0E8]">
                  Cloud Account Sync
                </h2>
              </div>
              <span
                className={`px-3 py-1 rounded-full font-mono text-xs font-semibold ${
                  syncStatus === 'synced'
                    ? 'bg-[#EBF5EE] dark:bg-[#152B1D] text-[#2E5E3E] dark:text-[#7BB88F]'
                    : syncStatus === 'error'
                    ? 'bg-[#FBEAE8] dark:bg-[#3A1E1B] text-[#B83227] dark:text-[#F08A80]'
                    : 'bg-[#F4EFE6] dark:bg-[#241D19] text-[#61554D] dark:text-[#A99B8E]'
                }`}
              >
                {syncStatus === 'synced'
                  ? 'Live Synced'
                  : syncStatus === 'connecting'
                  ? 'Connecting...'
                  : syncStatus === 'error'
                  ? 'Sync Error'
                  : 'Local Mode'}
              </span>
            </div>

            {user ? (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-[20px] border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FAF8F4] dark:bg-[#241D19] px-4 py-3.5">
                <div className="min-w-0">
                  <div className="text-sm font-semibold text-[#1C1613] dark:text-[#F5F0E8] truncate">
                    {user.displayName}
                  </div>
                  <div className="font-mono text-xs text-[#61554D] dark:text-[#A99B8E] truncate">
                    {user.email}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={onSignOut}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full border border-[#EBC7C3] dark:border-[#5E2823] bg-[#FBEAE8] dark:bg-[#3A1E1B] text-xs font-semibold text-[#B83227] dark:text-[#F08A80] press-tactile"
                >
                  <LogOut className="h-3.5 w-3.5" />
                  Sign Out
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={onSignInGoogle}
                className="inline-flex items-center gap-2 h-10 px-5 rounded-full bg-[#6E261A] hover:bg-[#571C13] dark:bg-[#9E3E2E] text-white text-xs font-semibold press-tactile"
              >
                <LogIn className="h-3.5 w-3.5" />
                Sign in with Google to Sync Across Devices
              </button>
            )}
            {authError && (
              <p className="text-xs font-mono text-[#B83227] dark:text-[#F08A80]">{authError}</p>
            )}
          </section>
        </div>
      )}

      {/* TAB 2: Display & Web Scaling */}
      {activeTab === 'display' && (
        <section className="rounded-[28px] squircle border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FFFFFF] dark:bg-[#1C1714] p-6 shadow-warm space-y-6">
          {/* UI Scale Control */}
          <div className="space-y-2.5">
            <div>
              <h2 className="font-display text-base font-bold text-[#1C1613] dark:text-[#F5F0E8]">
                UI Scale Control
              </h2>
              <p className="text-xs text-[#61554D] dark:text-[#A99B8E]">
                Adjust global typography and spacing density cleanly for laptops, tablets, or external monitors.
              </p>
            </div>
            <div className="grid grid-cols-3 gap-2.5">
              {(
                [
                  { id: 'compact' as const, label: 'Compact', pct: '90%' },
                  { id: 'default' as const, label: 'Default', pct: '100%' },
                  { id: 'comfortable' as const, label: 'Comfortable', pct: '110%' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => {
                    onUpdateSettings({ uiScale: opt.id });
                    showSaved(`UI scale set to ${opt.label} (${opt.pct}).`);
                  }}
                  className={`rounded-[20px] p-4 border text-left press-tactile ${
                    currentScale === opt.id
                      ? 'bg-[#FDF6E3] dark:bg-[#2C2215] border-[#C89216] dark:border-[#E0A92E]'
                      : 'bg-[#FAF8F4] dark:bg-[#241D19] border-[#E8E0D5] dark:border-[#2E2520]'
                  }`}
                >
                  <p className="font-mono text-sm font-bold text-[#6E261A] dark:text-[#E0A92E]">
                    {opt.pct}
                  </p>
                  <p className="text-xs font-semibold text-[#1C1613] dark:text-[#F5F0E8] mt-0.5">
                    {opt.label}
                  </p>
                </button>
              ))}
            </div>
          </div>

          {/* Content Width Mode */}
          <div className="space-y-2.5 pt-4 border-t border-[#EFE9DF] dark:border-[#2E2520]">
            <div>
              <h2 className="font-display text-base font-bold text-[#1C1613] dark:text-[#F5F0E8]">
                Content Width Mode
              </h2>
              <p className="text-xs text-[#61554D] dark:text-[#A99B8E]">
                Choose between calm editorial focus or wide split-screen space for PYQ + Sketchpad sessions.
              </p>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {(
                [
                  {
                    id: 'focused' as const,
                    label: 'Focused Editorial (1280px)',
                    desc: 'Balanced scholarly layout with optimal reading measure.',
                  },
                  {
                    id: 'wide' as const,
                    label: 'Wide Workspace (1536px)',
                    desc: 'Expands grids and charts cleanly on 1440p / 4K monitors.',
                  },
                ] as const
              ).map((w) => (
                <button
                  key={w.id}
                  type="button"
                  onClick={() => {
                    onUpdateSettings({ contentWidth: w.id });
                    showSaved(`Workspace width set to ${w.label}.`);
                  }}
                  className={`rounded-[20px] p-4 border text-left press-tactile ${
                    currentWidth === w.id
                      ? 'bg-[#FDF6E3] dark:bg-[#2C2215] border-[#C89216] dark:border-[#E0A92E]'
                      : 'bg-[#FAF8F4] dark:bg-[#241D19] border-[#E8E0D5] dark:border-[#2E2520]'
                  }`}
                >
                  <p className="text-xs font-bold text-[#1C1613] dark:text-[#F5F0E8]">{w.label}</p>
                  <p className="text-[11px] text-[#61554D] dark:text-[#A99B8E] mt-1">{w.desc}</p>
                </button>
              ))}
            </div>
          </div>

          {/* Theme Mode */}
          <div className="space-y-2.5 pt-4 border-t border-[#EFE9DF] dark:border-[#2E2520]">
            <h2 className="font-display text-base font-bold text-[#1C1613] dark:text-[#F5F0E8]">
              Theme Mode
            </h2>
            <div className="grid grid-cols-3 gap-2.5">
              {(
                [
                  { id: 'light' as const, label: 'Light Mode', icon: Sun },
                  { id: 'dark' as const, label: 'Dark Mode', icon: Moon },
                  { id: 'system' as const, label: 'System Auto', icon: Laptop },
                ] as const
              ).map((m) => {
                const Icon = m.icon;
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => {
                      onSetThemeMode(m.id);
                      showSaved(`Theme mode set to ${m.label}.`);
                    }}
                    className={`rounded-[20px] p-3.5 border flex flex-col items-center justify-center gap-1.5 text-center press-tactile ${
                      currentThemeMode === m.id
                        ? 'bg-[#6E261A] dark:bg-[#9E3E2E] border-[#6E261A] dark:border-[#9E3E2E] text-white'
                        : 'bg-[#FAF8F4] dark:bg-[#241D19] border-[#E8E0D5] dark:border-[#2E2520] text-[#1C1613] dark:text-[#F5F0E8]'
                    }`}
                  >
                    <Icon className="w-4 h-4" />
                    <span className="text-xs font-semibold">{m.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 8 Curated Color Themes */}
          <div className="space-y-3 pt-4 border-t border-[#EFE9DF] dark:border-[#2E2520]">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h2 className="font-display text-base font-bold text-[#1C1613] dark:text-[#F5F0E8] flex items-center gap-2">
                  <Palette className="w-4 h-4 text-[#6E261A] dark:text-[#E0A92E]" />
                  Color Theme (8 Curated Palettes)
                </h2>
                <p className="text-xs text-[#61554D] dark:text-[#A99B8E] mt-0.5">
                  Re-themes the entire workspace, Focus clock, charts, and 70-day heatmap in real time with zero reload flicker.
                </p>
              </div>
            </div>
            <div
              data-testid="settings-color-theme-grid"
              className="grid grid-cols-2 lg:grid-cols-4 gap-2.5"
            >
              {ACCENT_THEMES.map((t) => {
                const active = currentAccent === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    data-testid={`settings-accent-${t.id}`}
                    aria-pressed={active}
                    onClick={() => {
                      onSetAccentTheme(t.id);
                      showSaved(`Color theme switched to ${t.name}.`);
                    }}
                    className={`squircle rounded-[20px] p-3 border text-left transition-all press-tactile flex flex-col gap-2 ${
                      active
                        ? 'bg-[#FDF6E3] dark:bg-[#2C2215] border-[#C89216] dark:border-[#E0A92E] shadow-xs'
                        : 'bg-[#FAF8F4] dark:bg-[#241D19] border-[#E8E0D5] dark:border-[#2E2520] hover:border-[#C89216]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span
                        data-theme-swatch="true"
                        style={{
                          background: `linear-gradient(135deg, ${t.swatchPrimary} 50%, ${t.swatchSecondary} 50%)`,
                        }}
                        className="w-8 h-8 rounded-full border border-black/10 dark:border-white/15 shadow-xs flex items-center justify-center shrink-0"
                      >
                        {active && <Check className="w-3.5 h-3.5 text-white drop-shadow" strokeWidth={3} />}
                      </span>
                      <div className="flex items-center gap-1">
                        {t.light.heatmap.slice(1).map((hex, i) => (
                          <span
                            key={i}
                            data-theme-swatch="true"
                            style={{ backgroundColor: hex }}
                            className="w-2.5 h-2.5 rounded-[4px]"
                          />
                        ))}
                      </div>
                    </div>
                    <div className="min-w-0">
                      <p className="text-xs font-bold text-[#1C1613] dark:text-[#F5F0E8] leading-tight truncate">
                        {t.name}
                      </p>
                      <p className="text-[10px] text-[#61554D] dark:text-[#A99B8E] mt-0.5 line-clamp-1">
                        {t.tagline}
                      </p>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Simple Mode (Distraction-Free Essential View) */}
          <div className="space-y-2.5 pt-4 border-t border-[#EFE9DF] dark:border-[#2E2520]">
            <div>
              <h2 className="font-display text-base font-bold text-[#1C1613] dark:text-[#F5F0E8] flex items-center gap-2">
                <EyeOff className="w-4 h-4 text-[#6E261A] dark:text-[#E0A92E]" />
                Simple Mode (Distraction-Free View)
              </h2>
              <p className="text-xs text-[#61554D] dark:text-[#A99B8E]">
                Hide secondary tabs and extra widgets to focus strictly on Overview, Subjects, PYQ Studio, Focus, and Mocks. Your data stays 100% intact.
              </p>
            </div>
            <div className="flex items-center justify-between gap-4 rounded-[20px] bg-[#FAF8F4] dark:bg-[#241D19] border border-[#E8E0D5] dark:border-[#2E2520] px-4 py-3.5">
              <div>
                <p className="text-xs font-semibold text-[#1C1613] dark:text-[#F5F0E8]">
                  Enable Simple Mode
                </p>
                <p className="text-[11px] text-[#61554D] dark:text-[#A99B8E] mt-0.5">
                  Keeps only the 5 core daily study tabs, simplifies Overview &amp; Focus panels, and tucks bulk importers into a compact menu. Switch back anytime.
                </p>
              </div>
              <button
                type="button"
                role="switch"
                data-testid="settings-simple-mode-toggle"
                aria-checked={isSimpleMode}
                onClick={() => {
                  onToggleSimpleMode(!isSimpleMode);
                  showSaved(`Simple Mode ${!isSimpleMode ? 'enabled' : 'disabled'}.`);
                }}
                className={`relative inline-flex h-6 w-11 shrink-0 rounded-full transition-colors ${
                  isSimpleMode
                    ? 'bg-[#6E261A] dark:bg-[#E0A92E]'
                    : 'bg-[#D8CBB8] dark:bg-[#3A2E28]'
                }`}
              >
                <span
                  className={`inline-block h-5 w-5 rounded-full bg-white shadow-sm transform transition-transform mt-0.5 ${
                    isSimpleMode ? 'translate-x-5' : 'translate-x-0.5'
                  }`}
                />
              </button>
            </div>
          </div>

          {/* Mobile Navigation & Gestures */}
          <div className="space-y-2.5 pt-4 border-t border-[#EFE9DF] dark:border-[#2E2520]">
            <div>
              <h2 className="font-display text-base font-bold text-[#1C1613] dark:text-[#F5F0E8]">
                Mobile Navigation &amp; Gestures
              </h2>
              <p className="text-xs text-[#61554D] dark:text-[#A99B8E]">
                Fine-tune touch navigation on phones and narrow screens without affecting desktop layout.
              </p>
            </div>
            <div className="flex items-center justify-between gap-4 rounded-[20px] bg-[#FAF8F4] dark:bg-[#241D19] border border-[#E8E0D5] dark:border-[#2E2520] px-4 py-3.5">
              <div>
                <p className="text-xs font-semibold text-[#1C1613] dark:text-[#F5F0E8]">
                  Enable Horizontal Swipe Between Tabs (Mobile)
                </p>
                <p className="text-[11px] text-[#61554D] dark:text-[#A99B8E] mt-0.5">
                  Swipe left or right to switch primary tabs seamlessly. Automatically pauses on Sketchpad, CS Lab diagrams, tables, and active PYQ tests.
                </p>
              </div>
              <button
                type="button"
                role="switch"
                data-testid="toggle-mobile-swipe-nav"
                aria-checked={state.settings.enableMobileSwipeNav ?? true}
                onClick={() => {
                  const next = !(state.settings.enableMobileSwipeNav ?? true);
                  onUpdateSettings({ enableMobileSwipeNav: next });
                  showSaved(`Horizontal tab swipe ${next ? 'enabled' : 'disabled'}.`);
                }}
                className={`relative inline-flex h-6 w-11 shrink-0 rounded-full transition-colors ${
                  (state.settings.enableMobileSwipeNav ?? true)
                    ? 'bg-[#6E261A] dark:bg-[#E0A92E]'
                    : 'bg-[#D8CBB8] dark:bg-[#3A2E28]'
                }`}
              >
                <span
                  className={`inline-block h-5 w-5 rounded-full bg-white shadow-sm transform transition-transform mt-0.5 ${
                    (state.settings.enableMobileSwipeNav ?? true) ? 'translate-x-5' : 'translate-x-0.5'
                  }`}
                />
              </button>
            </div>

            <div className="flex items-center justify-between gap-4 rounded-[20px] bg-[#FAF8F4] dark:bg-[#241D19] border border-[#E8E0D5] dark:border-[#2E2520] px-4 py-3.5">
              <div>
                <p className="text-xs font-semibold text-[#1C1613] dark:text-[#F5F0E8]">
                  Show Floating AI Bubble
                </p>
                <p className="text-[11px] text-[#61554D] dark:text-[#A99B8E] mt-0.5">
                  Keep the Ask GATE AI tutor accessible in the bottom-right corner (shortcut Alt+A). Automatically hides during timed CBT mocks, Daily DPP, and Daily GA exams.
                </p>
              </div>
              <button
                type="button"
                role="switch"
                data-testid="toggle-floating-copilot"
                aria-label="Show Floating AI Bubble"
                aria-checked={state.settings.showFloatingCopilot ?? true}
                onClick={() => {
                  const next = !(state.settings.showFloatingCopilot ?? true);
                  onUpdateSettings({ showFloatingCopilot: next });
                  showSaved(`Floating AI Tutor bubble ${next ? 'shown' : 'hidden'}.`);
                }}
                className={`relative inline-flex h-6 w-11 shrink-0 rounded-full transition-colors ${
                  (state.settings.showFloatingCopilot ?? true)
                    ? 'bg-[#6E261A] dark:bg-[#E0A92E]'
                    : 'bg-[#D8CBB8] dark:bg-[#3A2E28]'
                }`}
              >
                <span
                  className={`inline-block h-5 w-5 rounded-full bg-white shadow-sm transform transition-transform mt-0.5 ${
                    (state.settings.showFloatingCopilot ?? true) ? 'translate-x-5' : 'translate-x-0.5'
                  }`}
                />
              </button>
            </div>
          </div>
        </section>
      )}

      {/* TAB 3: Study & Exam Behavior */}
      {activeTab === 'study' && (
        <section className="rounded-[28px] squircle border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FFFFFF] dark:bg-[#1C1714] p-6 shadow-warm space-y-6">
          <form onSubmit={handleSaveStudyConfig} className="space-y-5">
            <div className="space-y-2.5">
              <h2 className="font-display text-base font-bold text-[#1C1613] dark:text-[#F5F0E8]">
                Daily Study Hour Target
              </h2>
              <div className="flex flex-wrap items-center gap-2">
                {[
                  { label: '4h (240m)', mins: 240 },
                  { label: '6h (360m)', mins: 360 },
                  { label: '8h (480m)', mins: 480 },
                ].map((p) => (
                  <button
                    key={p.mins}
                    type="button"
                    onClick={() => {
                      setDailyGoalInput(String(p.mins));
                      onUpdateSettings({ dailyGoalMinutes: p.mins });
                      showSaved(`Daily target set to ${p.label}.`);
                    }}
                    className={`px-4 py-2 rounded-full border text-xs font-semibold press-tactile ${
                      Number(dailyGoalInput) === p.mins
                        ? 'bg-[#6E261A] dark:bg-[#9E3E2E] border-[#6E261A] text-white'
                        : 'bg-[#FAF8F4] dark:bg-[#241D19] border-[#E8E0D5] dark:border-[#2E2520] text-[#1C1613] dark:text-[#F5F0E8]'
                    }`}
                  >
                    {p.label}
                  </button>
                ))}
                <input
                  type="number"
                  min={30}
                  max={720}
                  value={dailyGoalInput}
                  onChange={(e) => setDailyGoalInput(e.target.value)}
                  aria-label="Custom daily study goal in minutes"
                  className="w-28 h-9 rounded-full border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FAF8F4] dark:bg-[#130F0D] px-3.5 font-mono text-xs text-[#1C1613] dark:text-[#F5F0E8]"
                />
                <span className="text-xs text-[#61554D] dark:text-[#A99B8E]">min/day</span>
              </div>
            </div>

            <div className="space-y-3 pt-4 border-t border-[#EFE9DF] dark:border-[#2E2520]">
              <h2 className="font-display text-base font-bold text-[#1C1613] dark:text-[#F5F0E8]">
                Custom Pomodoro Durations &amp; Chime
              </h2>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-[#61554D] dark:text-[#A99B8E] mb-1">
                    Deep Work (min)
                  </label>
                  <input
                    type="number"
                    min={5}
                    max={180}
                    value={workMins}
                    onChange={(e) => setWorkMins(e.target.value)}
                    className="w-full h-10 rounded-full border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FAF8F4] dark:bg-[#130F0D] px-4 font-mono text-xs text-[#1C1613] dark:text-[#F5F0E8]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-[#61554D] dark:text-[#A99B8E] mb-1">
                    Short Break (min)
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={60}
                    value={shortBreakMins}
                    onChange={(e) => setShortBreakMins(e.target.value)}
                    className="w-full h-10 rounded-full border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FAF8F4] dark:bg-[#130F0D] px-4 font-mono text-xs text-[#1C1613] dark:text-[#F5F0E8]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-[#61554D] dark:text-[#A99B8E] mb-1">
                    Long Break (min)
                  </label>
                  <input
                    type="number"
                    min={5}
                    max={90}
                    value={longBreakMins}
                    onChange={(e) => setLongBreakMins(e.target.value)}
                    className="w-full h-10 rounded-full border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FAF8F4] dark:bg-[#130F0D] px-4 font-mono text-xs text-[#1C1613] dark:text-[#F5F0E8]"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => playTimerCompletionChime()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full bg-[#FDF6E3] dark:bg-[#2C2215] border border-[#EED89A] dark:border-[#5C441B] text-xs font-semibold text-[#8E620C] dark:text-[#E0A92E] press-tactile"
                >
                  <Volume2 className="w-3.5 h-3.5" />
                  Test Web Audio Chime
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 rounded-full bg-[#6E261A] hover:bg-[#571C13] dark:bg-[#9E3E2E] text-white text-xs font-semibold press-tactile"
                >
                  Save Timer Targets
                </button>
              </div>
            </div>
          </form>

          {/* Exam Behavior Toggles */}
          <div className="space-y-2.5 pt-4 border-t border-[#EFE9DF] dark:border-[#2E2520]">
            <h2 className="font-display text-base font-bold text-[#1C1613] dark:text-[#F5F0E8]">
              Exam &amp; PYQ Studio Behavior
            </h2>
            <div className="space-y-2">
              {[
                {
                  key: 'timerChimeEnabled' as const,
                  label: 'Timer Completion Chime (Web Audio API)',
                  desc: 'Play a gentle harmonic bell when a Pomodoro focus block finishes.',
                  val: state.settings.timerChimeEnabled ?? true,
                },
                {
                  key: 'autoHideRemoved2027' as const,
                  label: 'Auto-Hide Removed 2027 Syllabus Topics',
                  desc: 'Filter out legacy out-of-syllabus GATE PYQs by default in PYQ Studio.',
                  val: state.settings.autoHideRemoved2027 ?? true,
                },
                {
                  key: 'autoAddWrongToMistakes' as const,
                  label: 'Auto-Add Wrong Answers to Mistake Bucket',
                  desc: 'Automatically capture incorrect PYQ attempts for spaced revision.',
                  val: state.settings.autoAddWrongToMistakes ?? true,
                },
                {
                  key: 'showLivePaceTimer' as const,
                  label: 'Show Live Per-Question Pace Timer',
                  desc: 'Display live seconds spent per question and highlight >150s (1M) / >270s (2M) time sinks.',
                  val: state.settings.showLivePaceTimer ?? true,
                },
                {
                  key: 'enableKeyboardShortcuts' as const,
                  label: 'Enable Keyboard Shortcuts',
                  desc: 'Allow C (Calculator), F (Zen Fullscreen), N/P/S/B (PYQ CBT), Space/1/2/3 (Revision), Cmd+K.',
                  val: state.settings.enableKeyboardShortcuts ?? true,
                },
              ].map((item) => (
                <div
                  key={item.key}
                  className="flex items-center justify-between gap-4 rounded-[20px] bg-[#FAF8F4] dark:bg-[#241D19] border border-[#E8E0D5] dark:border-[#2E2520] px-4 py-3"
                >
                  <div>
                    <p className="text-xs font-semibold text-[#1C1613] dark:text-[#F5F0E8]">
                      {item.label}
                    </p>
                    <p className="text-[11px] text-[#61554D] dark:text-[#A99B8E] mt-0.5">
                      {item.desc}
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={item.val}
                    onClick={() => {
                      onUpdateSettings({ [item.key]: !item.val });
                      showSaved(`${item.label} ${!item.val ? 'enabled' : 'disabled'}.`);
                    }}
                    className={`relative inline-flex h-6 w-11 shrink-0 rounded-full transition-colors ${
                      item.val
                        ? 'bg-[#6E261A] dark:bg-[#E0A92E]'
                        : 'bg-[#D8CBB8] dark:bg-[#3A2E28]'
                    }`}
                  >
                    <span
                      className={`inline-block h-5 w-5 rounded-full bg-white shadow-sm transform transition-transform mt-0.5 ${
                        item.val ? 'translate-x-5' : 'translate-x-0.5'
                      }`}
                    />
                  </button>
                </div>
              ))}
            </div>
          </div>
        </section>
      )}

      {/* TAB 4: Data, Cache & Backup */}
      {activeTab === 'data' && (
        <div className="space-y-5">
          {/* GateR IndexedDB Cache & Re-Sync */}
          <section className="rounded-[28px] squircle border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FFFFFF] dark:bg-[#1C1714] p-6 shadow-warm space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="font-display text-base font-bold text-[#1C1613] dark:text-[#F5F0E8]">
                  Offline PYQ Bank &amp; Local Cache
                </h2>
                <p className="text-xs text-[#61554D] dark:text-[#A99B8E] mt-0.5">
                  Cached locally on your device for instant offline practice and zero-latency filtering.
                </p>
              </div>
              <button
                type="button"
                disabled={gaterSyncStatus === 'syncing'}
                onClick={handleResyncGateR}
                className="inline-flex items-center gap-2 h-10 px-4 rounded-full bg-[#6E261A] hover:bg-[#571C13] dark:bg-[#9E3E2E] text-white text-xs font-semibold disabled:opacity-60 press-tactile"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${gaterSyncStatus === 'syncing' ? 'animate-spin' : ''}`} />
                Refresh Question Bank
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="rounded-[18px] bg-[#FAF8F4] dark:bg-[#241D19] border border-[#E8E0D5] dark:border-[#2E2520] p-3.5">
                <p className="text-[10px] uppercase tracking-wider text-[#61554D] dark:text-[#A99B8E]">
                  Cached PYQs
                </p>
                <p className="font-mono text-lg font-bold text-[#1C1613] dark:text-[#F5F0E8] tabular-nums">
                  {Math.max(gaterCount, cacheInfo.count).toLocaleString()}
                </p>
              </div>
              <div className="rounded-[18px] bg-[#FAF8F4] dark:bg-[#241D19] border border-[#E8E0D5] dark:border-[#2E2520] p-3.5">
                <p className="text-[10px] uppercase tracking-wider text-[#61554D] dark:text-[#A99B8E]">
                  Local Cache Size
                </p>
                <p className="font-mono text-lg font-bold text-[#6E261A] dark:text-[#E0A92E] tabular-nums">
                  {formatBytesCompact(cacheInfo.bytes)}
                </p>
              </div>
              <div className="rounded-[18px] bg-[#FAF8F4] dark:bg-[#241D19] border border-[#E8E0D5] dark:border-[#2E2520] p-3.5">
                <p className="text-[10px] uppercase tracking-wider text-[#61554D] dark:text-[#A99B8E]">
                  Last Synced
                </p>
                <p className="font-mono text-xs font-semibold text-[#1C1613] dark:text-[#F5F0E8] mt-1">
                  {cacheInfo.syncedAt
                    ? new Date(cacheInfo.syncedAt).toLocaleString('en-IN', {
                        day: '2-digit',
                        month: 'short',
                        hour: '2-digit',
                        minute: '2-digit',
                      })
                    : 'Auto-synced'}
                </p>
              </div>
            </div>

            {resyncFeedback && (
              <p className="text-xs font-medium text-[#2E5E3E] dark:text-[#7BB88F]">
                {resyncFeedback}
              </p>
            )}
          </section>

          {/* Export PDF Study Report + JSON Backup */}
          <section className="rounded-[28px] squircle border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FFFFFF] dark:bg-[#1C1714] p-6 shadow-warm space-y-4">
            <div>
              <h2 className="font-display text-base font-bold text-[#1C1613] dark:text-[#F5F0E8]">
                70-Day Study Report (.PDF) &amp; JSON Backup
              </h2>
              <p className="text-xs sm:text-sm text-[#61554D] dark:text-[#A99B8E] mt-1">
                Export a crisp A4 vector PDF readiness report or take portable JSON snapshots of all syllabus progress, study logs, sketches, traps, and mocks.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={onExportStudyReportPdf}
                className="inline-flex items-center gap-2 h-10 px-5 rounded-full bg-[#FDF6E3] dark:bg-[#2C2215] border border-[#EED89A] dark:border-[#5C441B] text-[#6E261A] dark:text-[#E0A92E] text-xs font-bold press-tactile"
              >
                <FileDown className="h-3.5 w-3.5" />
                Export 70-Day Study Report (.pdf)
              </button>

              <button
                type="button"
                onClick={handleExportJson}
                className="inline-flex items-center gap-2 h-10 px-5 rounded-full bg-[#6E261A] hover:bg-[#571C13] dark:bg-[#9E3E2E] text-white text-xs font-semibold press-tactile"
              >
                <Download className="h-3.5 w-3.5" />
                Export Full Backup (.json)
              </button>

              <label className="inline-flex items-center gap-2 h-10 px-5 rounded-full border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FAF8F4] dark:bg-[#241D19] text-xs font-semibold text-[#1C1613] dark:text-[#F5F0E8] hover:bg-[#EFE9DF] dark:hover:bg-[#312722] cursor-pointer press-tactile">
                <Upload className="h-3.5 w-3.5" />
                Import Backup (.json)
                <input
                  type="file"
                  accept=".json,application/json"
                  onChange={handleImportFile}
                  className="sr-only"
                />
              </label>
            </div>

            {backupStatus && (
              <div
                className={`flex items-center gap-2 rounded-[20px] border px-4 py-2.5 text-xs font-semibold ${
                  backupStatus.type === 'ok'
                    ? 'border-[#B9D6C2] dark:border-[#254A33] bg-[#EBF5EE] dark:bg-[#152B1D] text-[#2E5E3E] dark:text-[#7BB88F]'
                    : 'border-[#EBC7C3] dark:border-[#5E2823] bg-[#FBEAE8] dark:bg-[#3A1E1B] text-[#B83227] dark:text-[#F08A80]'
                }`}
              >
                {backupStatus.type === 'ok' ? (
                  <Check className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                )}
                <span>{backupStatus.msg}</span>
              </div>
            )}
          </section>

          {/* Danger Zone: Safe Reset Confirmation */}
          <section className="rounded-[28px] squircle border border-[#EBC7C3] dark:border-[#5E2823] bg-[#FFFFFF] dark:bg-[#1C1714] p-6 shadow-warm flex flex-wrap items-center justify-between gap-4">
            <div>
              <h2 className="font-display text-base font-bold text-[#1C1613] dark:text-[#F5F0E8]">
                Reset Workspace Progress
              </h2>
              <p className="text-xs text-[#61554D] dark:text-[#A99B8E] mt-0.5">
                Clears syllabus progress, study logs, mistakes, sketches, mocks, and SRS review cards. Keeps cached GateR PYQs intact.
              </p>
            </div>

            {!confirmReset ? (
              <button
                type="button"
                onClick={() => setConfirmReset(true)}
                className="inline-flex items-center gap-1.5 h-10 px-4 rounded-full border border-[#EBC7C3] dark:border-[#5E2823] bg-[#FBEAE8] dark:bg-[#3A1E1B] text-[#B83227] dark:text-[#F08A80] text-xs font-semibold press-tactile"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Reset Progress
              </button>
            ) : (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setConfirmReset(false)}
                  className="h-9 px-4 rounded-full border border-[#E8E0D5] dark:border-[#2E2520] text-xs font-semibold text-[#61554D] dark:text-[#A99B8E]"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onResetAll();
                    setConfirmReset(false);
                    setBackupStatus({ type: 'ok', msg: 'Workspace restored to clean baseline.' });
                  }}
                  className="h-9 px-4 rounded-full bg-[#B83227] text-white text-xs font-semibold hover:bg-[#99271D] press-tactile"
                >
                  Confirm Reset
                </button>
              </div>
            )}
          </section>
        </div>
      )}

      {/* TAB 5: App & Offline (PWA Installation, Offline Cache & Home-Screen Shortcuts) */}
      {activeTab === 'app' && (
        <div className="space-y-5" data-testid="settings-app-offline-panel">
          <section className="rounded-[28px] squircle border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FFFFFF] dark:bg-[#1C1714] p-6 shadow-warm space-y-5">
            {!pwaInstalled && !pwaDismissed ? (
              <div
                data-testid="settings-pwa-install-card"
                className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-2 border-b border-[#EFE9DF] dark:border-[#2E2520]"
              >
                <div className="flex items-center gap-4">
                  <img
                    src="/icon.svg"
                    alt="GATE CSE '27 App Icon"
                    className="h-16 w-16 rounded-[18px] shadow-md border border-[#C89216]/45 shrink-0"
                  />
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="font-display text-base font-bold text-[#1C1613] dark:text-[#F5F0E8]">
                        Install GATE &apos;27 App
                      </h2>
                      <span className="inline-flex items-center gap-1 rounded-full bg-[#FDF6E3] dark:bg-[#2C2215] border border-[#EED89A] dark:border-[#5C441B] px-2.5 py-0.5 text-[11px] font-bold text-[#8E620C] dark:text-[#E0A92E]">
                        Android · iOS · Desktop
                      </span>
                    </div>
                    <p className="text-xs text-[#61554D] dark:text-[#A99B8E] mt-1">
                      Launch GATE &apos;27 full-screen without browser bars, with offline PYQs, Focus Timer, and home-screen shortcuts.
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    data-testid="settings-install-app-btn"
                    onClick={onTriggerPwaInstall}
                    className="inline-flex items-center gap-2 h-10 px-5 rounded-full bg-[#6E261A] hover:bg-[#571C13] dark:bg-[#9E3E2E] text-white text-xs font-semibold shadow-sm press-tactile"
                  >
                    <Download className="w-3.5 h-3.5" />
                    {pwaCanPrompt ? "Install GATE '27 Now" : "Install GATE '27 App"}
                  </button>
                  <button
                    type="button"
                    onClick={onOpenPwaGuide}
                    className="inline-flex items-center gap-1.5 h-10 px-4 rounded-full border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FAF8F4] dark:bg-[#241D19] text-xs font-semibold text-[#61554D] dark:text-[#D8CBB8] hover:border-[#C89216] press-tactile"
                  >
                    Install Guide
                  </button>
                  <button
                    type="button"
                    data-testid="settings-dismiss-pwa-btn"
                    onClick={onDismissPwaInstall}
                    aria-label="Dismiss install banner"
                    title="Dismiss install prompt"
                    className="inline-flex items-center justify-center h-10 w-10 rounded-full border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FAF8F4] dark:bg-[#241D19] text-[#61554D] dark:text-[#A99B8E] hover:text-[#1C1613] dark:hover:text-[#F5F0E8] press-tactile"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <Smartphone className="h-4 w-4 text-[#6E261A] dark:text-[#E0A92E]" />
                  <h2 className="font-display text-base font-bold text-[#1C1613] dark:text-[#F5F0E8]">
                    App &amp; Offline Readiness
                  </h2>
                  {pwaInstalled && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-[#EBF5EE] dark:bg-[#152B1D] border border-[#B9D6C2] dark:border-[#254A33] px-2.5 py-0.5 text-[11px] font-bold text-[#2E5E3E] dark:text-[#7BB88F]">
                      <CheckCircle2 className="w-3 h-3" />
                      Installed
                    </span>
                  )}
                </div>
                {!pwaInstalled && (
                  <button
                    type="button"
                    onClick={onOpenPwaGuide}
                    className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-full border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FAF8F4] dark:bg-[#241D19] text-xs font-semibold text-[#61554D] dark:text-[#D8CBB8] hover:border-[#C89216] press-tactile"
                  >
                    Install Guide
                  </button>
                )}
              </div>
            )}

            {/* Live Offline Status */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="rounded-[20px] bg-[#FAF8F4] dark:bg-[#241D19] border border-[#E8E0D5] dark:border-[#2E2520] p-4">
                <p className="text-[10px] uppercase tracking-wider font-semibold text-[#61554D] dark:text-[#A99B8E]">
                  Network Status
                </p>
                <div className="mt-1.5 flex items-center gap-2 text-sm font-bold text-[#1C1613] dark:text-[#F5F0E8]">
                  {isOnline ? (
                    <>
                      <Wifi className="w-4 h-4 text-[#2E5E3E] dark:text-[#7BB88F]" />
                      <span>Online &amp; Syncing</span>
                    </>
                  ) : (
                    <>
                      <WifiOff className="w-4 h-4 text-[#C89216] dark:text-[#E0A92E]" />
                      <span>Offline Mode</span>
                    </>
                  )}
                </div>
              </div>

              <div className="rounded-[20px] bg-[#FAF8F4] dark:bg-[#241D19] border border-[#E8E0D5] dark:border-[#2E2520] p-4">
                <p className="text-[10px] uppercase tracking-wider font-semibold text-[#61554D] dark:text-[#A99B8E]">
                  Offline Workspace
                </p>
                <p className="mt-1.5 text-sm font-bold text-[#6E261A] dark:text-[#E0A92E]">
                  {swActive ? 'Active & Ready Offline' : 'Ready on Standalone URL'}
                </p>
              </div>

              <div className="rounded-[20px] bg-[#FAF8F4] dark:bg-[#241D19] border border-[#E8E0D5] dark:border-[#2E2520] p-4">
                <p className="text-[10px] uppercase tracking-wider font-semibold text-[#61554D] dark:text-[#A99B8E]">
                  Offline Question Bank
                </p>
                <p className="mt-1.5 font-mono text-sm font-bold tabular-nums text-[#1C1613] dark:text-[#F5F0E8]">
                  {Math.max(gaterCount, cacheInfo.count).toLocaleString()} PYQs ({formatBytesCompact(cacheInfo.bytes)})
                </p>
              </div>
            </div>

            {/* App Shortcuts Preview */}
            <div className="rounded-[20px] bg-[#FAF8F4] dark:bg-[#241D19] border border-[#E8E0D5] dark:border-[#2E2520] p-4 space-y-2.5">
              <p className="text-xs font-bold text-[#1C1613] dark:text-[#F5F0E8]">
                Home-Screen Long-Press Shortcuts Included
              </p>
              <div className="flex flex-wrap gap-2">
                {[
                  { label: 'Start Focus Timer', route: '/?tab=focus' },
                  { label: 'PYQ Studio', route: '/?tab=pyq' },
                  { label: 'Mock Logs', route: '/?tab=mocks' },
                ].map((sc) => (
                  <span
                    key={sc.route}
                    className="inline-flex items-center gap-1.5 rounded-full border border-[#E8E0D5] dark:border-[#352A24] bg-white dark:bg-[#1C1714] px-3 py-1 text-xs font-medium text-[#1C1613] dark:text-[#F5F0E8]"
                  >
                    <span className="h-1.5 w-1.5 rounded-full bg-[#C89216]" />
                    {sc.label}
                  </span>
                ))}
              </div>
            </div>
          </section>
        </div>
      )}
    </div>
  );
};
