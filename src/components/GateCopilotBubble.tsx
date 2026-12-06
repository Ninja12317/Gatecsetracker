import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  BookmarkCheck,
  BookmarkPlus,
  Check,
  Copy,
  ImagePlus,
  Loader2,
  RotateCcw,
  Send,
  Sparkles,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import type { VaultCard } from '../types';
import { useFocusTimer } from '../context/FocusTimerContext';
import { recordAiUsageFromResponse } from '../utils/aiUsageTracker';
import {
  COPILOT_QUICK_ACTIONS,
  buildVaultCardFromCopilotReply,
  clearCopilotHistory,
  compressImageFileToBase64,
  loadCopilotHistory,
  parseClientCopilotSseLine,
  saveCopilotHistory,
  type CopilotMessage,
  type CopilotMode,
  type CopilotPageContext,
  type CopilotQuickAction,
} from '../utils/gateCopilotUtils';
import { MathText } from './MathText';

interface GateCopilotBubbleProps {
  /** Hidden automatically during active timed CBT tests, Daily DPP, Daily GA, or when turned off in Settings. */
  hidden: boolean;
  /** Whether the Focus Mini Pill is currently visible on the active view (used to avoid bottom-right overlap). */
  focusPillViewEligible: boolean;
  /** Current live screen context detected from active view / subtopic / PYQ / Vault / CS Lab. */
  pageContext: CopilotPageContext | null;
  /** Saves a tutor response permanently into the Traps & Formula Vault. */
  onSaveToVault: (
    card: Omit<VaultCard, 'id' | 'source' | 'createdAt' | 'packId' | 'packName'>
  ) => void;
  /** Optional global toast notifier. */
  onNotify?: (msg: string) => void;
}

function renderInlineMarkdownWithMath(text: string): React.ReactNode {
  // Split **bold** and *italic* segments without breaking KaTeX $...$ math
  const parts: React.ReactNode[] = [];
  const regex = /(\*\*[^*\n]+\*\*|\*[^*\n$]+\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let keyIdx = 0;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(
        <MathText key={`t-${keyIdx++}`} text={text.slice(lastIndex, match.index)} inline />
      );
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      parts.push(
        <strong key={`b-${keyIdx++}`} className="font-semibold text-[var(--ink-primary)]">
          <MathText text={token.slice(2, -2)} inline />
        </strong>
      );
    } else if (token.startsWith('*') && token.endsWith('*')) {
      parts.push(
        <em key={`i-${keyIdx++}`} className="italic">
          <MathText text={token.slice(1, -1)} inline />
        </em>
      );
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    parts.push(<MathText key={`e-${keyIdx++}`} text={text.slice(lastIndex)} inline />);
  }

  return parts.length > 0 ? parts : <MathText text={text} inline />;
}

