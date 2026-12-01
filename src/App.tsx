import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AppState,
  DailyNewPreset,
  DeckDefinition,
  ElevenLabsSettings,
  LearningPhaseId,
  NavTab,
  SettingsSectionId,
  SpeechAccent,
  SpeechRate,
  ReviewRatingKey,
  StudyStage,
  ThemePreference,
  TtsProvider,
  VocabCard,
} from './types';
import {
  createPersonalDeck,
  DEFAULT_CUSTOM_DECK_ID,
  LEARNING_PHASES,
  STARTER_CARDS,
  STARTER_DECKS,
} from './data';
import {
  createInitialAppState,
  getLocalDateKey,
  loadAppState,
  saveAppState,
} from './storage/state';
import {
  fetchSyncState,
  getOrCreateSyncId,
  getSyncMeta,
  getSyncStatus,
  isNewerThan,
  isSyncEnabled,
  pushSyncState,
  setSyncEnabled,
  setSyncId,
  setSyncMeta,
  SyncError,
  type SyncMeta,
} from './cloud/sync';
import {
  calculateProgressStats,
  grantExtraNewCards,
} from './srs/engine';
import { completeListening, completeStudyAnswer, getDailyStudy, markStageFinished } from './srs/dailyStudy';
import {
  checkServerTtsStatus,
  isElevenLabsConfigured,
  loadElevenLabsApiKey,
  type ServerTtsStatus,
} from './speech/elevenlabs';
import { stopSpeaking } from './speech/tts';
import { AppHeader } from './components/AppHeader';
import { TodayView } from './components/TodayView';
import { ProgressView } from './components/ProgressView';
import { SettingsView } from './components/SettingsView';
import { ReviewSession } from './components/ReviewSession';
import { VoiceSettingsModal } from './components/VoiceSettingsModal';
import { Toast, type ToastMessage } from './components/Toast';

