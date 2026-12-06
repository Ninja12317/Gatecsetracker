import React, { useState } from 'react';
import { Loader2, MessageCircleQuestion, Send } from 'lucide-react';
import type { AiReasoningEffort, Question } from '../types';
import { recordAiUsageFromResponse } from '../utils/aiUsageTracker';
import { MathText } from './MathText';

interface DoubtTurn {
  role: 'user' | 'assistant';
  text: string;
}

interface PyqDoubtChatPanelProps {
  question: Question;
  officialAnswerLabel?: string;
  explanationOverride?: string;
  reasoningEffort?: AiReasoningEffort;
}

export const PyqDoubtChatPanel: React.FC<PyqDoubtChatPanelProps> = ({
  question,
  officialAnswerLabel,
  explanationOverride,
  reasoningEffort = 'low',
}) => {
  const [turns, setTurns] = useState<DoubtTurn[]>([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  const handleAsk = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const trimmed = input.trim();
    if (!trimmed || loading) return;

    setLoading(true);
    setErrorMsg('');
    const nextHistory: DoubtTurn[] = [...turns, { role: 'user', text: trimmed }];
    setTurns(nextHistory);
    setInput('');

    try {
      const resp = await fetch('/api/ai/doubt-chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: trimmed,
          history: turns.slice(-6),
          reasoningEffort,
          questionContext: {
            title: question.title || question.sourceTag,
            format: question.format,
            prompt: question.prompt,
            bodyHtml: question.bodyHtml || '',
            options: question.options ?? [],
            officialAnswer: officialAnswerLabel || '',
            explanation: explanationOverride || question.explanation || '',
          },
        }),
      });

      const data = (await resp.json()) as {
        ok: boolean;
        replyMarkdown?: string;
        errorMessage?: string;
        usage?: Record<string, number>;
        engine?: string;
        modelUsed?: string;
      };

      recordAiUsageFromResponse(data);

      if (!data.ok || !data.replyMarkdown) {
        setErrorMsg(data.errorMessage || 'Could not answer your doubt right now.');
        return;
      }

      setTurns((prev) => [...prev, { role: 'assistant', text: data.replyMarkdown! }]);
    } catch {
      setErrorMsg('Network error reaching the AI doubt tutor.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="rounded-[20px] bg-[var(--surface-card)] border border-[var(--border-hairline)] p-3.5 space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-bold text-[var(--ink-primary)]">
          <MessageCircleQuestion className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
          <span>Ask Follow-Up Doubt</span>
        </div>
        <span className="text-[10px] font-mono text-[var(--ink-secondary)]">SubQ Savant Tutor</span>
      </div>

      {turns.length > 0 && (
        <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
          {turns.map((turn, idx) => (
            <div
              key={idx}
              className={`rounded-[16px] px-3 py-2 text-xs leading-relaxed ${
                turn.role === 'user'
                  ? 'bg-[var(--accent-secondary-soft)] border border-[var(--accent-secondary-border)] text-[var(--ink-primary)] ml-6'
                  : 'bg-[var(--surface-sand)] border border-[var(--border-hairline)] text-[var(--ink-primary)] mr-4'
              }`}
            >
              <div className="text-[10px] font-bold uppercase tracking-wider text-[var(--ink-secondary)] mb-0.5">
                {turn.role === 'user' ? 'You' : 'IITM Tutor'}
              </div>
              <MathText text={turn.text} />
            </div>
          ))}
        </div>
      )}

      {errorMsg && <p className="text-[11px] font-medium text-[var(--semantic-crimson)]">{errorMsg}</p>}

      <form onSubmit={handleAsk} className="flex items-center gap-2">
        <input
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="e.g., Why isn't Option B valid? Or explain step 2..."
          maxLength={600}
          className="flex-1 min-w-0 rounded-full bg-[var(--surface-sand)] border border-[var(--border-hairline)] px-3.5 py-2 text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-secondary)]/70 focus:outline-none focus:border-[var(--accent-primary)]"
        />
        <button
          type="submit"
          disabled={loading || !input.trim()}
          className="px-3.5 py-2 rounded-full bg-[var(--accent-primary)] hover:bg-[var(--accent-primary-hover)] text-white text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50 transition cursor-pointer shrink-0 press-tactile"
        >
          {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
          <span className="hidden sm:inline">Ask</span>
        </button>
      </form>
    </div>
  );
};
