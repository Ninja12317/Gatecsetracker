import React, { useEffect, useMemo, useState } from 'react';
import {
  BookmarkPlus,
  CheckCircle2,
  Loader2,
  Play,
  Sparkles,
  X,
  AlertTriangle,
  Layers,
} from 'lucide-react';
import { SUBJECT_MAP, GATE_2027_SYLLABUS } from '../data/syllabus';
import type { Question, SubjectId } from '../types';
import { recordAiUsageFromResponse } from '../utils/aiUsageTracker';
import { MathText } from './MathText';

export interface ExtraQuestionsModalProps {
  isOpen: boolean;
  onClose: () => void;
  initialSubjectId?: SubjectId | 'weak_mix';
  weakSubjects: SubjectId[];
  mistakeSubtopics: string[];
  existingFingerprints: string[];
  onStartTimedTest: (questions: Question[], title: string) => void;
  onSaveToBank: (questions: Question[]) => Promise<number>;
}

const COUNT_OPTIONS = [5, 10, 15, 25] as const;

const FORMAT_OPTIONS: Array<{ id: 'mix' | 'MCQ' | 'MSQ' | 'NAT'; label: string }> = [
  { id: 'mix', label: 'GATE Mix (MCQ + MSQ + NAT)' },
  { id: 'MCQ', label: 'MCQ Only' },
  { id: 'MSQ', label: 'MSQ Only' },
  { id: 'NAT', label: 'NAT Only' },
];

const DIFFICULTY_OPTIONS: Array<{
  id: 'standard' | 'iitm_tough' | 'quick_1m';
  label: string;
  hint: string;
}> = [
  { id: 'standard', label: 'Standard GATE', hint: 'Balanced 1M & 2M IIT exam style' },
  { id: 'iitm_tough', label: 'IITM Tough Twist', hint: 'Multi-concept 2M synthesis & traps' },
  { id: 'quick_1m', label: 'Quick 1-Mark Drills', hint: 'Fast conceptual 1M sprint checks' },
];

