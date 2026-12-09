import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { Header } from './components/Header';
import { ReaderView } from './components/ReaderView';
import { PlaybackBar } from './components/PlaybackBar';
import { ImportModal } from './components/ImportModal';
import { VoiceSettingsModal } from './components/VoiceSettingsModal';
import { LibraryModal } from './components/LibraryModal';
import { AppearanceModal } from './components/AppearanceModal';
import { ShortcutsModal } from './components/ShortcutsModal';
import { DuplicateFileDialog } from './components/DuplicateFileDialog';
import { ArticleDocument, DisplaySettings, VoiceSettings } from './types';
import { TTSController } from './services/ttsService';
import { parseTextIntoDocument } from './utils/textParser';
import { processBinaryFileResponse } from './utils/fileParser';
import { buildDocumentHashTable, findDuplicateDocument, generateFileHashCode } from './utils/fileHasher';
import { SAMPLE_ARTICLES } from './data/sampleArticles';
import {
  saveArticleToStorage,
  getAllArticlesFromStorage,
  sanitizeStoredArticle,
  updateArticleProgress,
  getSettings,
  saveSettings,
  getActiveDocId,
  saveActiveDocId,
  SETTINGS_KEY,
  DISPLAY_KEY,
} from './utils/storage';
import { AlertCircle, CheckCircle, Info } from 'lucide-react';

const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  engine: 'edgetts',
  geminiVoice: 'Kore',
  edgeVoice: 'en-US-AriaNeural',
  webSpeechVoiceURI: '',
  openAIVoice: 'alloy',
  elevenLabsVoiceId: '21m00Tcm4TlvDq8ikWAM',
  rate: 1.0,
  pitch: 1.0,
  volume: 1.0,
  autoScroll: true,
  autoPlayOnDocumentLoad: false,
};

const DEFAULT_DISPLAY_SETTINGS: DisplaySettings = {
  theme: 'paper',
  fontFamily: 'serif',
  fontSize: 'base',
  lineHeight: 'normal',
  textAlign: 'left',
  focusMode: false,
  bionicReading: false,
  showPageBreaks: false, // Default is off (Seamless mode)
  defaultTableDisplay: 'both', // 'pdf' | 'table' | 'both'
};

