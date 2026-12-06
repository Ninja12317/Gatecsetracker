import React, { useState } from 'react';
import { Sparkles, Loader2, ChevronDown, ChevronUp, AlertTriangle, HelpCircle, Cpu } from 'lucide-react';
import type { AiReasoningEffort } from '../types';
import { recordAiUsageFromResponse } from '../utils/aiUsageTracker';
import { MathText } from './MathText';

export type CsLabToolKey = 'code_runner' | 'toc' | 'digital_logic' | 'coa' | 'ieee' | 'cn';

interface CsExplainResponse {
  ok: boolean;
  headline?: string;
  dryRunMarkdown?: string;
  complexityOrBounds?: string;
  gateExamTrap?: string;
  quickCheckQuestion?: string;
  engine?: string;
  modelUsed?: string;
  usage?: Record<string, number>;
  errorMessage?: string;
}

interface CsLabAiExplainCardProps {
  tool: CsLabToolKey;
  title?: string;
  buttonLabel?: string;
  getPayload: () => Record<string, unknown>;
  reasoningEffort?: AiReasoningEffort;
  testId?: string;
}

export const CsLabAiExplainCard: React.FC<CsLabAiExplainCardProps> = ({
  tool,
  title = 'AI Step-by-Step Walkthrough & Complexity',
  buttonLabel = 'Explain Output / Complexity',
  getPayload,
  reasoningEffort = 'low',
  testId,
}) => {
  const [loading, setLoading] = useState(false);
  const [expanded, setExpanded] = useState(true);
  const [userQuestion, setUserQuestion] = useState('');
  const [result, setResult] = useState<CsExplainResponse | null>(null);
  const [errorMsg, setErrorMsg] = useState('');

  const handleExplain = async () => {
    if (loading) return;
    setLoading(true);
    setErrorMsg('');
    setExpanded(true);
    try {
      const resp = await fetch('/api/ai/cs-explain', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tool,
          summaryPayload: getPayload(),
          userQuestion: userQuestion.trim() || undefined,
          reasoningEffort,
        }),
      });
      const data = (await resp.json()) as CsExplainResponse;
      recordAiUsageFromResponse(data);
      if (!data.ok) {
        setErrorMsg(data.errorMessage || 'Could not generate explanation right now.');
        return;
      }
      setResult(data);
    } catch {
      setErrorMsg('Network error while contacting AI explainer.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      data-testid={testId || `cslab-ai-explain-${tool}`}
      className="rounded-[24px] squircle border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FFFFFF] dark:bg-[#1C1714] p-4 sm:p-5 shadow-warm space-y-3"
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="h-8 w-8 rounded-full bg-[#FDF6E3] dark:bg-[#2C2215] border border-[#EED89A] dark:border-[#5C441B] text-[#8B6209] dark:text-[#E0A92E] flex items-center justify-center shrink-0">
            <Cpu className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <h3 className="font-display text-sm font-bold text-[#1C1613] dark:text-[#F5F0E8] truncate">
              {title}
            </h3>
            <p className="text-[11px] text-[#61554D] dark:text-[#A99B8E]">
              Instant SubQ Savant dry-run, Big-O / recurrence analysis &amp; GATE 2027 trap notes
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={loading}
            data-testid={`cslab-ai-explain-btn-${tool}`}
            onClick={() => void handleExplain()}
            className="inline-flex items-center gap-1.5 h-9 px-4 rounded-full bg-[#6E261A] hover:bg-[#571C13] dark:bg-[#9E3E2E] dark:hover:bg-[#B24735] text-white text-xs font-semibold press-tactile disabled:opacity-60 whitespace-nowrap"
          >
            {loading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Sparkles className="h-3.5 w-3.5" />
            )}
            {loading ? 'Analyzing...' : buttonLabel}
          </button>

          {result && (
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              aria-label={expanded ? 'Collapse explanation' : 'Expand explanation'}
              className="h-9 w-9 rounded-full border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FAF8F4] dark:bg-[#241D19] flex items-center justify-center text-[#61554D] dark:text-[#A99B8E]"
            >
              {expanded ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
            </button>
          )}
        </div>
      </div>

      {/* Optional custom focus question */}
      <div className="flex flex-col sm:flex-row gap-2">
        <input
          type="text"
          value={userQuestion}
          onChange={(e) => setUserQuestion(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void handleExplain();
            }
          }}
          placeholder="Optional question (e.g., 'What is the exact time complexity?' or 'Why is this state unreachable?')"
          aria-label="Optional CS Lab AI question"
          className="flex-1 h-9 px-3.5 rounded-full border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FAF8F4] dark:bg-[#130F0D] text-xs text-[#1C1613] dark:text-[#F5F0E8] placeholder-[#8C7E75]"
        />
      </div>

      {errorMsg && (
        <div className="rounded-[18px] border border-[#EBC7C3] dark:border-[#5E2823] bg-[#FBEAE8] dark:bg-[#3A1E1B] px-3.5 py-2.5 text-xs text-[#B83227] dark:text-[#F08A80] flex items-start gap-2">
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
          <span>{errorMsg}</span>
        </div>
      )}

      {result && expanded && (
        <div className="rounded-[20px] border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FAF8F4] dark:bg-[#15110F] p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="font-display text-sm font-bold text-[#6E261A] dark:text-[#E0A92E]">
              {result.headline || 'Technical Analysis'}
            </h4>
            {result.modelUsed && (
              <span className="font-mono text-[10px] px-2.5 py-0.5 rounded-full border border-[#E8E0D5] dark:border-[#2E2520] bg-[#FFFFFF] dark:bg-[#1C1714] text-[#61554D] dark:text-[#A99B8E]">
                {result.modelUsed}
              </span>
            )}
          </div>

          {result.dryRunMarkdown && (
            <div className="text-xs sm:text-[13px] leading-relaxed text-[#1C1613] dark:text-[#F5F0E8]">
              <MathText text={result.dryRunMarkdown} />
            </div>
          )}

          {result.complexityOrBounds && (
            <div className="rounded-[16px] border border-[#EED89A] dark:border-[#5C441B] bg-[#FDF6E3]/80 dark:bg-[#2C2215]/70 px-3.5 py-2.5 text-xs text-[#1C1613] dark:text-[#F5F0E8]">
              <span className="font-bold text-[#8B6209] dark:text-[#E0A92E]">
                Complexity / Exact Bounds:{' '}
              </span>
              <MathText text={result.complexityOrBounds} inline />
            </div>
          )}

          {result.gateExamTrap && (
            <div className="rounded-[16px] border border-[#EBC7C3] dark:border-[#5E2823] bg-[#FBEAE8]/70 dark:bg-[#3A1E1B]/60 px-3.5 py-2.5 text-xs text-[#1C1613] dark:text-[#F5F0E8]">
              <span className="font-bold text-[#B83227] dark:text-[#F08A80]">GATE Exam Trap: </span>
              <MathText text={result.gateExamTrap} inline />
            </div>
          )}

          {result.quickCheckQuestion && (
            <div className="rounded-[16px] border border-[#C5DEC9] dark:border-[#2C4E38] bg-[#EBF4EE]/75 dark:bg-[#17281E]/60 px-3.5 py-2.5 text-xs text-[#1C1613] dark:text-[#F5F0E8] flex items-start gap-2">
              <HelpCircle className="h-4 w-4 text-[#2E5E3E] dark:text-[#7BB88F] shrink-0 mt-0.5" />
              <div>
                <span className="font-bold text-[#2E5E3E] dark:text-[#7BB88F]">Quick Check: </span>
                <MathText text={result.quickCheckQuestion} inline />
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