export const ExtraQuestionsModal: React.FC<ExtraQuestionsModalProps> = ({
  isOpen,
  onClose,
  initialSubjectId = 'algo',
  weakSubjects,
  mistakeSubtopics,
  existingFingerprints,
  onStartTimedTest,
  onSaveToBank,
}) => {
  const [subjectId, setSubjectId] = useState<SubjectId | 'weak_mix'>(initialSubjectId);
  const [selectedSubtopic, setSelectedSubtopic] = useState<string>('');
  const [customFocus, setCustomFocus] = useState<string>('');
  const [count, setCount] = useState<(typeof COUNT_OPTIONS)[number]>(5);
  const [formatMode, setFormatMode] = useState<'mix' | 'MCQ' | 'MSQ' | 'NAT'>('mix');
  const [difficulty, setDifficulty] = useState<'standard' | 'iitm_tough' | 'quick_1m'>('standard');

  const [generating, setGenerating] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [generated, setGenerated] = useState<Question[]>([]);
  const [engineLabel, setEngineLabel] = useState('');
  const [saving, setSaving] = useState(false);
  const [savedCount, setSavedCount] = useState<number | null>(null);

  useEffect(() => {
    if (isOpen) {
      setSubjectId(initialSubjectId);
      setSelectedSubtopic('');
      setCustomFocus('');
      setErrorMsg('');
      setSavedCount(null);
    }
  }, [isOpen, initialSubjectId]);

  const subjectSubtopics = useMemo(() => {
    if (subjectId === 'weak_mix') return [];
    return SUBJECT_MAP[subjectId]?.subtopics ?? [];
  }, [subjectId]);

  if (!isOpen) return null;

  const handleGenerate = async () => {
    setGenerating(true);
    setErrorMsg('');
    setSavedCount(null);
    try {
      const subtopicFocus = [selectedSubtopic, customFocus.trim()].filter(Boolean).join(' — ');
      const resp = await fetch('/api/ai/generate-questions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          subjectId,
          subtopicFocus,
          count,
          formatMode,
          difficulty,
          weakSubjects,
          mistakeSubtopics,
          existingFingerprints: existingFingerprints.slice(0, 500),
        }),
      });
      const data = (await resp.json()) as {
        ok: boolean;
        questions?: Question[];
        engine?: string;
        modelUsed?: string;
        errorMessage?: string;
        usage?: Record<string, number>;
      };

      recordAiUsageFromResponse(data);

      if (!data.ok || !Array.isArray(data.questions) || data.questions.length === 0) {
        setErrorMsg(
          data.errorMessage || 'Could not generate extra questions right now. Check Settings → AI Engine.'
        );
        return;
      }

      setGenerated(data.questions);
      setEngineLabel(data.modelUsed || 'subq-savant-1.4');
    } catch {
      setErrorMsg('Network error while generating GATE 2027 questions.');
    } finally {
      setGenerating(false);
    }
  };

  const handleSave = async () => {
    if (generated.length === 0 || saving) return;
    setSaving(true);
    try {
      const n = await onSaveToBank(generated);
      setSavedCount(n);
    } finally {
      setSaving(false);
    }
  };

  const handleStartNow = () => {
    if (generated.length === 0) return;
    const label =
      subjectId === 'weak_mix'
        ? 'AI Practice 2027 · Weak Mix'
        : `AI Practice 2027 · ${SUBJECT_MAP[subjectId]?.shortName ?? subjectId.toUpperCase()}`;
    onStartTimedTest(generated, `${label} (${generated.length} Qs)`);
    onClose();
  };

  const mcqCount = generated.filter((q) => q.format === 'MCQ').length;
  const msqCount = generated.filter((q) => q.format === 'MSQ').length;
  const natCount = generated.filter((q) => q.format === 'NAT').length;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#1C1613]/55 backdrop-blur-sm p-3 sm:p-5"
      role="dialog"
      aria-modal="true"
      aria-label="Generate GATE 2027 Extra Questions"
      data-testid="extra-questions-modal"
    >
      <div className="w-full max-w-2xl max-h-[92vh] overflow-y-auto rounded-[28px] bg-[var(--surface-card)] border border-[var(--border-hairline)] shadow-2xl">
        {/* Header */}
        <div className="sticky top-0 z-10 flex items-center justify-between gap-3 px-5 py-4 bg-[var(--surface-card)] border-b border-[var(--border-hairline)]">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-[14px] bg-[var(--accent-primary)] text-white flex items-center justify-center shrink-0 shadow-xs">
              <Sparkles className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2 className="text-base sm:text-lg font-display font-bold text-[var(--ink-primary)] truncate">
                Generate GATE 2027 Extra Questions
              </h2>
              <p className="text-xs text-[var(--ink-secondary)] truncate">
                Original exam-grade MCQ · MSQ · NAT powered by SubQ Savant (High Reasoning)
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-9 h-9 rounded-full bg-[var(--surface-sand)] border border-[var(--border-hairline)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] flex items-center justify-center shrink-0 cursor-pointer press-tactile"
            aria-label="Close modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-5">
          {/* 1. Subject Selector */}
          <div className="space-y-2">
            <label className="block text-[11px] font-bold uppercase tracking-wider text-[var(--ink-secondary)]">
              1. Subject Target (12 GATE CSE 2027 Subjects)
            </label>
            <select
              value={subjectId}
              onChange={(e) => {
                setSubjectId(e.target.value as SubjectId | 'weak_mix');
                setSelectedSubtopic('');
              }}
              className="w-full rounded-[16px] bg-[var(--surface-sand)] border border-[var(--border-hairline)] px-3.5 py-2.5 text-sm font-medium text-[var(--ink-primary)] focus:outline-none focus:border-[var(--accent-primary)]"
            >
              <option value="weak_mix">
                Weak / Mistake Bucket Mix ({weakSubjects.length > 0 ? weakSubjects.map((s) => SUBJECT_MAP[s]?.shortName).join(', ') : 'Adaptive Core Mix'})
              </option>
              {GATE_2027_SYLLABUS.map((subj) => (
                <option key={subj.id} value={subj.id}>
                  {subj.code} · {subj.name} (~{subj.weightage}M)
                </option>
              ))}
            </select>
          </div>

          {/* 2. Subtopic / Concept Focus */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label className="block text-[11px] font-bold uppercase tracking-wider text-[var(--ink-secondary)]">
                2. Official 2027 Subtopic (Optional)
              </label>
              <select
                value={selectedSubtopic}
                onChange={(e) => setSelectedSubtopic(e.target.value)}
                disabled={subjectId === 'weak_mix'}
                className="w-full rounded-[16px] bg-[var(--surface-sand)] border border-[var(--border-hairline)] px-3 py-2.5 text-xs sm:text-sm text-[var(--ink-primary)] disabled:opacity-50 focus:outline-none focus:border-[var(--accent-primary)]"
              >
                <option value="">All Subtopics (Broad Coverage)</option>
                {subjectSubtopics.map((st) => (
                  <option key={st.id} value={st.title}>
                    {st.title}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <label className="block text-[11px] font-bold uppercase tracking-wider text-[var(--ink-secondary)]">
                Specific Concept Focus (Optional)
              </label>
              <input
                type="text"
                value={customFocus}
                onChange={(e) => setCustomFocus(e.target.value)}
                placeholder="e.g., B+ tree splitting, TCP congestion, Master Theorem"
                maxLength={140}
                className="w-full rounded-[16px] bg-[var(--surface-sand)] border border-[var(--border-hairline)] px-3 py-2.5 text-xs sm:text-sm text-[var(--ink-primary)] placeholder:text-[var(--ink-secondary)]/70 focus:outline-none focus:border-[var(--accent-primary)]"
              />
            </div>
          </div>

          {/* 3. Question Count */}
          <div className="space-y-2">
            <label className="block text-[11px] font-bold uppercase tracking-wider text-[var(--ink-secondary)]">
              3. Question Count
            </label>
            <div className="grid grid-cols-4 gap-2">
              {COUNT_OPTIONS.map((n) => (
                <button
                  key={n}
                  type="button"
                  onClick={() => setCount(n)}
                  className={`py-2.5 rounded-full text-xs sm:text-sm font-semibold border transition cursor-pointer press-tactile ${
                    count === n
                      ? 'bg-[var(--accent-primary)] text-white border-[var(--accent-primary)] shadow-xs'
                      : 'bg-[var(--surface-sand)] text-[var(--ink-primary)] border-[var(--border-hairline)] hover:border-[var(--accent-secondary)]'
                  }`}
                >
                  {n} Qs
                </button>
              ))}
            </div>
          </div>

          {/* 4. Question Format */}
          <div className="space-y-2">
            <label className="block text-[11px] font-bold uppercase tracking-wider text-[var(--ink-secondary)]">
              4. Question Format
            </label>
            <div className="flex flex-wrap gap-2">
              {FORMAT_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setFormatMode(opt.id)}
                  className={`px-3.5 py-2 rounded-full text-xs sm:text-sm font-semibold border transition cursor-pointer press-tactile ${
                    formatMode === opt.id
                      ? 'bg-[var(--accent-primary)] text-white border-[var(--accent-primary)] shadow-xs'
                      : 'bg-[var(--surface-sand)] text-[var(--ink-primary)] border-[var(--border-hairline)] hover:border-[var(--accent-secondary)]'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {/* 5. Difficulty & Marks */}
          <div className="space-y-2">
            <label className="block text-[11px] font-bold uppercase tracking-wider text-[var(--ink-secondary)]">
              5. Difficulty & Marks Calibration
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              {DIFFICULTY_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setDifficulty(opt.id)}
                  className={`text-left p-3.5 rounded-[20px] border transition cursor-pointer press-tactile ${
                    difficulty === opt.id
                      ? 'bg-[var(--accent-secondary-soft)] border-[var(--accent-primary)] text-[var(--ink-primary)] shadow-xs'
                      : 'bg-[var(--surface-sand)] border-[var(--border-hairline)] text-[var(--ink-primary)] hover:border-[var(--accent-secondary)]'
                  }`}
                >
                  <div className="text-xs sm:text-sm font-bold text-[var(--ink-primary)]">{opt.label}</div>
                  <div className="text-[11px] text-[var(--ink-secondary)] mt-0.5">{opt.hint}</div>
                </button>
              ))}
            </div>
          </div>

          {/* Error Banner */}
          {errorMsg && (
            <div className="rounded-[20px] bg-[#FBEAE8] dark:bg-[#3A1E1B] border border-[#EBC7C3] dark:border-[#5E2823] px-4 py-3 text-xs sm:text-sm text-[var(--semantic-crimson)] flex items-start gap-2.5">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}

          {/* Generate CTA */}
          <button
            type="button"
            disabled={generating}
            onClick={handleGenerate}
            data-testid="extra-questions-generate-cta"
            className="w-full py-3 rounded-full bg-[var(--accent-primary)] hover:bg-[var(--accent-primary-hover)] text-white font-semibold text-sm flex items-center justify-center gap-2 disabled:opacity-60 transition cursor-pointer shadow-sm press-tactile"
          >
            {generating ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                Crafting {count} Original GATE 2027 Questions…
              </>
            ) : (
              <>
                <Sparkles className="w-4 h-4" />
                Generate {count} GATE 2027 Questions
              </>
            )}
          </button>

          {/* Post-Generation Summary Preview */}
          {generated.length > 0 && (
            <div className="rounded-[24px] bg-[var(--surface-sand)] border border-[var(--border-hairline)] p-4 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Layers className="w-4 h-4 text-[var(--accent-primary)]" />
                  <span className="text-sm font-bold text-[var(--ink-primary)]">
                    Ready: {generated.length} Original GATE 2027 Questions
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-mono">
                  <span className="px-2.5 py-0.5 rounded-full bg-[var(--surface-card)] border border-[var(--border-hairline)] text-[var(--ink-primary)]">
                    MCQ {mcqCount}
                  </span>
                  <span className="px-2.5 py-0.5 rounded-full bg-[var(--surface-card)] border border-[var(--border-hairline)] text-[var(--ink-primary)]">
                    MSQ {msqCount}
                  </span>
                  <span className="px-2.5 py-0.5 rounded-full bg-[var(--surface-card)] border border-[var(--border-hairline)] text-[var(--ink-primary)]">
                    NAT {natCount}
                  </span>
                  {engineLabel && (
                    <span className="px-2.5 py-0.5 rounded-full bg-[var(--accent-secondary-soft)] text-[var(--ink-primary)] border border-[var(--accent-secondary-border)]">
                      {engineLabel}
                    </span>
                  )}
                </div>
              </div>

              {/* Preview first 5 questions */}
              <div className="space-y-2 max-h-52 overflow-y-auto pr-1">
                {generated.slice(0, 5).map((q, idx) => (
                  <div
                    key={q.id}
                    className="rounded-[16px] bg-[var(--surface-card)] border border-[var(--border-hairline)] px-3.5 py-2.5 text-xs space-y-1"
                  >
                    <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--ink-secondary)] font-mono">
                      <span>
                        Q{idx + 1} · {SUBJECT_MAP[q.subjectId]?.shortName ?? q.subjectId.toUpperCase()} · {q.subtopic}
                      </span>
                      <span>
                        {q.format} · {q.marks}M · {q.difficulty}
                      </span>
                    </div>
                    <div className="text-[var(--ink-primary)] line-clamp-2">
                      <MathText text={q.prompt} />
                    </div>
                  </div>
                ))}
                {generated.length > 5 && (
                  <p className="text-[11px] text-[var(--ink-secondary)] text-center">
                    +{generated.length - 5} more questions ready in this set
                  </p>
                )}
              </div>

              {/* Action Buttons */}
              <div className="flex flex-col sm:flex-row gap-2.5">
                <button
                  type="button"
                  onClick={handleStartNow}
                  className="flex-1 py-2.5 px-4 rounded-full bg-[var(--accent-primary)] hover:bg-[var(--accent-primary-hover)] text-white text-sm font-semibold flex items-center justify-center gap-2 transition cursor-pointer press-tactile"
                >
                  <Play className="w-4 h-4" />
                  Start Timed Test Now
                </button>
                <button
                  type="button"
                  onClick={handleSave}
                  disabled={saving || savedCount !== null}
                  className="flex-1 py-2.5 px-4 rounded-full bg-[var(--surface-card)] border border-[var(--border-hairline)] text-[var(--ink-primary)] text-sm font-semibold flex items-center justify-center gap-2 hover:border-[var(--accent-primary)] disabled:opacity-75 transition cursor-pointer press-tactile"
                >
                  {saving ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      Saving…
                    </>
                  ) : savedCount !== null ? (
                    <>
                      <CheckCircle2 className="w-4 h-4 text-[var(--semantic-olive)]" />
                      Saved {savedCount} to Question Bank
                    </>
                  ) : (
                    <>
                      <BookmarkPlus className="w-4 h-4 text-[var(--accent-primary)]" />
                      Save to Question Bank
                    </>
                  )}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