export default function App() {
  const [state, setState] = useState<AppState>(() => loadAppState());
  const [activeTab, setActiveTab] = useState<NavTab>('today');
  const [settingsSection, setSettingsSection] = useState<SettingsSectionId>('learning');
  const [session, setSession] = useState<{ stage: StudyStage; dateKey: string; readOnly: boolean } | null>(null);
  const [studyClock, setStudyClock] = useState(() => new Date());
  const dateKey = getLocalDateKey(studyClock);
  const currentSession = session?.dateKey === dateKey ? session : null;
  const [isVoiceModalOpen, setIsVoiceModalOpen] = useState(false);
  const [serverTtsStatus, setServerTtsStatus] = useState<ServerTtsStatus>({
    available: false,
    serverConfigured: false,
  });
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const firstThemeSyncRef = useRef(true);

  // --- Cloud Sync (Cloudflare D1, free plan) — issue #1, opt-in ------------
  // localStorage stays the source of truth offline; the cloud is only a
  // second copy keyed by a user-owned sync code. See src/cloud/sync.ts.
  const [syncEnabled, setSyncEnabledState] = useState<boolean>(() => isSyncEnabled());
  const [syncId, setSyncIdState] = useState<string>(() => getOrCreateSyncId());
  const [syncInfo, setSyncInfo] = useState<{
    lastSynced: string | null;
    error: string | null;
    syncing: boolean;
    configured: boolean | null;
  }>({ lastSynced: null, error: null, syncing: false, configured: null });
  const syncEnabledRef = useRef(syncEnabled);
  const stateRef = useRef(state);
  const lastSyncedJsonRef = useRef<string | null>(null);
  const syncTimerRef = useRef<number | null>(null);
  const pullDoneRef = useRef(false);
  const pullAttemptedRef = useRef(false);

  useEffect(() => {
    let active = true;
    void checkServerTtsStatus().then((status) => {
      if (!active) return;
      setServerTtsStatus(status);
    });
    return () => {
      active = false;
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!serverTtsStatus.available) return;
    const ready = isElevenLabsConfigured(
      serverTtsStatus,
      state.settings.elevenLabs,
      loadElevenLabsApiKey().length > 0
    );
    if (state.settings.ttsProvider === 'elevenlabs' && !ready) {
      setState((prev) => ({
        ...prev,
        settings: {
          ...prev.settings,
          ttsProvider: 'browser',
        },
      }));
    }
  }, [
    serverTtsStatus,
    state.settings.ttsProvider,
    state.settings.elevenLabs,
  ]);

  const notify = useCallback((tone: ToastMessage['tone'], text: string) => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setToast({ id: String(Date.now()), tone, text });
    if (tone !== 'error') {
      toastTimerRef.current = window.setTimeout(() => {
        setToast(null);
      }, 3600);
    }
  }, []);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  useEffect(() => {
    syncEnabledRef.current = syncEnabled;
  }, [syncEnabled]);

  // Initial cloud pull (once): only when sync is enabled. If the cloud copy
  // is newer than the last synced timestamp, it replaces local state.
  // Offline / server errors are swallowed here — localStorage keeps working.
  useEffect(() => {
    if (pullAttemptedRef.current) return;
    pullAttemptedRef.current = true;
    if (!isSyncEnabled()) {
      pullDoneRef.current = true;
      return;
    }
    let active = true;
    void (async () => {
      try {
        const status = await getSyncStatus();
        if (!active) return;
        setSyncInfo((prev) => ({ ...prev, configured: status.configured }));
        if (!status.configured) {
          setSyncInfo((prev) => ({
            ...prev,
            error: 'Cloud Sync belum dikonfigurasi di server (D1).',
          }));
          return;
        }
        const code = getOrCreateSyncId();
        const cloud = await fetchSyncState(code);
        if (!active || !cloud) return;
        const meta = getSyncMeta();
        if (isNewerThan(cloud.updatedAt, meta?.updatedAt ?? null)) {
          lastSyncedJsonRef.current = JSON.stringify(cloud.state);
          setSyncMeta({ syncId: code, updatedAt: cloud.updatedAt });
          setSyncInfo((prev) => ({ ...prev, lastSynced: cloud.updatedAt, error: null }));
          setState(cloud.state);
        }
      } catch (err) {
        if (!active) return;
        setSyncInfo((prev) => ({
          ...prev,
          error: err instanceof Error ? err.message : 'Gagal mengambil data dari cloud.',
        }));
      } finally {
        pullDoneRef.current = true;
      }
    })();
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const syncNow = useCallback(async (): Promise<boolean> => {
    const code = getOrCreateSyncId();
    setSyncInfo((prev) => ({ ...prev, syncing: true, error: null }));
    try {
      const status = await getSyncStatus();
      setSyncInfo((prev) => ({ ...prev, configured: status.configured }));
      if (!status.configured) {
        throw new SyncError('sync_unavailable', 'Cloud Sync belum dikonfigurasi di server (D1).', 503);
      }
      const current = stateRef.current;
      const cloud = await fetchSyncState(code);
      const meta = getSyncMeta();
      if (cloud && isNewerThan(cloud.updatedAt, meta?.updatedAt ?? null)) {
        // Cloud is newer — pull it (last-write-wins).
        lastSyncedJsonRef.current = JSON.stringify(cloud.state);
        setSyncMeta({ syncId: code, updatedAt: cloud.updatedAt });
        setSyncInfo((prev) => ({ ...prev, lastSynced: cloud.updatedAt, syncing: false }));
        setState(cloud.state);
        return true;
      }
      const updatedAt = new Date().toISOString();
      const pushed = await pushSyncState(code, current, globalThis.fetch, updatedAt);
      const nextMeta: SyncMeta = { syncId: code, updatedAt: pushed.updatedAt };
      setSyncMeta(nextMeta);
      lastSyncedJsonRef.current = JSON.stringify(current);
      setSyncInfo((prev) => ({ ...prev, lastSynced: pushed.updatedAt, syncing: false }));
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Sinkronisasi gagal.';
      setSyncInfo((prev) => ({ ...prev, error: message, syncing: false }));
      return false;
    }
  }, []);

  const handleToggleSync = useCallback(
    (enabled: boolean) => {
      setSyncEnabled(enabled);
      syncEnabledRef.current = enabled;
      setSyncEnabledState(enabled);
      if (enabled) {
        void syncNow().then((ok) => {
          notify(ok ? 'success' : 'error', ok ? 'Cloud Sync aktif. Data disinkronkan.' : 'Cloud Sync aktif, tetapi sinkronisasi gagal. Data tetap tersimpan lokal.');
        });
      } else {
        notify('info', 'Cloud Sync dimatikan. Data tetap tersimpan di perangkat ini.');
      }
    },
    [notify, syncNow]
  );

  const handleSetSyncId = useCallback(
    (nextId: string) => {
      if (!setSyncId(nextId)) {
        notify('error', 'Kode sinkronisasi tidak valid (8–64 karakter huruf, angka, - atau _).');
        return;
      }
      setSyncIdState(nextId);
      lastSyncedJsonRef.current = null;
      void syncNow().then((ok) => {
        notify(ok ? 'success' : 'error', ok ? 'Kode sinkronisasi diganti dan data disinkronkan.' : 'Kode diganti, tetapi sinkronisasi gagal. Coba lagi nanti.');
      });
    },
    [notify, syncNow]
  );

  const handleSyncNow = useCallback(() => {
    void syncNow().then((ok) => {
      notify(ok ? 'success' : 'error', ok ? 'Sinkronisasi selesai.' : 'Sinkronisasi gagal. Data tetap tersimpan lokal.');
    });
  }, [notify, syncNow]);

  useEffect(() => {
    saveAppState(state);
    // Debounced cloud push (only when enabled and the initial pull is done).
    // Skipped when nothing changed since the last successful sync.
    if (!syncEnabledRef.current || !pullDoneRef.current) return;
    const json = JSON.stringify(state);
    if (lastSyncedJsonRef.current === json) return;
    if (syncTimerRef.current !== null) {
      window.clearTimeout(syncTimerRef.current);
    }
    syncTimerRef.current = window.setTimeout(() => {
      syncTimerRef.current = null;
      const code = getOrCreateSyncId();
      const updatedAt = new Date().toISOString();
      void pushSyncState(code, state, globalThis.fetch, updatedAt)
        .then((pushed) => {
          setSyncMeta({ syncId: code, updatedAt: pushed.updatedAt });
          lastSyncedJsonRef.current = json;
          setSyncInfo((prev) => ({ ...prev, lastSynced: pushed.updatedAt, error: null }));
        })
        .catch((err: unknown) => {
          setSyncInfo((prev) => ({
            ...prev,
            error: err instanceof Error ? err.message : 'Gagal menyimpan ke cloud.',
          }));
        });
    }, 1500);
    return () => {
      if (syncTimerRef.current !== null) {
        window.clearTimeout(syncTimerRef.current);
        syncTimerRef.current = null;
      }
    };
  }, [state]);

  useEffect(() => {
    const refreshClock = () => setStudyClock(new Date());
    const timer = window.setInterval(refreshClock, 60_000);
    window.addEventListener('focus', refreshClock);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refreshClock);
    };
  }, []);

  const [systemDark, setSystemDark] = useState<boolean>(() =>
    typeof window !== 'undefined' && window.matchMedia
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : false
  );

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const listener = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener('change', listener);
    return () => mq.removeEventListener('change', listener);
  }, []);

  const isDark =
    state.settings.theme === 'dark' || (state.settings.theme === 'system' && systemDark);

  useEffect(() => {
    const root = document.documentElement;
    if (!firstThemeSyncRef.current) {
      root.classList.add('theme-switching');
    }
    firstThemeSyncRef.current = false;
    if (isDark) root.classList.add('dark');
    else root.classList.remove('dark');
    void getComputedStyle(root).opacity;
    const raf = window.requestAnimationFrame(() => {
      root.classList.remove('theme-switching');
    });
    return () => window.cancelAnimationFrame(raf);
  }, [isDark]);

  useEffect(() => {
    const tabTitles: Record<NavTab, string> = {
      today: 'Hari Ini',
      progress: 'Progres',
      settings: 'Setelan',
    };
    document.title = currentSession
      ? (currentSession.stage === 'listening' ? 'Listening' : 'Tebak Kata')
      : tabTitles[activeTab];
  }, [activeTab, currentSession]);

  const allDecks: DeckDefinition[] = useMemo(() => {
    const hasPersonalCards = state.customCards.some((c) => c.deckId === DEFAULT_CUSTOM_DECK_ID);
    const hasPersonalDeck = state.customDecks.some((d) => d.id === DEFAULT_CUSTOM_DECK_ID);
    const extraPersonal = hasPersonalCards && !hasPersonalDeck ? [createPersonalDeck()] : [];
    return [...STARTER_DECKS, ...extraPersonal, ...state.customDecks];
  }, [state.customCards, state.customDecks]);

  const allCards: VocabCard[] = useMemo(
    () => [...STARTER_CARDS, ...state.customCards],
    [state.customCards]
  );

  const activeDecks = useMemo(() => {
    const set = new Set(state.settings.activeDeckIds);
    return allDecks.filter((d) => set.has(d.id));
  }, [allDecks, state.settings.activeDeckIds]);

  const study = useMemo(() => getDailyStudy(state, allCards, studyClock), [state, allCards, studyClock]);

  const stats = useMemo(
    () =>
      calculateProgressStats({
        cards: allCards,
        progress: state.progress,
        dailyActivity: state.dailyActivity,
        now: studyClock,
      }),
    [allCards, state.progress, state.dailyActivity, studyClock]
  );

  const handleChangeTheme = (theme: ThemePreference) => {
    setState((prev) => ({
      ...prev,
      settings: {
        ...prev.settings,
        theme,
      },
    }));
  };

  const handleOpenSettingsSection = (section: SettingsSectionId) => {
    setSettingsSection(section);
    setActiveTab('settings');
  };

  const handleChangePhase = (phaseId: LearningPhaseId) => {
    const phase = LEARNING_PHASES.find((p) => p.id === phaseId);
    if (!phase) return;

    setState((prev) => {
      const starterIdSet = new Set(STARTER_DECKS.map((d) => d.id));
      const preservedCustomActive = prev.settings.activeDeckIds.filter(
        (id) => !starterIdSet.has(id)
      );
      const nextActive = Array.from(
        new Set([...phase.recommendedDeckIds, ...preservedCustomActive])
      );

      return {
        ...prev,
        settings: {
          ...prev.settings,
          phaseId,
          activeDeckIds: nextActive,
          showIndonesianHint: phase.suggestedHintDefault,
        },
      };
    });

    notify(
      'success',
      `${phase.title} (${phase.cefrTarget}) aktif. Deck rekomendasi otomatis dipilih.`
    );
  };

  const handleChangeAccent = (accent: SpeechAccent) => {
    setState((prev) => ({
      ...prev,
      settings: { ...prev.settings, accent },
    }));
  };

  const handleChangeSpeechRate = (speechRate: SpeechRate) => {
    setState((prev) => ({
      ...prev,
      settings: { ...prev.settings, speechRate },
    }));
  };

  const handleChangeTtsProvider = (ttsProvider: TtsProvider) => {
    setState((prev) => ({
      ...prev,
      settings: { ...prev.settings, ttsProvider },
    }));
  };

  const handleChangeElevenLabs = (elevenLabs: ElevenLabsSettings) => {
    setState((prev) => ({
      ...prev,
      settings: { ...prev.settings, elevenLabs },
    }));
  };

  const handleToggleDeck = (deckId: string) => {
    setState((prev) => {
      const exists = prev.settings.activeDeckIds.includes(deckId);
      const nextIds = exists
        ? prev.settings.activeDeckIds.filter((id) => id !== deckId)
        : [...prev.settings.activeDeckIds, deckId];
      return {
        ...prev,
        settings: { ...prev.settings, activeDeckIds: nextIds },
      };
    });
  };

  const handleChangeDailyNewLimit = (dailyNewLimit: DailyNewPreset) => {
    setState((prev) => ({
      ...prev,
      settings: { ...prev.settings, dailyNewLimit },
    }));
    notify('info', `Jatah kata baru harian diatur ke ${dailyNewLimit} kartu/hari.`);
  };

  const handleStartStudy = (extra = false) => {
    const now = new Date();
    const current = getDailyStudy(state, allCards, now);
    const canAddExtra =
      extra &&
      (current.clozeCards.length === 0 || current.clozeFinished) &&
      current.extraCount > 0;
    const base = canAddExtra
      ? grantExtraNewCards(state, current.extraCount, now)
      : state;
    const next = base === state ? current : getDailyStudy(base, allCards, now);
    setStudyClock(now);
    const needsListening = next.listeningCards.length > 0 && !next.listeningFinished;
    const needsCloze = next.clozeCards.length > 0 && !next.clozeFinished;
    if (!needsListening && !needsCloze) return;
    setState({ ...base, dailyStudy: next.plan });
    setSession({
      dateKey: next.plan.dateKey,
      stage: needsListening ? 'listening' : 'cloze',
      readOnly: false,
    });
  };

  const handleStartStage = (stage: StudyStage) => {
    const now = new Date();
    const current = getDailyStudy(state, allCards, now);
    setStudyClock(now);
    if (stage === 'listening') {
      if (current.listeningCards.length === 0) return;
      setState((prev) => ({ ...prev, dailyStudy: current.plan }));
      setSession({
        dateKey: current.plan.dateKey,
        stage: 'listening',
        readOnly: current.listeningFinished,
      });
      return;
    }
    if (
      (current.listeningCards.length > 0 && !current.listeningFinished) ||
      current.clozeCards.length === 0
    ) {
      return;
    }
    setState((prev) => ({ ...prev, dailyStudy: current.plan }));
    setSession({
      dateKey: current.plan.dateKey,
      stage: 'cloze',
      readOnly: current.clozeFinished,
    });
  };

  const handleExitStudy = useCallback(() => {
    stopSpeaking();
    setStudyClock(new Date());
    setSession(null);
    setIsVoiceModalOpen(false);
    requestAnimationFrame(() => document.getElementById('today-title')?.focus());
  }, []);

  useEffect(() => {
    if (session && session.dateKey !== dateKey) {
      handleExitStudy();
    }
  }, [session, dateKey, handleExitStudy]);

  const handleRating = (card: VocabCard, rating: ReviewRatingKey) => {
    const now = new Date();
    if (getLocalDateKey(now) !== dateKey) {
      handleExitStudy();
      return false;
    }
    const result = currentSession?.stage === 'listening'
      ? { nextState: completeListening(state, dateKey, card.id, rating) }
      : completeStudyAnswer(state, dateKey, card, rating, now);
    if (!result) return false;
    if (result.nextState !== state) {
      setState(result.nextState);
    }
    return true;
  };

  const handleImportCards = (newCards: VocabCard[], newDeckTitle?: string) => {
    if (newCards.length === 0) return;
    const targetDeckId = newCards[0].deckId;

    setState((prev) => {
      const nextCustomDecks = [...prev.customDecks];
      if (newDeckTitle && !nextCustomDecks.some((d) => d.id === targetDeckId)) {
        nextCustomDecks.push({
          id: targetDeckId,
          title: newDeckTitle,
          subtitle: 'Deck Kustom',
          description: 'Deck kosakata yang Anda buat atau impor sendiri.',
          cefrRange: 'A2–C1',
          recommendedPhases: ['phase-1', 'phase-2', 'phase-3', 'phase-4'],
          phaseLabel: 'Kustom',
          isStarter: false,
        });
      }

      const nextActiveDeckIds = prev.settings.activeDeckIds.includes(targetDeckId)
        ? prev.settings.activeDeckIds
        : [...prev.settings.activeDeckIds, targetDeckId];

      return {
        ...prev,
        settings: {
          ...prev.settings,
          activeDeckIds: nextActiveDeckIds,
        },
        customDecks: nextCustomDecks,
        customCards: [...prev.customCards, ...newCards],
      };
    });
  };

  const handleRestoreState = (restored: AppState) => {
    setState(restored);
  };

  const handleResetProgress = () => {
    setState((prev) => ({
      ...createInitialAppState(),
      settings: {
        ...prev.settings,
      },
      customDecks: prev.customDecks,
      customCards: prev.customCards,
    }));
    notify('info', 'Progres review direset. Kartu kustom Anda tetap disimpan.');
  };

  const skipLink = (
    <a
      href="#main-content"
      className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-xl focus:px-4 focus:py-2.5 focus:text-sm focus:font-semibold"
      style={{
        backgroundColor: 'var(--accent-solid)',
        color: 'var(--text-on-accent)',
      }}
    >
      Langsung ke konten utama
    </a>
  );

  const voiceModal = (
    <VoiceSettingsModal
      isOpen={isVoiceModalOpen}
      accent={state.settings.accent}
      speechRate={state.settings.speechRate}
      ttsProvider={state.settings.ttsProvider}
      elevenLabs={state.settings.elevenLabs}
      serverStatus={serverTtsStatus}
      onClose={() => setIsVoiceModalOpen(false)}
      onChangeAccent={handleChangeAccent}
      onChangeSpeechRate={handleChangeSpeechRate}
      onChangeProvider={handleChangeTtsProvider}
      onChangeElevenLabs={handleChangeElevenLabs}
      onNotify={notify}
    />
  );

  if (currentSession) {
    return (
      <>
        {skipLink}
        <ReviewSession
          key={`${currentSession.dateKey}-${currentSession.stage}-${currentSession.readOnly ? 'ro' : 'active'}`}
          stage={currentSession.stage}
          study={study}
          readOnly={currentSession.readOnly}
          settings={state.settings}
          decks={allDecks}
          onRate={handleRating}
          onContinueToCloze={
            currentSession.stage === 'listening' && study.clozeCards.length > 0 && !study.clozeFinished
              ? () => setSession({ dateKey: currentSession.dateKey, stage: 'cloze', readOnly: false })
              : undefined
          }
          onFinishStage={() => {
            const totalCards =
              currentSession.stage === 'listening'
                ? study.listeningCards.length
                : study.clozeCards.length;
            setState((prev) => markStageFinished(prev, dateKey, currentSession.stage, totalCards));
          }}
          onOpenVoiceSettings={() => setIsVoiceModalOpen(true)}
          onExit={handleExitStudy}
        />
        {voiceModal}
        <Toast toast={toast} onDismiss={() => setToast(null)} />
      </>
    );
  }

  return (
    <div className="min-h-dvh flex flex-col">
      {skipLink}
      <AppHeader
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        streak={stats.currentStreak}
        dueBadgeCount={study.cloze.length}
      />

      <main
        id="main-content"
        tabIndex={-1}
        className="mx-auto w-full max-w-5xl flex-1 px-[clamp(12px,3vw,1.5rem)] pt-8 pb-28 sm:pt-10 md:pt-12 md:pb-12"
      >
        {activeTab === 'today' && (
          <TodayView
            study={study}
            activeDecks={activeDecks}
            onStart={() => handleStartStudy()}
            onStartStage={handleStartStage}
            onAddExtra={() => handleStartStudy(true)}
            onGoToDecks={() => handleOpenSettingsSection('decks')}
          />
        )}

        {activeTab === 'progress' && (
          <ProgressView stats={stats} />
        )}

        {activeTab === 'settings' && (
          <SettingsView
            state={state}
            activeSection={settingsSection}
            onSelectSection={setSettingsSection}
            phaseId={state.settings.phaseId}
            dailyNewLimit={state.settings.dailyNewLimit}
            theme={state.settings.theme}
            accent={state.settings.accent}
            speechRate={state.settings.speechRate}
            ttsProvider={state.settings.ttsProvider}
            elevenLabs={state.settings.elevenLabs}
            serverStatus={serverTtsStatus}
            decks={allDecks}
            allCards={allCards}
            progress={state.progress}
            activeDeckIds={state.settings.activeDeckIds}
            onChangePhase={handleChangePhase}
            onChangeDailyNewLimit={handleChangeDailyNewLimit}
            onChangeTheme={handleChangeTheme}
            onChangeAccent={handleChangeAccent}
            onChangeSpeechRate={handleChangeSpeechRate}
            onChangeProvider={handleChangeTtsProvider}
            onChangeElevenLabs={handleChangeElevenLabs}
            onToggleDeck={handleToggleDeck}
            onImportCards={handleImportCards}
            onRestoreState={handleRestoreState}
            onResetProgress={handleResetProgress}
            syncEnabled={syncEnabled}
            syncId={syncId}
            syncLastSynced={syncInfo.lastSynced}
            syncError={syncInfo.error}
            syncing={syncInfo.syncing}
            syncConfigured={syncInfo.configured}
            onToggleSync={handleToggleSync}
            onSyncNow={handleSyncNow}
            onSetSyncId={handleSetSyncId}
            onNotify={notify}
          />
        )}
      </main>

      {voiceModal}
      <Toast toast={toast} onDismiss={() => setToast(null)} />
    </div>
  );
}