export default function App() {
  // Voice & Display settings
  const [voiceSettings, setVoiceSettings] = useState<VoiceSettings>(() => {
    const loaded = getSettings<VoiceSettings>(SETTINGS_KEY, DEFAULT_VOICE_SETTINGS);
    if (loaded.engine === 'gemini' && !loaded.customGeminiKey?.trim()) {
      return { ...loaded, engine: 'edgetts' };
    }
    return loaded;
  });

  const [displaySettings, setDisplaySettings] = useState<DisplaySettings>(() =>
    getSettings<DisplaySettings>(DISPLAY_KEY, DEFAULT_DISPLAY_SETTINGS)
  );

  // Document & Reading State
  const [document, setDocument] = useState<ArticleDocument>(() => {
    return parseTextIntoDocument(SAMPLE_ARTICLES[0].content, {
      title: SAMPLE_ARTICLES[0].title,
      author: SAMPLE_ARTICLES[0].author,
      fileType: 'manual',
      id: SAMPLE_ARTICLES[0].id,
    });
  });

  const documentRef = useRef<ArticleDocument>(document);
  useEffect(() => {
    documentRef.current = document;
  }, [document]);

  const [currentSentenceIndex, setCurrentSentenceIndex] = useState(0);
  const currentSentenceIndexRef = useRef(0);
  useEffect(() => {
    currentSentenceIndexRef.current = currentSentenceIndex;
  }, [currentSentenceIndex]);

  const [currentWordIndex, setCurrentWordIndex] = useState<number | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [savedArticles, setSavedArticles] = useState<ArticleDocument[]>([]);
  const [notification, setNotification] = useState<{ message: string; type: 'info' | 'success' | 'error' } | null>(
    null
  );

  // Modals state
  const [isImportOpen, setIsImportOpen] = useState(false);
  const [isVoiceOpen, setIsVoiceOpen] = useState(false);
  const [isLibraryOpen, setIsLibraryOpen] = useState(false);
  const [isAppearanceOpen, setIsAppearanceOpen] = useState(false);
  const [isShortcutsOpen, setIsShortcutsOpen] = useState(false);

  // Duplicate File Detection State
  const [duplicateConflict, setDuplicateConflict] = useState<{
    incomingDoc: ArticleDocument;
    existingDoc: ArticleDocument;
  } | null>(null);

  // Fast O(1) hash table lookup dictionary of all documents in VoxReader
  const documentHashTable = useMemo(() => {
    return buildDocumentHashTable(savedArticles);
  }, [savedArticles]);

  // TTS Controller Ref & Lifecycle Refs
  const ttsControllerRef = useRef<TTSController | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const autoPlayTimerRef = useRef<number | null>(null);
  const navAbortControllerRef = useRef<AbortController | null>(null);
  const navRequestIdRef = useRef<number>(0);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
      if (autoPlayTimerRef.current !== null) window.clearTimeout(autoPlayTimerRef.current);
      if (navAbortControllerRef.current) navAbortControllerRef.current.abort();
    };
  }, []);

  // Show Toast
  const showToast = useCallback((message: string, type: 'info' | 'success' | 'error' = 'info') => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    setNotification({ message, type });
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setNotification((curr) => (curr?.message === message ? null : curr));
    }, 4000);
  }, []);

  // Update theme class on HTML element for dark mode styling
  useEffect(() => {
    const isDark = displaySettings.theme === 'dark' || displaySettings.theme === 'midnight';
    if (isDark) {
      window.document.documentElement.classList.add('dark');
    } else {
      window.document.documentElement.classList.remove('dark');
    }
    saveSettings(DISPLAY_KEY, displaySettings);
  }, [displaySettings]);

  // Load Saved Library on Mount
  useEffect(() => {
    const loadInit = async () => {
      const list = await getAllArticlesFromStorage();
      setSavedArticles(list);

      const activeId = getActiveDocId();
      if (activeId) {
        const found = list.find((a) => a.id === activeId);
        if (found) {
          const sanitized = sanitizeStoredArticle(found);
          const resumeIdx = sanitized.lastReadSentenceIndex || 0;
          currentSentenceIndexRef.current = resumeIdx;
          setDocument(sanitized);
          setCurrentSentenceIndex(resumeIdx);
        }
      }
    };
    loadInit();
  }, []);

  // Initialize and maintain TTSController
  useEffect(() => {
    const controller = new TTSController(voiceSettings, {
      onSentenceChange: (idx) => {
        currentSentenceIndexRef.current = idx;
        setCurrentSentenceIndex(idx);
        const activeId = documentRef.current.id;
        updateArticleProgress(activeId, idx);
        setSavedArticles((prev) =>
          prev.map((a) =>
            a.id === activeId
              ? { ...a, lastReadSentenceIndex: idx, lastOpenedAt: Date.now() }
              : a
          )
        );
      },
      onWordBoundary: (wIdx) => {
        setCurrentWordIndex(wIdx);
      },
      onStateChange: (playing, buffering) => {
        setIsPlaying(playing);
        setIsBuffering(buffering);
      },
      onError: (errMsg) => {
        showToast(errMsg, 'error');
        if (/api key/i.test(errMsg)) {
          setIsVoiceOpen(true);
        }
      },
      onFinish: () => {
        showToast('Finished reading document.', 'success');
      },
    });

    ttsControllerRef.current = controller;

    // Flatten all sentences across paragraphs
    const allSentences = documentRef.current.paragraphs.flatMap((p) => p.sentences);
    controller.setSentences(allSentences, currentSentenceIndexRef.current);

    return () => {
      controller.destroy();
    };
  }, [showToast]); // Run once on mount

  // Update sentences in controller whenever document changes
  useEffect(() => {
    if (ttsControllerRef.current) {
      const allSentences = document.paragraphs.flatMap((p) => p.sentences);
      ttsControllerRef.current.setSentences(allSentences, currentSentenceIndexRef.current);
    }
  }, [document]);

  // Update voice settings in controller and persistence
  const handleUpdateVoiceSettings = useCallback((newSettings: VoiceSettings) => {
    setVoiceSettings(newSettings);
    saveSettings(SETTINGS_KEY, newSettings);
    if (ttsControllerRef.current) {
      ttsControllerRef.current.updateSettings(newSettings);
    }
  }, []);

  // Playback control actions
  const handleTogglePlay = () => {
    if (!ttsControllerRef.current) return;
    if (isPlaying) {
      ttsControllerRef.current.pause();
    } else {
      ttsControllerRef.current.play();
    }
  };

  const handleSkipForward = () => {
    ttsControllerRef.current?.nextSentence();
  };

  const handleSkipBackward = () => {
    ttsControllerRef.current?.prevSentence();
  };

  const handleReplay = () => {
    ttsControllerRef.current?.replayCurrent();
  };

  const handleSpeedChange = useCallback((rate: number) => {
    setVoiceSettings((prev) => {
      const updated = { ...prev, rate };
      saveSettings(SETTINGS_KEY, updated);
      ttsControllerRef.current?.updateSettings(updated);
      return updated;
    });
  }, []);

  const handleJumpToSentence = (index: number) => {
    currentSentenceIndexRef.current = index;
    setCurrentSentenceIndex(index);
    ttsControllerRef.current?.jumpToSentence(index, true);
  };

  const handleScrub = (index: number) => {
    currentSentenceIndexRef.current = index;
    setCurrentSentenceIndex(index);
    ttsControllerRef.current?.jumpToSentence(index, isPlaying);
  };

  // Load new document (from Webpage, File, or Paste)
  const handleDocumentLoaded = async (
    newDoc: ArticleDocument,
    options?: { allowDuplicate?: boolean }
  ) => {
    const sanitized = sanitizeStoredArticle(newDoc);

    // 1. Perform fast O(1) hash table lookup BEFORE stopping active playback so Cancel doesn't disrupt current reading
    if (!options?.allowDuplicate) {
      const existingDuplicate = findDuplicateDocument(sanitized, documentHashTable);
      if (existingDuplicate) {
        setIsImportOpen(false);
        setDuplicateConflict({
          incomingDoc: sanitized,
          existingDoc: existingDuplicate,
        });
        return;
      }
    }

    // 2. Cancel any pending timers/fetches and stop active TTS stream when actually switching documents
    if (autoPlayTimerRef.current !== null) {
      window.clearTimeout(autoPlayTimerRef.current);
      autoPlayTimerRef.current = null;
    }
    if (navAbortControllerRef.current) {
      navAbortControllerRef.current.abort();
      navAbortControllerRef.current = null;
    }
    navRequestIdRef.current++;
    ttsControllerRef.current?.stop();

    currentSentenceIndexRef.current = 0;
    setDocument(sanitized);
    setCurrentSentenceIndex(0);
    setCurrentWordIndex(null);
    saveActiveDocId(sanitized.id);

    // Auto-save to offline library so it's always available offline
    await saveArticleToStorage(sanitized);
    const updatedList = await getAllArticlesFromStorage();
    setSavedArticles(updatedList);

    const toastMsg =
      sanitized.totalSentences > 0
        ? `Loaded "${sanitized.title}". Ready to read.`
        : `Loaded blank document "${sanitized.title}".`;
    showToast(toastMsg, 'success');

    // Autoplay is a toggleable feature: only begin playback if user enabled autoPlayOnDocumentLoad
    if (voiceSettings.autoPlayOnDocumentLoad && sanitized.totalSentences > 0) {
      const targetDocId = sanitized.id;
      autoPlayTimerRef.current = window.setTimeout(() => {
        autoPlayTimerRef.current = null;
        if (documentRef.current.id === targetDocId) {
          ttsControllerRef.current?.jumpToSentence(0, true);
        }
      }, 150);
    }
  };

  // Duplicate prompt actions:
  // 1. Switch to existing document
  const handleSwitchToExisting = (existing: ArticleDocument) => {
    setDuplicateConflict(null);
    setIsImportOpen(false);
    handleSelectFromLibrary(existing, existing.lastReadSentenceIndex || 0);
  };

  // 2. Make a duplicate copy
  const handleMakeDuplicateCopy = async (incoming: ArticleDocument) => {
    setDuplicateConflict(null);
    setIsImportOpen(false);
    const copyTitle = `${incoming.title} (Copy)`;
    const copyId = `doc_${Date.now()}_copy_${Math.random().toString(36).slice(2, 6)}`;
    const dataSize = incoming.metadataDetails?.fileSizeBytes || incoming.rawContent.length;
    const copyHashCode = generateFileHashCode(copyTitle, dataSize);

    const copyDoc: ArticleDocument = {
      ...incoming,
      id: copyId,
      title: copyTitle,
      hashCode: copyHashCode,
      metadataDetails: {
        ...incoming.metadataDetails,
        hashCode: copyHashCode,
      },
      createdAt: Date.now(),
      lastOpenedAt: Date.now(),
      lastReadSentenceIndex: 0,
    };

    await handleDocumentLoaded(copyDoc, { allowDuplicate: true });
    showToast(`Created duplicate copy: "${copyTitle}".`, 'success');
  };

  // 3. Cancel import
  const handleCancelDuplicate = () => {
    setDuplicateConflict(null);
    showToast('File import cancelled.', 'info');
  };

  // Select document from Library
  const handleSelectFromLibrary = (article: ArticleDocument, startSentenceIndex: number = 0) => {
    if (autoPlayTimerRef.current !== null) {
      window.clearTimeout(autoPlayTimerRef.current);
      autoPlayTimerRef.current = null;
    }
    if (navAbortControllerRef.current) {
      navAbortControllerRef.current.abort();
      navAbortControllerRef.current = null;
    }
    navRequestIdRef.current++;

    // 1. Immediately send stop signal to active TTS stream before switching documents
    ttsControllerRef.current?.stop();

    const sanitized = sanitizeStoredArticle(article);
    currentSentenceIndexRef.current = startSentenceIndex;
    setDocument(sanitized);
    setCurrentSentenceIndex(startSentenceIndex);
    setCurrentWordIndex(null);
    saveActiveDocId(sanitized.id);

    showToast(`Resumed "${sanitized.title}" at sentence ${startSentenceIndex + 1}.`, 'info');

    // Autoplay is a toggleable feature: only begin playback if user enabled autoPlayOnDocumentLoad
    if (voiceSettings.autoPlayOnDocumentLoad && sanitized.totalSentences > 0) {
      const targetDocId = sanitized.id;
      autoPlayTimerRef.current = window.setTimeout(() => {
        autoPlayTimerRef.current = null;
        if (documentRef.current.id === targetDocId) {
          ttsControllerRef.current?.jumpToSentence(startSentenceIndex, true);
        }
      }, 150);
    }
  };

  // Navigate to an in-text hyperlink or documentation next/prev button
  const handleNavigateToUrl = async (url: string) => {
    if (navAbortControllerRef.current) {
      navAbortControllerRef.current.abort();
    }
    const controller = new AbortController();
    navAbortControllerRef.current = controller;
    const reqId = ++navRequestIdRef.current;

    // Immediately send stop signal to active TTS stream before navigating
    ttsControllerRef.current?.stop();
    showToast(`Loading "${url}"...`, 'info');
    try {
      const res = await fetch('/api/extract-webpage', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
        signal: controller.signal,
      });

      if (navRequestIdRef.current !== reqId) return;

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || `Failed to fetch webpage: HTTP ${res.status}`);
      }

      const data = await res.json();
      if (navRequestIdRef.current !== reqId) return;

      // If hyperlink pointed to a PDF or ePub file, parse and load it into library
      if (data.isBinaryFile) {
        showToast(`Loading and parsing ${data.fileType.toUpperCase()} file...`, 'info');
        const newDoc = await processBinaryFileResponse(data);
        if (navRequestIdRef.current !== reqId) return;
        await handleDocumentLoaded(newDoc);
        return;
      }

      if (!data.content || data.content.trim().length === 0) {
        throw new Error('No readable article text found at this address.');
      }

      const newDoc = parseTextIntoDocument(data.content, {
        title: data.title || url,
        domain: data.domain,
        sourceUrl: data.url,
        fileType: 'webpage',
        docNavigation: data.docNavigation,
      });

      await handleDocumentLoaded(newDoc);
    } catch (err: any) {
      if (err?.name === 'AbortError' || navRequestIdRef.current !== reqId) return;
      showToast(err.message || 'Failed to open link.', 'error');
    } finally {
      if (navRequestIdRef.current === reqId) {
        navAbortControllerRef.current = null;
      }
    }
  };

  // Save current document to storage explicitly
  const handleSaveCurrentDocument = async () => {
    const docWithProgress: ArticleDocument = {
      ...document,
      lastReadSentenceIndex: currentSentenceIndexRef.current,
      lastOpenedAt: Date.now(),
    };
    setDocument(docWithProgress);
    await saveArticleToStorage(docWithProgress);
    const updatedList = await getAllArticlesFromStorage();
    setSavedArticles(updatedList);
    showToast('Saved to your offline library.', 'success');
  };

  const isSavedInLibrary = savedArticles.some((a) => a.id === document.id);

  // Global Keyboard Shortcuts
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsImportOpen(false);
        setIsVoiceOpen(false);
        setIsLibraryOpen(false);
        setIsAppearanceOpen(false);
        setIsShortcutsOpen(false);
        setDuplicateConflict(null);
        return;
      }

      const target = e.target as HTMLElement | null;
      if (
        target &&
        (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable)
      ) {
        return;
      }

      const anyModalOpen =
        isImportOpen ||
        isVoiceOpen ||
        isLibraryOpen ||
        isAppearanceOpen ||
        isShortcutsOpen ||
        Boolean(duplicateConflict);

      if (anyModalOpen) {
        return;
      }

      if (e.code === 'Space') {
        e.preventDefault();
        handleTogglePlay();
      } else if (e.code === 'ArrowRight' || e.key.toLowerCase() === 'k') {
        e.preventDefault();
        handleSkipForward();
      } else if (e.code === 'ArrowLeft' || e.key.toLowerCase() === 'j') {
        e.preventDefault();
        handleSkipBackward();
      } else if (e.key.toLowerCase() === 'r') {
        e.preventDefault();
        handleReplay();
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        handleSpeedChange(Math.min(3.0, Math.round((voiceSettings.rate + 0.25) * 100) / 100));
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        handleSpeedChange(Math.max(0.5, Math.round((voiceSettings.rate - 0.25) * 100) / 100));
      } else if (e.key.toLowerCase() === 'v') {
        e.preventDefault();
        setIsVoiceOpen((prev) => !prev);
      } else if (e.key.toLowerCase() === 'a') {
        e.preventDefault();
        setIsAppearanceOpen((prev) => !prev);
      } else if (e.key.toLowerCase() === 'l') {
        e.preventDefault();
        setIsLibraryOpen((prev) => !prev);
      } else if (e.key === '?') {
        e.preventDefault();
        setIsShortcutsOpen((prev) => !prev);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    isPlaying,
    voiceSettings.rate,
    handleSpeedChange,
    isImportOpen,
    isVoiceOpen,
    isLibraryOpen,
    isAppearanceOpen,
    isShortcutsOpen,
    duplicateConflict,
  ]);

  return (
    <div className="min-h-screen flex flex-col font-sans transition-colors duration-200">
      {/* Toast Notification */}
      {notification && (
        <div className="fixed top-20 right-4 z-50 animate-bounce flex items-center gap-2.5 px-4 py-3 rounded-xl shadow-xl text-xs font-semibold backdrop-blur-md border bg-white/95 dark:bg-neutral-800/95 border-neutral-200 dark:border-neutral-700 text-neutral-800 dark:text-neutral-100">
          {notification.type === 'success' && <CheckCircle className="w-4 h-4 text-emerald-500" />}
          {notification.type === 'error' && <AlertCircle className="w-4 h-4 text-red-500" />}
          {notification.type === 'info' && <Info className="w-4 h-4 text-amber-500" />}
          <span>{notification.message}</span>
        </div>
      )}

      {/* Main App Header */}
      <Header
        currentDocument={document}
        isSavedInLibrary={isSavedInLibrary}
        libraryCount={savedArticles.length}
        voiceSettings={voiceSettings}
        onSaveCurrentDocument={handleSaveCurrentDocument}
        onOpenImport={() => setIsImportOpen(true)}
        onOpenLibrary={() => setIsLibraryOpen(true)}
        onOpenVoiceSettings={() => setIsVoiceOpen(true)}
        onOpenAppearance={() => setIsAppearanceOpen(true)}
        onOpenShortcuts={() => setIsShortcutsOpen(true)}
      />

      {/* Main Synchronized Reader View */}
      <ReaderView
        document={document}
        currentSentenceIndex={currentSentenceIndex}
        currentWordIndex={currentWordIndex}
        isPlaying={isPlaying}
        autoScroll={voiceSettings.autoScroll}
        displaySettings={displaySettings}
        onSentenceClick={handleJumpToSentence}
        onNavigateToUrl={handleNavigateToUrl}
        onTogglePageBreaks={() =>
          setDisplaySettings((prev) => ({ ...prev, showPageBreaks: !prev.showPageBreaks }))
        }
      />

      {/* Persistent Bottom Playback Bar */}
      <PlaybackBar
        isPlaying={isPlaying}
        isBuffering={isBuffering}
        currentIndex={currentSentenceIndex}
        totalSentences={document.totalSentences}
        totalWords={document.totalWords}
        settings={voiceSettings}
        onTogglePlay={handleTogglePlay}
        onSkipForward={handleSkipForward}
        onSkipBackward={handleSkipBackward}
        onReplay={handleReplay}
        onSpeedChange={handleSpeedChange}
        onOpenVoiceSettings={() => setIsVoiceOpen(true)}
        onScrub={handleScrub}
      />

      {/* Modals */}
      <ImportModal
        isOpen={isImportOpen}
        onClose={() => setIsImportOpen(false)}
        onDocumentLoaded={handleDocumentLoaded}
      />

      <VoiceSettingsModal
        isOpen={isVoiceOpen}
        onClose={() => setIsVoiceOpen(false)}
        settings={voiceSettings}
        onUpdateSettings={handleUpdateVoiceSettings}
      />

      <LibraryModal
        isOpen={isLibraryOpen}
        onClose={() => setIsLibraryOpen(false)}
        currentArticleId={document.id}
        articles={savedArticles}
        onSelectArticle={handleSelectFromLibrary}
        onArticlesChange={setSavedArticles}
      />

      <AppearanceModal
        isOpen={isAppearanceOpen}
        onClose={() => setIsAppearanceOpen(false)}
        settings={displaySettings}
        onUpdateSettings={(newDisplay) => setDisplaySettings(newDisplay)}
      />

      <ShortcutsModal
        isOpen={isShortcutsOpen}
        onClose={() => setIsShortcutsOpen(false)}
      />

      {/* Duplicate File Conflict Dialog */}
      <DuplicateFileDialog
        isOpen={Boolean(duplicateConflict)}
        incomingDoc={duplicateConflict?.incomingDoc || null}
        existingDoc={duplicateConflict?.existingDoc || null}
        onSwitchToExisting={handleSwitchToExisting}
        onMakeDuplicateCopy={handleMakeDuplicateCopy}
        onCancel={handleCancelDuplicate}
      />
    </div>
  );
}