const CopilotFormattedReply: React.FC<{ text: string }> = React.memo(({ text }) => {
  // Split fenced code blocks first so code stays untouched inside warm dark cocoa blocks
  const segments = text.split(/(```[a-zA-Z0-9_+-]*\n[\s\S]*?```)/g);

  return (
    <div className="space-y-2 break-words">
      {segments.map((seg, segIdx) => {
        if (!seg) return null;

        if (seg.startsWith('```') && seg.endsWith('```')) {
          const inner = seg.slice(3, -3);
          const firstNewline = inner.indexOf('\n');
          const codeBody = firstNewline >= 0 ? inner.slice(firstNewline + 1) : inner;
          return (
            <pre
              key={`code-${segIdx}`}
              className="rounded-[14px] border border-[#3A2E28] bg-[#1E1815] text-[#F5EFE4] px-3 py-2.5 font-mono text-[11px] leading-relaxed overflow-x-auto"
            >
              <code>{codeBody.trimEnd()}</code>
            </pre>
          );
        }

        // Preserve display math $$...$$ blocks intact
        const mathSplit = seg.split(/(\$\$[\s\S]+?\$\$)/g);
        return (
          <React.Fragment key={`seg-${segIdx}`}>
            {mathSplit.map((chunk, chunkIdx) => {
              if (!chunk.trim()) return null;
              if (chunk.startsWith('$$') && chunk.endsWith('$$')) {
                return (
                  <div
                    key={`dm-${segIdx}-${chunkIdx}`}
                    className="rounded-[12px] bg-[var(--surface-sand)] border border-[var(--border-hairline)] px-3 py-2 overflow-x-auto"
                  >
                    <MathText text={chunk} />
                  </div>
                );
              }

              const lines = chunk.split(/\r?\n/);
              const blocks: React.ReactNode[] = [];
              let bulletItems: string[] = [];
              let orderedItems: string[] = [];

              const flushLists = (suffix: string) => {
                if (bulletItems.length > 0) {
                  blocks.push(
                    <ul
                      key={`ul-${segIdx}-${chunkIdx}-${suffix}`}
                      className="list-disc pl-4 space-y-1 marker:text-[var(--accent-primary)]"
                    >
                      {bulletItems.map((item, i) => (
                        <li key={i}>{renderInlineMarkdownWithMath(item)}</li>
                      ))}
                    </ul>
                  );
                  bulletItems = [];
                }
                if (orderedItems.length > 0) {
                  blocks.push(
                    <ol
                      key={`ol-${segIdx}-${chunkIdx}-${suffix}`}
                      className="list-decimal pl-4 space-y-1 marker:font-semibold marker:text-[var(--accent-primary)]"
                    >
                      {orderedItems.map((item, i) => (
                        <li key={i}>{renderInlineMarkdownWithMath(item)}</li>
                      ))}
                    </ol>
                  );
                  orderedItems = [];
                }
              };

              lines.forEach((rawLine, lineIdx) => {
                const line = rawLine.trim();
                if (!line) {
                  flushLists(`empty-${lineIdx}`);
                  return;
                }
                const bulletMatch = /^(?:[-*•])\s+(.+)$/.exec(line);
                if (bulletMatch) {
                  if (orderedItems.length > 0) flushLists(`preb-${lineIdx}`);
                  bulletItems.push(bulletMatch[1]);
                  return;
                }
                const orderedMatch = /^\d+[.)]\s+(.+)$/.exec(line);
                if (orderedMatch) {
                  if (bulletItems.length > 0) flushLists(`preo-${lineIdx}`);
                  orderedItems.push(orderedMatch[1]);
                  return;
                }

                flushLists(`line-${lineIdx}`);
                const headingMatch = /^#{1,4}\s+(.+)$/.exec(line);
                if (headingMatch) {
                  blocks.push(
                    <p
                      key={`h-${segIdx}-${chunkIdx}-${lineIdx}`}
                      className="font-display font-bold text-[var(--ink-primary)] pt-0.5"
                    >
                      {renderInlineMarkdownWithMath(headingMatch[1])}
                    </p>
                  );
                } else {
                  blocks.push(
                    <p key={`p-${segIdx}-${chunkIdx}-${lineIdx}`}>
                      {renderInlineMarkdownWithMath(line)}
                    </p>
                  );
                }
              });

              flushLists('end');
              return <React.Fragment key={`blk-${segIdx}-${chunkIdx}`}>{blocks}</React.Fragment>;
            })}
          </React.Fragment>
        );
      })}
    </div>
  );
});
CopilotFormattedReply.displayName = 'CopilotFormattedReply';

export const GateCopilotBubble: React.FC<GateCopilotBubbleProps> = ({
  hidden,
  focusPillViewEligible,
  pageContext,
  onSaveToVault,
  onNotify,
}) => {
  const { status: focusStatus, clockSnapshot } = useFocusTimer();
  const focusMiniPillVisible =
    focusPillViewEligible &&
    (focusStatus === 'running' ||
      (focusStatus === 'paused' && clockSnapshot.accumulatedSeconds > 0));

  const [isOpen, setIsOpen] = useState(false);
  const [mode, setMode] = useState<CopilotMode>('short');
  const [messages, setMessages] = useState<CopilotMessage[]>(() => loadCopilotHistory());
  const [draft, setDraft] = useState('');
  const [attachedImage, setAttachedImage] = useState<string>('');
  const [imageError, setImageError] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);
  const [isThinking, setIsThinking] = useState(false);
  const [dismissedContextKey, setDismissedContextKey] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const activeContext =
    pageContext && dismissedContextKey !== pageContext.key ? pageContext : null;

  // Close drawer automatically if entering an active timed exam or disabled in Settings
  useEffect(() => {
    if (hidden && isOpen) {
      abortRef.current?.abort();
      setIsOpen(false);
    }
  }, [hidden, isOpen]);

  // Persist last 20 turns cleanly in localStorage
  useEffect(() => {
    saveCopilotHistory(messages);
  }, [messages]);

  // Auto-scroll to latest token while streaming or opening
  useEffect(() => {
    if (!isOpen) return;
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages, isThinking, isOpen]);

  // Auto-grow composer textarea
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [draft, isOpen]);

  // Global Alt+A shortcut to toggle GATE AI Tutor bubble (disabled during active timed exams)
  useEffect(() => {
    if (hidden) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        setIsOpen((prev) => !prev);
      } else if (e.key === 'Escape' && isOpen) {
        setIsOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [hidden, isOpen]);

  // Abort active stream on unmount
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const handleStopStream = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setIsStreaming(false);
    setIsThinking(false);
  }, []);

  const streamAnswer = useCallback(
    async (opts: {
      promptText: string;
      imageDataUri?: string;
      useMode: CopilotMode;
      historySnapshot: CopilotMessage[];
      assistantMsgId: string;
      contextToSend: CopilotPageContext | null;
    }) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      setIsStreaming(true);
      setIsThinking(true);

      let accumulated = '';
      let sawStreamEnd = false;
      let receivedError = '';

      try {
        const resp = await fetch('/api/ai/gate-copilot', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            message: opts.promptText,
            mode: opts.useMode,
            imageDataUri: opts.imageDataUri || undefined,
            context: opts.contextToSend
              ? {
                  label: opts.contextToSend.label,
                  subjectId: opts.contextToSend.subjectId,
                  details: opts.contextToSend.details || opts.contextToSend.summary || opts.contextToSend.topic || '',
                }
              : undefined,
            history: opts.historySnapshot
              .filter((m) => !m.error && m.text.trim().length > 0)
              .slice(-10)
              .map((m) => ({ role: m.role, text: m.text })),
          }),
        });

        if (!resp.ok || !resp.body) {
          let errMsg = 'Unable to get an answer right now. Tap Retry.';
          try {
            const errJson = (await resp.json()) as { errorMessage?: string };
            if (errJson?.errorMessage) errMsg = errJson.errorMessage;
          } catch {
            // ignore
          }
          setMessages((prev) =>
            prev.map((m) =>
              m.id === opts.assistantMsgId
                ? { ...m, error: errMsg, incomplete: true }
                : m
            )
          );
          return;
        }

        const reader = resp.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let buffer = '';

        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() ?? '';

            for (const line of lines) {
              const ev = parseClientCopilotSseLine(line);
              if (ev.type === 'status') {
                if (!accumulated) setIsThinking(true);
              } else if (ev.type === 'delta') {
                setIsThinking(false);
                accumulated += ev.text;
                const snap = accumulated;
                setMessages((prev) =>
                  prev.map((m) =>
                    m.id === opts.assistantMsgId
                      ? { ...m, text: snap, error: undefined, incomplete: false }
                      : m
                  )
                );
              } else if (ev.type === 'done') {
                recordAiUsageFromResponse(ev);
              } else if (ev.type === 'error') {
                receivedError = ev.message;
              } else if (ev.type === 'stream_end') {
                sawStreamEnd = true;
              }
            }
          }

          if (buffer.trim()) {
            const ev = parseClientCopilotSseLine(buffer);
            if (ev.type === 'delta') {
              accumulated += ev.text;
            } else if (ev.type === 'done') {
              recordAiUsageFromResponse(ev);
            } else if (ev.type === 'error') {
              receivedError = ev.message;
            } else if (ev.type === 'stream_end') {
              sawStreamEnd = true;
            }
          }
        } finally {
          reader.releaseLock();
        }

        if (controller.signal.aborted) {
          return;
        }

        if (receivedError) {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === opts.assistantMsgId
                ? { ...m, text: accumulated, error: receivedError, incomplete: true }
                : m
            )
          );
          return;
        }

        if (!sawStreamEnd || !accumulated.trim()) {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === opts.assistantMsgId
                ? {
                    ...m,
                    text: accumulated,
                    error: 'Answer was interrupted before finishing. Tap Retry to complete it.',
                    incomplete: true,
                  }
                : m
            )
          );
          return;
        }

        setMessages((prev) =>
          prev.map((m) =>
            m.id === opts.assistantMsgId
              ? { ...m, text: accumulated, error: undefined, incomplete: false }
              : m
          )
        );
      } catch (err) {
        if (controller.signal.aborted) {
          return;
        }
        setMessages((prev) =>
          prev.map((m) =>
            m.id === opts.assistantMsgId
              ? {
                  ...m,
                  text: accumulated,
                  error:
                    err instanceof Error && err.message
                      ? 'Connection interrupted. Tap Retry to try again.'
                      : 'Network error. Tap Retry.',
                  incomplete: true,
                }
              : m
          )
        );
      } finally {
        setIsStreaming(false);
        setIsThinking(false);
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
      }
    },
    []
  );

  const handleSend = useCallback(
    async (overridePrompt?: string, overrideMode?: CopilotMode) => {
      if (isStreaming) return;
      const textToSend = (overridePrompt !== undefined ? overridePrompt : draft).trim();
      const imgToSend = attachedImage;
      if (!textToSend && !imgToSend) return;

      const effectiveMode = overrideMode || mode;
      const now = Date.now();
      const userMsgId = `u_${now}_${Math.random().toString(36).slice(2, 6)}`;
      const assistantMsgId = `a_${now}_${Math.random().toString(36).slice(2, 6)}`;

      const userMsg: CopilotMessage = {
        id: userMsgId,
        role: 'user',
        text: textToSend || 'Solve the attached GATE screenshot.',
        createdAt: now,
        mode: effectiveMode,
        contextLabel: activeContext?.label,
        imagePreview: imgToSend || undefined,
        hadImage: Boolean(imgToSend),
      };

      const assistantPlaceholder: CopilotMessage = {
        id: assistantMsgId,
        role: 'assistant',
        text: '',
        createdAt: now + 1,
        mode: effectiveMode,
        contextLabel: activeContext?.label,
      };

      const historySnapshot = [...messages];
      setMessages((prev) => [...prev, userMsg, assistantPlaceholder]);
      setDraft('');
      setAttachedImage('');
      setImageError('');

      await streamAnswer({
        promptText: userMsg.text,
        imageDataUri: imgToSend || undefined,
        useMode: effectiveMode,
        historySnapshot,
        assistantMsgId,
        contextToSend: activeContext,
      });
    },
    [isStreaming, draft, attachedImage, mode, activeContext, messages, streamAnswer]
  );

  const handleQuickAction = (action: CopilotQuickAction) => {
    if (isStreaming) return;
    const trimmedDraft = draft.trim();
    const prompt = trimmedDraft
      ? `${action.promptPrefix} ${trimmedDraft}`
      : activeContext
      ? action.defaultWithContext
      : action.defaultWithoutContext;
    const nextMode: CopilotMode = action.preferDeep ? 'deep' : mode;
    if (action.preferDeep && mode !== 'deep') {
      setMode('deep');
    }
    void handleSend(prompt, nextMode);
  };

  const handleRetryMessage = async (assistantMsgId: string) => {
    if (isStreaming) return;
    const idx = messages.findIndex((m) => m.id === assistantMsgId);
    if (idx <= 0) return;
    const prevUser = messages[idx - 1];
    if (!prevUser || prevUser.role !== 'user') return;

    const historySnapshot = messages.slice(0, idx - 1);
    setMessages((prev) =>
      prev.map((m) =>
        m.id === assistantMsgId
          ? { ...m, text: '', error: undefined, incomplete: false }
          : m
      )
    );

    await streamAnswer({
      promptText: prevUser.text,
      imageDataUri: prevUser.imagePreview,
      useMode: prevUser.mode || mode,
      historySnapshot,
      assistantMsgId,
      contextToSend: activeContext,
    });
  };

  const handleImageBlob = async (blob: Blob) => {
    setImageError('');
    if (!/^image\/(png|jpeg|jpg|webp)$/i.test(blob.type)) {
      setImageError('Please attach a PNG, JPEG, or WebP screenshot.');
      return;
    }
    if (blob.size > 8 * 1024 * 1024) {
      setImageError('Image is too large. Please keep screenshots under 8 MB.');
      return;
    }
    try {
      const compressed = await compressImageFileToBase64(blob);
      setAttachedImage(compressed);
    } catch {
      setImageError('Could not process that image. Please try another screenshot.');
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) {
      void handleImageBlob(file);
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const blob = item.getAsFile();
        if (blob) {
          e.preventDefault();
          void handleImageBlob(blob);
          return;
        }
      }
    }
  };

  const handleCopy = async (msg: CopilotMessage) => {
    try {
      await navigator.clipboard.writeText(msg.text);
      setCopiedId(msg.id);
      window.setTimeout(() => setCopiedId((curr) => (curr === msg.id ? null : curr)), 1800);
    } catch {
      onNotify?.('Copy unavailable in this browser context.');
    }
  };

  const handleSaveVault = (msg: CopilotMessage, idx: number) => {
    if (msg.savedToVault || !msg.text.trim()) return;
    const prevUser = idx > 0 && messages[idx - 1]?.role === 'user' ? messages[idx - 1] : null;
    const card = buildVaultCardFromCopilotReply(
      msg.text,
      prevUser?.text || '',
      activeContext || pageContext
    );
    onSaveToVault(card);
    setMessages((prev) =>
      prev.map((m) => (m.id === msg.id ? { ...m, savedToVault: true } : m))
    );
    onNotify?.('Saved explanation to Traps & Formula Vault.');
  };

  const handleClearChat = () => {
    handleStopStream();
    setMessages([]);
    setAttachedImage('');
    setImageError('');
    clearCopilotHistory();
  };

  if (hidden) return null;

  const triggerPositionClass = focusMiniPillVisible
    ? 'bottom-[142px] md:bottom-20 right-4 md:right-6'
    : 'bottom-24 md:bottom-6 right-4 md:right-6';

  return (
    <>
      {/* Floating Trigger Bubble */}
      {!isOpen && (
        <button
          type="button"
          onClick={() => setIsOpen(true)}
          data-testid="gate-copilot-trigger"
          aria-label="Open GATE '27 Tutor (Alt+A)"
          title="Ask GATE AI · Alt+A"
          className={`no-print fixed ${triggerPositionClass} z-40 h-12 md:h-12 px-4 rounded-full bg-[var(--accent-primary)] hover:bg-[var(--accent-primary-hover)] text-white shadow-warm-lg border border-white/15 flex items-center gap-2 font-display text-xs sm:text-sm font-bold tracking-tight transition-transform duration-150 press-tactile cursor-pointer whitespace-nowrap`}
        >
          <Sparkles className="h-4 w-4 shrink-0 text-[var(--accent-secondary-border)]" />
          <span>Ask GATE AI</span>
        </button>
      )}

      {/* Compact Curved Chat Sheet (Desktop Popover / Mobile Bottom Sheet) */}
      {isOpen && (
        <>
          {/* Mobile-only subtle scrim so bottom sheet feels grounded */}
          <div
            onClick={() => setIsOpen(false)}
            aria-hidden="true"
            className="no-print fixed inset-0 z-40 bg-[#1C1613]/45 md:hidden"
          />

          <section
            role="dialog"
            aria-label="GATE '27 Tutor"
            data-testid="gate-copilot-panel"
            className="no-print fixed z-50 inset-x-2 bottom-2 top-14 md:inset-auto md:bottom-6 md:right-6 md:w-[416px] md:h-[min(640px,calc(100vh-5.5rem))] rounded-[28px] squircle bg-[var(--surface-card)] border border-[var(--border-hairline)] shadow-2xl flex flex-col overflow-hidden"
          >
            {/* Solid Header */}
            <header className="shrink-0 flex items-center justify-between gap-2 px-4 py-3.5 bg-[var(--surface-card)] border-b border-[var(--border-hairline)]">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="h-9 w-9 rounded-[14px] bg-[var(--accent-primary)] text-white flex items-center justify-center shrink-0">
                  <Sparkles className="h-4 w-4" />
                </div>
                <div className="min-w-0">
                  <h2 className="font-display text-sm font-bold text-[var(--ink-primary)] truncate">
                    GATE &apos;27 Tutor
                  </h2>
                  <p className="text-[11px] text-[var(--ink-secondary)] truncate">
                    GATE CSE 2027 Mentor
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                {/* Short | Deep Segmented Effort Toggle */}
                <div
                  role="group"
                  aria-label="Explanation depth"
                  className="inline-flex items-center p-0.5 rounded-full bg-[var(--surface-sand)] border border-[var(--border-hairline)]"
                >
                  <button
                    type="button"
                    data-testid="copilot-mode-short"
                    aria-pressed={mode === 'short'}
                    onClick={() => setMode('short')}
                    className={`px-2.5 py-1 rounded-full text-[11px] font-semibold transition-colors whitespace-nowrap cursor-pointer ${
                      mode === 'short'
                        ? 'bg-[var(--accent-primary)] text-white'
                        : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                    }`}
                  >
                    Short
                  </button>
                  <button
                    type="button"
                    data-testid="copilot-mode-deep"
                    aria-pressed={mode === 'deep'}
                    onClick={() => setMode('deep')}
                    title="Deep Proof mode for multi-step derivations"
                    className={`px-2.5 py-1 rounded-full text-[11px] font-semibold transition-colors whitespace-nowrap cursor-pointer ${
                      mode === 'deep'
                        ? 'bg-[var(--accent-primary)] text-white'
                        : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                    }`}
                  >
                    Deep
                  </button>
                </div>

                {messages.length > 0 && (
                  <button
                    type="button"
                    onClick={handleClearChat}
                    data-testid="copilot-clear-btn"
                    title="Clear Chat"
                    aria-label="Clear Chat"
                    className="h-8 w-8 rounded-full bg-[var(--surface-sand)] border border-[var(--border-hairline)] text-[var(--ink-secondary)] hover:text-[var(--semantic-crimson)] flex items-center justify-center press-tactile cursor-pointer"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => setIsOpen(false)}
                  data-testid="copilot-close-btn"
                  aria-label="Close GATE Tutor"
                  className="h-8 w-8 rounded-full bg-[var(--surface-sand)] border border-[var(--border-hairline)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] flex items-center justify-center press-tactile cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </header>

            {/* Message Stream */}
            <div
              ref={scrollRef}
              data-testid="copilot-messages"
              className="flex-1 overflow-y-auto px-4 py-4 space-y-3 bg-[var(--canvas-bg)]"
            >
              {messages.length === 0 ? (
                <div className="h-full flex flex-col justify-center items-center text-center px-3 py-6 space-y-3">
                  <div className="h-12 w-12 rounded-[18px] bg-[var(--surface-sand)] border border-[var(--border-hairline)] text-[var(--accent-primary)] flex items-center justify-center">
                    <Sparkles className="h-5 w-5" />
                  </div>
                  <div className="space-y-1 max-w-xs">
                    <p className="font-display text-sm font-bold tracking-normal text-[var(--ink-primary)]">
                      Ask any GATE CSE 2027 doubt
                    </p>
                    <p className="text-xs text-[var(--ink-secondary)] leading-relaxed">
                      Paste a question, drop a screenshot, or tap a quick action below for crisp exam-ready explanations and KaTeX formulas.
                    </p>
                  </div>
                </div>
              ) : (
                messages.map((msg, idx) => {
                  const isUser = msg.role === 'user';
                  const isLastAssistant = !isUser && idx === messages.length - 1;
                  const showThinking = isLastAssistant && isThinking && !msg.text && !msg.error;

                  return (
                    <div
                      key={msg.id}
                      data-testid={isUser ? 'copilot-msg-user' : 'copilot-msg-assistant'}
                      className={`flex flex-col ${isUser ? 'items-end' : 'items-start'}`}
                    >
                      <div
                        className={`max-w-[92%] rounded-[20px] px-3.5 py-2.5 text-xs sm:text-[13px] leading-relaxed ${
                          isUser
                            ? 'bg-[var(--accent-primary)] text-white'
                            : 'bg-[var(--surface-card)] border border-[var(--border-hairline)] text-[var(--ink-primary)]'
                        }`}
                      >
                        {msg.imagePreview && (
                          <img
                            src={msg.imagePreview}
                            alt="Attached GATE question screenshot"
                            className="mb-2 max-h-40 rounded-[12px] border border-white/20 object-contain bg-white"
                          />
                        )}
                        {!msg.imagePreview && msg.hadImage && isUser && (
                          <p className="text-[11px] opacity-80 mb-1 italic">
                            [Screenshot attached in earlier session]
                          </p>
                        )}

                        {showThinking ? (
                          <div
                            data-testid="copilot-thinking"
                            className="flex items-center gap-2 py-0.5 text-xs font-medium text-[var(--ink-secondary)] animate-pulse"
                          >
                            <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent-primary)]" />
                            <span>Thinking...</span>
                          </div>
                        ) : isUser ? (
                          <p className="whitespace-pre-wrap break-words">{msg.text}</p>
                        ) : (
                          <div className="space-y-2 break-words">
                            {msg.text && <CopilotFormattedReply text={msg.text} />}
                            {msg.error && (
                              <div className="rounded-[14px] bg-[#FBEAE8] dark:bg-[#3A1E1B] border border-[#EBC7C3] dark:border-[#5E2823] px-3 py-2 text-xs text-[var(--semantic-crimson)] flex items-center justify-between gap-2">
                                <span>{msg.error}</span>
                                <button
                                  type="button"
                                  data-testid="copilot-retry-btn"
                                  onClick={() => void handleRetryMessage(msg.id)}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-[var(--accent-primary)] text-white text-[11px] font-semibold shrink-0 press-tactile cursor-pointer"
                                >
                                  <RotateCcw className="h-3 w-3" />
                                  Retry
                                </button>
                              </div>
                            )}
                          </div>
                        )}
                      </div>

                      {/* Message Footer Actions for Completed AI Answers */}
                      {!isUser && msg.text.trim().length > 0 && !(isLastAssistant && isStreaming) && (
                        <div className="mt-1.5 flex items-center gap-2 px-1">
                          <button
                            type="button"
                            onClick={() => void handleCopy(msg)}
                            data-testid="copilot-copy-btn"
                            className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] transition-colors cursor-pointer"
                          >
                            {copiedId === msg.id ? (
                              <>
                                <Check className="h-3 w-3 text-[var(--semantic-olive)]" />
                                <span>Copied</span>
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3" />
                                <span>Copy</span>
                              </>
                            )}
                          </button>

                          <span className="text-[var(--border-hairline)]" aria-hidden="true">
                            ·
                          </span>

                          <button
                            type="button"
                            onClick={() => handleSaveVault(msg, idx)}
                            disabled={msg.savedToVault}
                            data-testid="copilot-save-vault-btn"
                            className={`inline-flex items-center gap-1 text-[11px] font-medium transition-colors cursor-pointer ${
                              msg.savedToVault
                                ? 'text-[var(--semantic-olive)]'
                                : 'text-[var(--ink-secondary)] hover:text-[var(--accent-primary)]'
                            }`}
                          >
                            {msg.savedToVault ? (
                              <>
                                <BookmarkCheck className="h-3 w-3" />
                                <span>Saved to Vault</span>
                              </>
                            ) : (
                              <>
                                <BookmarkPlus className="h-3 w-3" />
                                <span>Save to Vault Notes</span>
                              </>
                            )}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>

            {/* Bottom Controls: Context Chip + Quick Actions + Multimodal Composer */}
            <div className="shrink-0 bg-[var(--surface-card)] border-t border-[var(--border-hairline)] px-3.5 pt-2.5 pb-3 space-y-2.5">
              {/* Live Context Chip */}
              {activeContext ? (
                <div className="flex items-center justify-between gap-2">
                  <div
                    data-testid="copilot-context-chip"
                    className="inline-flex items-center gap-1.5 max-w-full rounded-full bg-[var(--accent-secondary-soft)] border border-[var(--accent-secondary-border)] px-3 py-1 text-[11px] font-semibold text-[var(--ink-primary)]"
                  >
                    <span className="truncate">Using Context: {activeContext.label}</span>
                    <button
                      type="button"
                      onClick={() => setDismissedContextKey(activeContext.key)}
                      aria-label="Dismiss screen context"
                      className="shrink-0 text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                </div>
              ) : pageContext ? (
                <div className="flex items-center">
                  <button
                    type="button"
                    onClick={() => setDismissedContextKey(null)}
                    className="text-[11px] font-medium text-[var(--ink-secondary)] hover:text-[var(--accent-primary)] underline underline-offset-2 cursor-pointer"
                  >
                    Re-attach context ({pageContext.label})
                  </button>
                </div>
              ) : null}

              {/* 1-Tap GATE Quick-Action Chips (Single Horizontal Scroll Row) */}
              <div
                data-testid="copilot-quick-actions"
                className="flex flex-nowrap items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5 pr-2"
              >
                {COPILOT_QUICK_ACTIONS.map((action) => (
                  <button
                    key={action.id}
                    type="button"
                    disabled={isStreaming}
                    data-testid={`copilot-quick-${action.id}`}
                    onClick={() => handleQuickAction(action)}
                    className="shrink-0 whitespace-nowrap px-3 py-1.5 rounded-full bg-[var(--surface-sand)] border border-[var(--border-hairline)] hover:border-[var(--accent-primary)] text-[11px] font-semibold text-[var(--ink-primary)] disabled:opacity-50 transition-colors press-tactile cursor-pointer"
                  >
                    {action.label}
                  </button>
                ))}
              </div>

              {/* Attached Screenshot Preview */}
              {attachedImage && (
                <div className="flex items-center gap-2.5 rounded-[16px] bg-[var(--surface-sand)] border border-[var(--border-hairline)] p-2">
                  <img
                    src={attachedImage}
                    alt="Screenshot ready to send"
                    className="h-12 w-12 rounded-[10px] object-cover border border-[var(--border-hairline)] bg-white shrink-0"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-semibold text-[var(--ink-primary)] truncate">
                      Screenshot attached
                    </p>
                    <p className="text-[11px] text-[var(--ink-secondary)]">
                      Ready to solve with your prompt
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setAttachedImage('')}
                    aria-label="Remove attached screenshot"
                    className="h-7 w-7 rounded-full bg-[var(--surface-card)] border border-[var(--border-hairline)] text-[var(--ink-secondary)] hover:text-[var(--semantic-crimson)] flex items-center justify-center shrink-0 cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              {imageError && (
                <p className="text-[11px] font-medium text-[var(--semantic-crimson)] px-1">
                  {imageError}
                </p>
              )}

              {/* Multimodal Composer Bar */}
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleSend();
                }}
                className="flex items-end gap-2 rounded-[22px] bg-[var(--surface-sand)] border border-[var(--border-hairline)] focus-within:border-[var(--accent-primary)] px-2.5 py-2"
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  onChange={handleFileChange}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={isStreaming}
                  data-testid="copilot-attach-image-btn"
                  title="Attach screenshot (+ Image) or press Ctrl/Cmd+V"
                  aria-label="Attach screenshot"
                  className="h-9 px-2.5 rounded-full bg-[var(--surface-card)] border border-[var(--border-hairline)] text-[var(--ink-secondary)] hover:text-[var(--accent-primary)] flex items-center gap-1 text-[11px] font-semibold shrink-0 disabled:opacity-50 press-tactile cursor-pointer"
                >
                  <ImagePlus className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">Image</span>
                </button>

                <textarea
                  ref={textareaRef}
                  rows={1}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onPaste={handlePaste}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void handleSend();
                    }
                  }}
                  data-testid="copilot-input"
                  placeholder="Ask any GATE doubt, formula, or paste a question..."
                  className="flex-1 min-w-0 resize-none bg-transparent py-1.5 text-xs sm:text-[13px] text-[var(--ink-primary)] placeholder:text-[var(--ink-secondary)]/75 focus:outline-none max-h-[120px]"
                />

                {isStreaming ? (
                  <button
                    type="button"
                    onClick={handleStopStream}
                    data-testid="copilot-stop-btn"
                    aria-label="Stop generating"
                    className="h-9 px-3.5 rounded-full bg-[var(--semantic-crimson)] text-white text-xs font-semibold flex items-center gap-1.5 shrink-0 press-tactile cursor-pointer"
                  >
                    <Square className="h-3 w-3 fill-current" />
                    <span>Stop</span>
                  </button>
                ) : (
                  <button
                    type="submit"
                    disabled={!draft.trim() && !attachedImage}
                    data-testid="copilot-send-btn"
                    aria-label="Send message"
                    className="h-9 px-3.5 rounded-full bg-[var(--accent-primary)] hover:bg-[var(--accent-primary-hover)] text-white text-xs font-semibold flex items-center gap-1.5 shrink-0 disabled:opacity-45 press-tactile cursor-pointer"
                  >
                    <Send className="h-3.5 w-3.5" />
                    <span>Send</span>
                  </button>
                )}
              </form>
            </div>
          </section>
        </>
      )}
    </>
  );
};
