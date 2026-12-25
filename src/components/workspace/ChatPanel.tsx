import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileText,
  GitCompare,
  Globe,
  History,
  ListChecks,
  Pencil,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Square,
  Terminal,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { COPY, formatActionVerb } from '../../i18n';
import {
  getAgentToolCategory,
  parseRunCommandPresentation,
  summarizeAgentSteps,
} from '../../lib/agentStepsFormat';
import type {
  AgentPlanSummary,
  AgentTaskState,
  ChatMessage,
  FallbackEvent,
  Locale,
  PermissionRequestEvent,
  PermissionRiskCategory,
  ProviderModel,
  SkillMetadataItem,
  SkillTurnTraceItem,
  ToolActionEvent,
  VerificationGateSummary,
} from '../../types';
import { ModelSelect } from '../CustomSelect';
import { ModelCreatorLogo, ModelIdentityInline } from '../ModelIdentityBadge';
import { TierBadge } from '../ProviderBadge';

// Matches the server notice emitted when a turn stops because the per-turn step budget ran out.
const STEP_LIMIT_NOTICE_PATTERN = /Batas \d+ langkah per giliran tercapai/;

interface ChatPanelProps {
  locale: Locale;
  messages: ChatMessage[];
  streaming: boolean;
  streamingText: string;
  streamingActions: ToolActionEvent[];
  streamingPlan?: AgentPlanSummary | null;
  fallbackNotice?: FallbackEvent | null;
  streamWarning: string | null;
  streamError: string | null;
  mode: 'build' | 'discuss';
  onModeChange: (m: 'build' | 'discuss') => void;
  models: ProviderModel[];
  selectedModelKey: string;
  onSelectModelKey: (k: string) => void;
  inputValue: string;
  onInputChange: (val: string) => void;
  attachedImage?: { base64: string; mimeType: string; previewUrl: string; label?: string } | null;
  onClearAttachedImage?: () => void;
  canRetry?: boolean;
  onRetry?: () => void;
  onSend: (prompt: string) => void;
  onStop: () => void;
  onRestoreVersion: (versionId: string) => void;
  onOpenDiff: (versionId: string) => void;
  onOpenSettings: () => void;
  availableSkills?: SkillMetadataItem[];
  skillModeOption?: 'auto' | 'manual' | 'builtin';
  onSkillModeOptionChange?: (next: 'auto' | 'manual' | 'builtin') => void;
  streamingSkillTrace?: SkillTurnTraceItem[];
  lastTurnSkillTrace?: SkillTurnTraceItem[];
  builtinOnlyTurnNotice?: boolean;
  streamingTaskState?: AgentTaskState;
  streamingStageTarget?: string | null;
  lastVerificationGate?: VerificationGateSummary | null;
  agentActive?: boolean;
  streamingUsage?: { tokensIn: number; tokensOut: number; estimatedCostUsd?: number } | null;
  pendingApprovals?: PermissionRequestEvent[];
  resolvingApprovalIds?: Record<string, boolean>;
  onRespondApproval?: (approvalId: string, decision: 'allow' | 'deny') => void;
}

function renderInlineMarkdown(text: string): React.ReactNode[] {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return parts.map((part, idx) => {
    if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
      return (
        <code
          key={idx}
          className="px-1 py-0.5 rounded-[6px] bg-[var(--surface-2)] border border-[var(--border)] font-mono text-[12px]"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    if (part.startsWith('**') && part.endsWith('**') && part.length >= 4) {
      return (
        <strong key={idx} className="font-semibold text-[var(--text)]">
          {part.slice(2, -2)}
        </strong>
      );
    }
    return <Fragment key={idx}>{part}</Fragment>;
  });
}

function SafeMarkdownContent({ content }: { content: string }) {
  const segments = useMemo(() => {
    const out: Array<{ type: 'text' | 'code'; content: string; lang?: string }> = [];
    const fenceRe = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = fenceRe.exec(content)) !== null) {
      if (match.index > lastIndex) {
        out.push({ type: 'text', content: content.slice(lastIndex, match.index) });
      }
      out.push({ type: 'code', lang: match[1] || undefined, content: match[2] });
      lastIndex = fenceRe.lastIndex;
    }
    if (lastIndex < content.length) {
      out.push({ type: 'text', content: content.slice(lastIndex) });
    }
    return out;
  }, [content]);

  return (
    <div className="text-[13px] leading-relaxed text-[var(--text)] space-y-2 break-words">
      {segments.map((seg, sIdx) => {
        if (seg.type === 'code') {
          return (
            <pre
              key={sIdx}
              className="rounded-[6px] border border-[var(--border)] bg-[var(--bg)] p-2.5 overflow-x-auto font-mono text-[12px] leading-relaxed text-[var(--text)]"
            >
              <code>{seg.content.replace(/\n$/, '')}</code>
            </pre>
          );
        }

        const blocks = seg.content.split(/\n{2,}/);
        return blocks.map((block, bIdx) => {
          const trimmed = block.trim();
          if (!trimmed) return null;
          const lines = trimmed.split('\n');
          const isUnorderedList = lines.every((l) => /^\s*[-*]\s+/.test(l));
          const isOrderedList = lines.every((l) => /^\s*\d+\.\s+/.test(l));

          if (isUnorderedList) {
            return (
              <ul key={`${sIdx}-${bIdx}`} className="list-disc pl-5 space-y-1">
                {lines.map((l, i) => (
                  <li key={i}>{renderInlineMarkdown(l.replace(/^\s*[-*]\s+/, ''))}</li>
                ))}
              </ul>
            );
          }

          if (isOrderedList) {
            return (
              <ol key={`${sIdx}-${bIdx}`} className="list-decimal pl-5 space-y-1">
                {lines.map((l, i) => (
                  <li key={i}>{renderInlineMarkdown(l.replace(/^\s*\d+\.\s+/, ''))}</li>
                ))}
              </ol>
            );
          }

          return (
            <p key={`${sIdx}-${bIdx}`} className="whitespace-pre-wrap">
              {lines.map((line, lIdx) => (
                <Fragment key={lIdx}>
                  {lIdx > 0 && <br />}
                  {renderInlineMarkdown(line)}
                </Fragment>
              ))}
            </p>
          );
        });
      })}
    </div>
  );
}

function CarmenArcLoader({ label }: { label?: string }) {
  return (
    <span
      className="carmen-c-loader"
      role={label ? 'status' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <svg
        width="16"
        height="16"
        viewBox="0 0 16 16"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
      >
        <path
          className="carmen-c-arc carmen-c-arc-1"
          d="M 12.36 4.52 A 5.2 5.2 0 0 0 8.68 2.80"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
        />
        <path
          className="carmen-c-arc carmen-c-arc-2"
          d="M 7.60 2.88 A 5.2 5.2 0 0 0 4.19 5.09"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
        />
        <path
          className="carmen-c-arc carmen-c-arc-3"
          d="M 3.71 5.97 A 5.2 5.2 0 0 0 3.71 10.03"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
        />
        <path
          className="carmen-c-arc carmen-c-arc-4"
          d="M 4.19 10.91 A 5.2 5.2 0 0 0 7.60 13.12"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
        />
        <path
          className="carmen-c-arc carmen-c-arc-5"
          d="M 8.68 13.20 A 5.2 5.2 0 0 0 12.36 11.48"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
        />
      </svg>
    </span>
  );
}

function ToolTypeIcon({ tool }: { tool: string }) {
  const category = getAgentToolCategory(tool);
  const cls = 'w-3.5 h-3.5 text-[var(--text-muted)] shrink-0';
  if (category === 'delete') return <Trash2 className={cls} strokeWidth={1.6} aria-hidden="true" />;
  if (category === 'edit') return <Pencil className={cls} strokeWidth={1.6} aria-hidden="true" />;
  if (category === 'web') return <Globe className={cls} strokeWidth={1.6} aria-hidden="true" />;
  if (category === 'exploration') return <FileText className={cls} strokeWidth={1.6} aria-hidden="true" />;
  if (category === 'verify') return <ShieldCheck className={cls} strokeWidth={1.6} aria-hidden="true" />;
  if (category === 'command') return <Terminal className={cls} strokeWidth={1.6} aria-hidden="true" />;
  return <Wrench className={cls} strokeWidth={1.6} aria-hidden="true" />;
}

function ActionRow({ action, locale }: { action: ToolActionEvent; locale: Locale }) {
  const t = COPY[locale];
  const [expanded, setExpanded] = useState(false);
  const isRunCommand = action.tool === 'run_command';
  const cmdInfo = isRunCommand
    ? parseRunCommandPresentation(action.target, action.detail, action.status)
    : null;
  const canExpand = isRunCommand ? Boolean(action.target || action.detail) : Boolean(action.detail);
  const chipLabel = cmdInfo
    ? `${cmdInfo.firstLine}${cmdInfo.isMultiline ? ' …' : ''}`
    : action.target;

  return (
    <div className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)]/80 text-[12px] overflow-hidden">
      <button
        type="button"
        onClick={() => canExpand && setExpanded((e) => !e)}
        aria-expanded={canExpand ? expanded : undefined}
        className={`w-full px-2.5 py-1.5 flex items-center gap-1.5 text-left ${canExpand ? 'cursor-pointer hover:bg-[var(--surface-hover)]' : 'cursor-default'}`}
      >
        {action.status === 'running' ? (
          <CarmenArcLoader label={t.statusRunningAria} />
        ) : action.status === 'error' ? (
          <AlertCircle
            aria-label={t.statusErrorAria}
            className="w-3.5 h-3.5 text-[var(--error-text)] shrink-0"
            strokeWidth={1.6}
          />
        ) : (
          <CheckCircle2
            aria-label={t.statusSuccessAria}
            className="w-3.5 h-3.5 text-[var(--success-text)] shrink-0"
            strokeWidth={1.6}
          />
        )}
        <ToolTypeIcon tool={action.tool} />
        <span className="text-[var(--text-muted)] shrink-0 text-[11.5px]">
          {formatActionVerb(action.tool, locale)}
        </span>
        <span
          title={action.target}
          className="inline-flex items-center px-1.5 py-0.5 rounded-[5px] border border-[var(--border)] bg-[var(--surface-2)] font-mono text-[11px] text-[var(--text)] truncate max-w-[240px] min-w-0"
        >
          {chipLabel}
        </span>
        <span className="flex-1" />
        {canExpand &&
          (expanded ? (
            <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" strokeWidth={1.5} />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" strokeWidth={1.5} />
          ))}
      </button>
      {expanded && cmdInfo && (
        <div className="border-t border-[var(--border)] bg-[var(--bg)]/60 p-2 space-y-2">
          <div className="space-y-1">
            <div className="text-[10.5px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">
              {t.cmdRequestLabel}
            </div>
            <pre className="rounded-[6px] border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 font-mono text-[11.5px] text-[var(--text)] whitespace-pre-wrap break-all max-h-40 overflow-auto">
              {cmdInfo.fullCommand}
            </pre>
          </div>
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10.5px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">
                {t.cmdResultLabel}
              </span>
              {cmdInfo.exitCode !== null && (
                <span
                  className={`px-1.5 py-0.5 rounded-[4px] border font-mono text-[10.5px] font-medium ${
                    cmdInfo.exitCode === 0
                      ? 'border-[var(--success)] bg-[var(--success-soft)] text-[var(--success-text)]'
                      : 'border-[var(--error)] bg-[var(--error-soft)] text-[var(--error-text)]'
                  }`}
                >
                  {t.cmdExitCodeLabel}: {cmdInfo.exitCode}
                </span>
              )}
            </div>
            <pre className="rounded-[6px] border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 font-mono text-[11.5px] text-[var(--text-muted)] whitespace-pre-wrap break-all max-h-48 overflow-auto">
              {cmdInfo.output || t.cmdNoOutput}
            </pre>
          </div>
        </div>
      )}
      {expanded && !cmdInfo && action.detail && (
        <div className="border-t border-[var(--border)] bg-[var(--bg)]/60 px-2.5 py-1.5 font-mono text-[11.5px] text-[var(--text-muted)] whitespace-pre-wrap break-all max-h-44 overflow-auto">
          {action.detail}
        </div>
      )}
    </div>
  );
}

function AgentStepsCard({
  actions,
  locale,
  isWorking,
}: {
  actions: ToolActionEvent[];
  locale: Locale;
  isWorking: boolean;
}) {
  const t = COPY[locale];
  const [expanded, setExpanded] = useState(false);
  const summary = useMemo(() => summarizeAgentSteps(actions), [actions]);

  if (actions.length === 0) return null;

  const visibleActions = expanded ? actions : isWorking ? actions.slice(-3) : [];
  const hiddenCount = !expanded && isWorking ? Math.max(0, actions.length - visibleActions.length) : 0;

  return (
    <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-2)]/75 overflow-hidden">
      <button
        type="button"
        onClick={() => setExpanded((e) => !e)}
        aria-expanded={expanded}
        className="w-full px-3 py-2 flex items-center justify-between gap-2 text-left cursor-pointer hover:bg-[var(--surface-hover)]"
      >
        <div className="flex items-center gap-2 min-w-0 flex-wrap text-[12px]">
          {isWorking ? (
            <CarmenArcLoader label={t.statusRunningAria} />
          ) : summary.failed > 0 ? (
            <AlertCircle className="w-3.5 h-3.5 text-[var(--error-text)] shrink-0" strokeWidth={1.6} />
          ) : (
            <CheckCircle2 className="w-3.5 h-3.5 text-[var(--success-text)] shrink-0" strokeWidth={1.6} />
          )}
          <span
            className={`font-medium tabular-nums ${
              isWorking ? 'carmen-status-shimmer' : 'text-[var(--text)]'
            }`}
          >
            {summary.total} {t.stepsCountLabel}
          </span>
          <span className="text-[11px] text-[var(--text-muted)] tabular-nums truncate">
            {[
              summary.exploration > 0 ? `${summary.exploration} ${t.stepsExploreLabel}` : '',
              summary.edits > 0 ? `${summary.edits} ${t.stepsEditLabel}` : '',
              summary.commands > 0 ? `${summary.commands} ${t.stepsCommandLabel}` : '',
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
          {summary.failed > 0 && (
            <span className="px-1.5 py-0.5 rounded-[5px] border border-[var(--error)] bg-[var(--error-soft)] text-[10.5px] font-medium text-[var(--error-text)] tabular-nums">
              {summary.failed} {t.stepsFailedLabel}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1 text-[11px] text-[var(--text-muted)] shrink-0">
          <span className="hidden sm:inline">{expanded ? t.stepsCollapse : t.stepsShowAll}</span>
          {expanded ? (
            <ChevronDown className="w-3.5 h-3.5" strokeWidth={1.6} />
          ) : (
            <ChevronRight className="w-3.5 h-3.5" strokeWidth={1.6} />
          )}
        </div>
      </button>

      {visibleActions.length > 0 && (
        <div className="border-t border-[var(--border)] px-2 py-2 space-y-1.5 max-h-72 overflow-y-auto">
          {hiddenCount > 0 && (
            <div className="px-1 text-[11px] text-[var(--text-muted)]">
              +{hiddenCount} · {t.stepsLatestPreview}
            </div>
          )}
          {visibleActions.map((act) => (
            <ActionRow key={act.id} action={act} locale={locale} />
          ))}
        </div>
      )}
    </div>
  );
}

export function ChatPanel({
  locale,
  messages,
  streaming,
  streamingText,
  streamingActions,
  streamingPlan,
  fallbackNotice,
  streamWarning,
  streamError,
  mode,
  onModeChange,
  models,
  selectedModelKey,
  onSelectModelKey,
  inputValue,
  onInputChange,
  attachedImage = null,
  onClearAttachedImage,
  canRetry = false,
  onRetry,
  onSend,
  onStop,
  onRestoreVersion,
  onOpenDiff,
  onOpenSettings,
  availableSkills = [],
  skillModeOption = 'auto',
  onSkillModeOptionChange,
  streamingSkillTrace = [],
  lastTurnSkillTrace = [],
  builtinOnlyTurnNotice = false,
  streamingTaskState = 'idle',
  streamingStageTarget = null,
  lastVerificationGate = null,
  agentActive = false,
  streamingUsage = null,
  pendingApprovals = [],
  resolvingApprovalIds = {},
  onRespondApproval,
}: ChatPanelProps) {
  const t = COPY[locale];
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const wasStreamingRef = useRef(streaming);
  const [isNearBottom, setIsNearBottom] = useState(true);

  const activeModel = models.find((m) => `${m.providerKeyId}::${m.id}` === selectedModelKey) ?? models[0] ?? null;

  const isMac = useMemo(
    () => typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent),
    []
  );

  // Session token estimate (KEY-7), including live streaming step usage
  const sessionTokens =
    messages.reduce((acc, m) => acc + (m.tokensIn || 0) + (m.tokensOut || 0), 0) +
    (streaming && streamingUsage ? (streamingUsage.tokensIn || 0) + (streamingUsage.tokensOut || 0) : 0);

  // Smart auto-scroll only while user stays near bottom
  useEffect(() => {
    if (isNearBottom) {
      bottomRef.current?.scrollIntoView({ behavior: 'auto' });
    }
  }, [messages.length, streamingText, streamingActions.length, isNearBottom]);

  // Refocus textarea automatically once streaming finishes
  useEffect(() => {
    const justFinished = wasStreamingRef.current && !streaming;
    wasStreamingRef.current = streaming;
    if (!justFinished) return;
    const rafId = requestAnimationFrame(() => textareaRef.current?.focus());
    return () => {
      cancelAnimationFrame(rafId);
    };
  }, [streaming]);

  // Auto-grow textarea cleanly up to ~8 rows
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 52), 184)}px`;
  }, [inputValue]);

  function handleScroll() {
    const el = scrollContainerRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    setIsNearBottom(distance <= 80);
  }

  function scrollToBottom() {
    setIsNearBottom(true);
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }

  const lastMessage = messages[messages.length - 1];
  const showContinue =
    !streaming &&
    !agentActive &&
    !!lastMessage &&
    lastMessage.role === 'assistant' &&
    STEP_LIMIT_NOTICE_PATTERN.test(lastMessage.content);

  function submit() {
    if (!inputValue.trim() || streaming || agentActive) return;
    const text = inputValue.trim();
    onInputChange('');
    setIsNearBottom(true);
    onSend(text);
  }

  const isAuthOrKeyError = Boolean(
    streamError && /api key|kunci|pengaturan|unauthorized|invalid.*key|not configured|belum ada|401/i.test(streamError)
  );

  const slashQuery = useMemo(() => {
    const match = inputValue.match(/(?:^|\s)\/([a-z0-9-]*)$/i);
    return match ? match[1].toLowerCase() : null;
  }, [inputValue]);

  const slashSuggestions = useMemo(() => {
    if (slashQuery === null || availableSkills.length === 0 || skillModeOption === 'builtin') {
      return [];
    }
    return availableSkills
      .filter(
        (s) =>
          !slashQuery ||
          s.slug.toLowerCase().includes(slashQuery) ||
          s.category.toLowerCase().includes(slashQuery)
      )
      .slice(0, 6);
  }, [slashQuery, availableSkills, skillModeOption]);

  function applySlashSuggestion(slug: string) {
    const next = inputValue.replace(/(^|\s)\/[a-z0-9-]*$/i, (_full, leadingWs: string) => {
      return `${leadingWs}/${slug} `;
    });
    onInputChange(next);
    textareaRef.current?.focus();
  }

  return (
    <section aria-label={t.chatPanelAria} className="h-full flex flex-col carmen-glass min-w-0 relative">
      {/* Mode bar (Build vs Discuss — WS-10) + Skill Mode */}
      <div className="h-9 px-3 border-b border-[var(--border)] carmen-glass-bar flex items-center justify-between gap-2 shrink-0 overflow-x-auto">
        <div className="flex items-center gap-2 shrink-0">
          <div
            role="group"
            aria-label={t.agentModeAria}
            className="inline-flex items-center gap-1 rounded-[6px] border border-[var(--border-strong)] carmen-glass-silver p-0.5"
          >
            <button
              type="button"
              onClick={() => onModeChange('build')}
              aria-pressed={mode === 'build'}
              className={`h-7 px-2.5 rounded-[6px] text-[12px] font-medium cursor-pointer ${
                mode === 'build'
                  ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] border border-[var(--accent-border)]'
                  : 'text-[var(--text-muted)] hover:text-[var(--text)] border border-transparent'
              }`}
            >
              {t.modeBuild}
            </button>
            <button
              type="button"
              onClick={() => onModeChange('discuss')}
              aria-pressed={mode === 'discuss'}
              className={`h-7 px-2.5 rounded-[6px] text-[12px] font-medium cursor-pointer ${
                mode === 'discuss'
                  ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] border border-[var(--accent-border)]'
                  : 'text-[var(--text-muted)] hover:text-[var(--text)] border border-transparent'
              }`}
            >
              {t.modeDiscuss}
            </button>
          </div>

          {onSkillModeOptionChange && (
            <select
              aria-label={t.skillsModeLabel}
              title={t.skillsModeLabel}
              value={skillModeOption}
              onChange={(e) => {
                const v = e.target.value;
                onSkillModeOptionChange(v === 'manual' ? 'manual' : v === 'builtin' ? 'builtin' : 'auto');
              }}
              className="h-7 px-2 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface)] text-[12px] text-[var(--text)] cursor-pointer"
            >
              <option value="auto">{t.skillsModeLabel}: {t.skillsModeAuto}</option>
              <option value="manual">{t.skillsModeLabel}: {t.skillsModeManual}</option>
              <option value="builtin">{t.skillsModeLabel}: {t.skillsModeBuiltinOnly}</option>
            </select>
          )}
        </div>
        {sessionTokens > 0 && (
          <span
            title={t.estimateNote}
            className="text-[12px] font-mono text-[var(--text-muted)] tabular-nums truncate"
          >
            ~{sessionTokens.toLocaleString(locale === 'id' ? 'id-ID' : 'en-US')} tok
          </span>
        )}
      </div>

      {/* Message history */}
      <div className="flex-1 min-h-0 relative flex flex-col">
      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        role="log"
        aria-live="polite"
        aria-label={t.chatLogAria}
        className="flex-1 overflow-y-auto px-3 py-3 space-y-4 relative"
      >
        {messages.length === 0 && !streaming && (
          <div className="py-6 text-[13px] text-[var(--text-muted)]">{t.chatEmptyState}</div>
        )}

        {messages.map((msg) => (
          <div key={msg.id} className="space-y-2">
            <div className="flex items-center justify-between gap-2 text-[12px] text-[var(--text-muted)]">
              {msg.role === 'user' ? (
                <span className="font-medium text-[var(--text)]">{t.chatRoleYou}</span>
              ) : (
                <ModelIdentityInline
                  provider={msg.provider || activeModel?.provider || 'custom'}
                  modelId={msg.model || 'Model'}
                  modelName={msg.model || 'Model'}
                  size={14}
                />
              )}
              {msg.mode === 'discuss' && msg.role === 'assistant' && <span>{t.modeDiscuss}</span>}
            </div>

            {msg.plan && (
              <div className="rounded-[10px] border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2 text-[12px] text-[var(--text-muted)] whitespace-pre-line max-h-48 overflow-y-auto">
                {msg.plan}
              </div>
            )}

            {msg.toolEvents && msg.toolEvents.length > 0 && (
              <AgentStepsCard actions={msg.toolEvents} locale={locale} isWorking={false} />
            )}

            {msg.role === 'user' ? (
              <div className="text-[13px] leading-relaxed whitespace-pre-wrap break-words rounded-[14px] border border-[var(--border)] bg-[var(--surface-2)] px-3.5 py-2.5 text-[var(--text)]">
                {msg.content}
              </div>
            ) : (
              <SafeMarkdownContent content={msg.content} />
            )}

            {msg.role === 'assistant' &&
              ((msg.tokensIn ?? 0) > 0 || (msg.tokensOut ?? 0) > 0 || (msg.estimatedCostUsd ?? 0) > 0) && (
                <div data-testid="message-usage" className="text-[11px] text-[var(--text-muted)] font-mono">
                  {(msg.tokensIn ?? 0) > 0 && <span>in {msg.tokensIn} tok</span>}
                  {(msg.tokensOut ?? 0) > 0 && <span>{(msg.tokensIn ?? 0) > 0 ? ' · ' : ''}out {msg.tokensOut} tok</span>}
                  {(msg.estimatedCostUsd ?? 0) > 0 && (
                    <span>{(msg.tokensIn ?? 0) > 0 || (msg.tokensOut ?? 0) > 0 ? ' · ' : ''}~${(msg.estimatedCostUsd as number).toFixed(4)}</span>
                  )}
                </div>
              )}

            {msg.versionId && (
              <div className="flex items-center gap-2 pt-0.5">
                <button
                  type="button"
                  onClick={() => onRestoreVersion(msg.versionId!)}
                  className="h-7 px-2.5 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface-2)] hover:border-[var(--text-muted)] text-[12px] text-[var(--text-muted)] hover:text-[var(--text)] inline-flex items-center gap-1 cursor-pointer"
                >
                  <History className="w-3 h-3" strokeWidth={1.5} />
                  <span>{t.restoreToVersion}</span>
                </button>
                <button
                  type="button"
                  onClick={() => onOpenDiff(msg.versionId!)}
                  className="h-7 px-2.5 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface-2)] hover:border-[var(--text-muted)] text-[12px] text-[var(--text-muted)] hover:text-[var(--text)] inline-flex items-center gap-1 cursor-pointer"
                >
                  <GitCompare className="w-3 h-3" strokeWidth={1.5} />
                  <span>Diff</span>
                </button>
              </div>
            )}
          </div>
        ))}

        {showContinue && (
          <div className="flex justify-start">
            <button
              type="button"
              onClick={() => onSend(locale === 'id' ? 'lanjutkan' : 'continue')}
              className="h-7 px-3 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[12px] font-medium text-white cursor-pointer"
            >
              {t.continueWork}
            </button>
          </div>
        )}

        {/* Honest post-turn Verification Gate status from server tool evidence */}
        {!streaming && lastVerificationGate && lastVerificationGate.status !== 'not_required' && (
          <div
            data-testid="verification-gate-banner"
            className={`rounded-[6px] border px-2.5 py-2 text-[12px] space-y-1 bg-[var(--surface-2)] ${
              lastVerificationGate.status === 'verified_pass'
                ? 'border-[var(--success)] text-[var(--success-text)]'
                : lastVerificationGate.status === 'verified_fail'
                  ? 'border-[var(--error)] text-[var(--error-text)]'
                  : 'border-[var(--warning)] text-[var(--warning-text)]'
            }`}
          >
            <div className="flex items-center gap-1.5 font-medium">
              {lastVerificationGate.status === 'verified_pass' ? (
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" strokeWidth={1.6} />
              ) : (
                <AlertCircle className="w-3.5 h-3.5 shrink-0" strokeWidth={1.6} />
              )}
              <span>
                {lastVerificationGate.status === 'verified_pass'
                  ? t.verificationGatePass
                  : lastVerificationGate.status === 'verified_fail'
                    ? t.verificationGateFail
                    : t.verificationGateNotVerified}
              </span>
            </div>
            {(lastVerificationGate.passedChecks.length > 0 || lastVerificationGate.failedChecks.length > 0) && (
              <div className="font-mono text-[11px] text-[var(--text-muted)] truncate">
                {[...lastVerificationGate.failedChecks, ...lastVerificationGate.passedChecks].join(' · ')}
              </div>
            )}
            {lastVerificationGate.stages && (
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] font-mono text-[var(--text-muted)] pt-0.5">
                {(
                  [
                    ['Code', lastVerificationGate.stages.codeWritten],
                    ['Build', lastVerificationGate.stages.compiled],
                    ['Tests', lastVerificationGate.stages.testsPassed],
                    ['Preview', lastVerificationGate.stages.previewRunning],
                    ['Runtime', lastVerificationGate.stages.runtimeVerified],
                  ] as const
                ).map(([label, ok]) => (
                  <span key={label} className={`inline-flex items-center gap-1 ${ok ? 'text-[var(--success-text)]' : 'text-[var(--text-muted)] opacity-60'}`}>
                    {ok ? <Check className="w-3 h-3 shrink-0" strokeWidth={2} aria-hidden="true" /> : <span aria-hidden="true">·</span>}
                    <span>{label}</span>
                  </span>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Background active agent state after reconnect/reload */}
        {!streaming && agentActive && (
          <div className="rounded-[10px] border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2 flex items-center justify-between gap-2 text-[12px] text-[var(--text-muted)]">
            <div className="flex items-center gap-2 min-w-0">
              <CarmenArcLoader label={t.statusRunningAria} />
              <span className="truncate carmen-status-shimmer font-medium">
                {locale === 'id'
                  ? 'Agen AI masih bekerja di latar belakang...'
                  : 'AI agent is still working in the background...'}
              </span>
            </div>
            <button
              type="button"
              onClick={onStop}
              className="h-7 px-2 rounded-[6px] border border-[var(--error)] text-[var(--error-text)] text-[11px] font-medium flex items-center gap-1 shrink-0 cursor-pointer"
            >
              <Square className="w-3 h-3 fill-current" />
              <span>{t.stop}</span>
            </button>
          </div>
        )}

        {/* Active streaming state */}
        {streaming && (
          <div className="space-y-2 border-t border-[var(--border)] pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-[var(--text-muted)]">
              <div className="flex items-center gap-2 min-w-0">
                <CarmenArcLoader label={t.statusRunningAria} />
                <ModelIdentityInline
                  identity={fallbackNotice ? undefined : activeModel?.identity}
                  provider={fallbackNotice ? fallbackNotice.toProvider : activeModel?.provider || 'custom'}
                  modelId={fallbackNotice ? fallbackNotice.toModel : activeModel?.id || 'Model'}
                  modelName={fallbackNotice ? fallbackNotice.toModel : activeModel?.name || 'Model'}
                  providerLabel={fallbackNotice ? undefined : activeModel?.providerLabel}
                  size={14}
                />
                {streamingTaskState !== 'idle' && (
                  <span className="font-mono text-[11px] font-medium carmen-status-shimmer shrink-0">
                    {streamingTaskState === 'planning'
                      ? t.agentStagePlanning
                      : streamingTaskState === 'executing'
                        ? t.agentStageExecuting
                        : streamingTaskState === 'verifying'
                          ? t.agentStageVerifying
                          : streamingTaskState === 'repairing'
                            ? t.agentStageRepairing
                            : streamingTaskState === 'completed'
                              ? t.agentStageCompleted
                              : streamingTaskState === 'failed'
                                ? t.agentStageFailed
                                : streamingTaskState === 'cancelled'
                                  ? t.agentStageCancelled
                                  : t.agentStageExecuting}
                  </span>
                )}
              </div>
            </div>
            {streamingStageTarget && (
              <div className="font-mono text-[11px] text-[var(--text-muted)] truncate">
                {streamingStageTarget}
              </div>
            )}
            {fallbackNotice && (
              <div className="rounded-[6px] border border-[var(--warning)] bg-[var(--surface-2)] px-2.5 py-1.5 text-[12px] text-[var(--warning-text)] flex items-start gap-2">
                <RefreshCw className="w-3.5 h-3.5 shrink-0 mt-0.5" strokeWidth={1.6} />
                <span className="flex flex-wrap items-center gap-1.5">
                  <span className="inline-flex items-center gap-1">
                    <ModelCreatorLogo provider={fallbackNotice.fromProvider} modelId={fallbackNotice.fromModel} size={13} />
                    <span className="font-mono text-[11px]">{fallbackNotice.fromModel}</span>
                  </span>
                  <span aria-hidden="true">→</span>
                  <span className="inline-flex items-center gap-1 font-medium">
                    <ModelCreatorLogo provider={fallbackNotice.toProvider} modelId={fallbackNotice.toModel} size={13} />
                    <span className="font-mono text-[11px]">{fallbackNotice.toModel}</span>
                  </span>
                  <span className="text-[var(--text-muted)]">({fallbackNotice.reason})</span>
                </span>
              </div>
            )}
            {streamingPlan && streamingPlan.steps.length > 0 && (
              <div className="rounded-[10px] border border-[var(--border)] bg-[var(--surface-2)] px-2.5 py-2 space-y-1.5">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--text)]">
                  <ListChecks className="w-3.5 h-3.5 text-[var(--accent-text)]" strokeWidth={1.6} />
                  <span>{t.executionPlan}</span>
                </div>
                <div className="space-y-1 max-h-48 overflow-y-auto pr-0.5">
                  {streamingPlan.steps.map((step) => (
                    <div key={step.id} className="flex items-center gap-2 text-[12px]">
                      {step.status === 'done' ? (
                        <CheckCircle2 className="w-3.5 h-3.5 text-[var(--success-text)] shrink-0" strokeWidth={1.6} />
                      ) : step.status === 'running' ? (
                        <CarmenArcLoader label={t.statusRunningAria} />
                      ) : step.status === 'failed' ? (
                        <AlertCircle className="w-3.5 h-3.5 text-[var(--error-text)] shrink-0" strokeWidth={1.6} />
                      ) : (
                        <span className="w-3.5 h-3.5 rounded-full border border-[var(--border-strong)] shrink-0 inline-block" />
                      )}
                      <span
                        className={
                          step.status === 'done'
                            ? 'text-[var(--text-muted)] line-through'
                            : step.status === 'running'
                              ? 'text-[var(--text)] font-medium'
                              : 'text-[var(--text-muted)]'
                        }
                      >
                        {step.title}
                      </span>
                    </div>
                  ))}
                </div>
                {streamingPlan.architecturalRisks && streamingPlan.architecturalRisks.length > 0 && (
                  <div className="pt-1.5 border-t border-[var(--border)] space-y-1">
                    {streamingPlan.architecturalRisks.slice(0, 3).map((risk, idx) => (
                      <div key={idx} className="text-[11px] text-[var(--warning-text)] flex items-start gap-1.5">
                        <span className="font-mono uppercase px-1 py-0.5 rounded border border-[var(--warning)] shrink-0">
                          {risk.area}
                        </span>
                        <span>{risk.detail}</span>
                      </div>
                    ))}
                  </div>
                )}
                {streamingPlan.ambiguities && streamingPlan.ambiguities.length > 0 && (
                  <div className="pt-1 border-t border-[var(--border)] text-[11px] text-[var(--text-muted)] space-y-0.5">
                    {streamingPlan.ambiguities.slice(0, 2).map((note, idx) => (
                      <div key={idx}>• {note}</div>
                    ))}
                  </div>
                )}
              </div>
            )}
            {streaming && (streamingSkillTrace.length > 0 || builtinOnlyTurnNotice) && (
              <div className="rounded-[6px] border border-[var(--border)] bg-[var(--surface-2)] px-2.5 py-2 space-y-1 text-[12px]">
                <div className="font-semibold text-[var(--text)]">{t.skillsActiveTraceTitle}</div>
                {streamingSkillTrace.length === 0 ? (
                  <div className="text-[var(--text-muted)]">{t.skillsBuiltinOnlyNotice}</div>
                ) : (
                  streamingSkillTrace.map((item) => (
                    <div key={item.skillName} className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <span className="font-mono font-medium text-[var(--text)]">/{item.skillName}</span>
                        <span className="text-[var(--text-muted)] ml-1.5">{item.reason}</span>
                        {item.missingPermissions && item.missingPermissions.length > 0 && (
                          <span className="text-[var(--error-text)] ml-1.5 font-mono text-[11px]">
                            [{item.missingPermissions.join(', ')}]
                          </span>
                        )}
                      </div>
                      <span
                        className={`shrink-0 font-mono text-[11px] ${
                          item.status === 'success'
                            ? 'text-[var(--success-text)]'
                            : item.status === 'denied'
                              ? 'text-[var(--error-text)]'
                              : item.status === 'fallback'
                                ? 'text-[var(--warning-text)]'
                                : 'text-[var(--accent-text)]'
                        }`}
                      >
                        {item.status === 'success'
                          ? t.skillsStatusSuccess
                          : item.status === 'fallback'
                            ? t.skillsStatusFallback
                            : item.status === 'denied'
                              ? t.skillsStatusDenied
                              : item.status === 'running'
                                ? t.skillsStatusRunning
                                : t.skillsStatusSelected}
                      </span>
                    </div>
                  ))
                )}
              </div>
            )}
            {streamWarning && (
              <div className="rounded-[6px] border border-[var(--warning)] bg-[var(--surface-2)] px-2.5 py-1.5 text-[12px] text-[var(--warning-text)]">
                {streamWarning}
              </div>
            )}
            {streamingActions.length > 0 && (
              <AgentStepsCard actions={streamingActions} locale={locale} isWorking />
            )}
            {streamingText && <SafeMarkdownContent content={streamingText} />}
          </div>
        )}

        {pendingApprovals.length > 0 && (
          <div className="space-y-2">
            {pendingApprovals.map((req) => {
              const busy = Boolean(resolvingApprovalIds[req.approvalId]);
              const riskLabel = (cat: PermissionRiskCategory): string => {
                if (cat === 'delete') return t.permissionRiskDelete;
                if (cat === 'outside_project') return t.permissionRiskOutside;
                if (cat === 'network') return t.permissionRiskNetwork;
                if (cat === 'git_push') return t.permissionRiskGitPush;
                return t.permissionRiskFreeCmd;
              };
              return (
                <div
                  key={req.approvalId}
                  role="alertdialog"
                  aria-label={t.permissionApprovalTitle}
                  className="rounded-[10px] border border-[var(--warning)] bg-[var(--warning-soft,var(--surface-2))] p-3 space-y-2 text-[12px]"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-1.5 font-semibold text-[var(--warning-text)]">
                      <ShieldAlert className="w-4 h-4 shrink-0" strokeWidth={1.6} />
                      <span>{t.permissionApprovalTitle}</span>
                    </div>
                    <span className="font-mono text-[11px] text-[var(--text-muted)] shrink-0">
                      {req.tool}
                    </span>
                  </div>
                  <p className="text-[12px] text-[var(--text)] leading-relaxed">{req.reason}</p>
                  {req.riskCategories.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {req.riskCategories.map((cat) => (
                        <span
                          key={cat}
                          className="px-1.5 py-0.5 rounded-[4px] border border-[var(--warning)] bg-[var(--surface)] text-[10px] font-medium text-[var(--warning-text)]"
                        >
                          {riskLabel(cat)}
                        </span>
                      ))}
                    </div>
                  )}
                  <pre className="rounded-[6px] border border-[var(--border)] bg-[var(--bg)] px-2.5 py-2 font-mono text-[11.5px] text-[var(--text)] whitespace-pre-wrap break-all max-h-36 overflow-auto">
                    {req.command || req.target}
                  </pre>
                  <div className="flex items-center justify-end gap-2 pt-0.5">
                    <button
                      type="button"
                      disabled={busy || !onRespondApproval}
                      onClick={() => onRespondApproval?.(req.approvalId, 'deny')}
                      className="h-7 px-3 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface)] hover:bg-[var(--surface-hover)] text-[var(--text)] text-[12px] font-medium cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      {t.permissionDeny}
                    </button>
                    <button
                      type="button"
                      disabled={busy || !onRespondApproval}
                      onClick={() => onRespondApproval?.(req.approvalId, 'allow')}
                      className="h-7 px-3 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white text-[12px] font-medium cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      {t.permissionAllow}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {streamError && (
          <div role="alert" className="rounded-[6px] border border-[var(--error)] bg-[var(--surface-2)] p-2.5 text-[12px] text-[var(--error-text)] space-y-2">
            <div className="flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" strokeWidth={1.5} />
              <span>{streamError}</span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {canRetry && onRetry && (
                <button
                  type="button"
                  onClick={onRetry}
                  className="h-7 px-2.5 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface)] text-[var(--text)] text-[12px] font-medium inline-flex items-center gap-1 cursor-pointer"
                >
                  <RefreshCw className="w-3 h-3" strokeWidth={1.5} />
                  <span>{t.retry}</span>
                </button>
              )}
              {(isAuthOrKeyError || !canRetry) && (
                <button
                  type="button"
                  onClick={onOpenSettings}
                  className="h-7 px-2.5 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface)] text-[var(--text)] text-[12px] font-medium cursor-pointer"
                >
                  {t.openSettingsProvider}
                </button>
              )}
            </div>
          </div>
        )}

        <div ref={bottomRef} />
      </div>

      {!isNearBottom && (
        <button
          type="button"
          onClick={scrollToBottom}
          aria-label={t.scrollToBottom}
          className="absolute right-3 bottom-3 z-10 h-7 px-2.5 rounded-[6px] border border-[var(--border-strong)] carmen-glass hover:bg-[var(--surface-hover)] text-[12px] font-medium text-[var(--text)] flex items-center gap-1 cursor-pointer"
          style={{ boxShadow: 'var(--shadow-float)' }}
        >
          <ArrowDown className="w-3.5 h-3.5" strokeWidth={1.5} />
          <span>{t.scrollToBottom}</span>
        </button>
      )}
      </div>

      {/* Bottom prompt box */}
      <div className="p-2.5 border-t border-[var(--border)] carmen-glass-bar space-y-1.5 shrink-0 relative">
        {!streaming && lastTurnSkillTrace.length > 0 && (
          <div className="rounded-[6px] border border-[var(--border)] carmen-glass-silver px-2.5 py-1.5 text-[11px] flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="font-medium text-[var(--text-muted)]">{t.skillsActiveTraceTitle}:</span>
            {lastTurnSkillTrace.map((item) => (
              <span
                key={item.skillName}
                className={`font-mono ${item.status === 'denied' ? 'text-[var(--error-text)]' : 'text-[var(--text)]'}`}
                title={item.reason}
              >
                /{item.skillName} ({item.status}
                {item.missingPermissions && item.missingPermissions.length > 0
                  ? `: ${item.missingPermissions.join(', ')}`
                  : ''}
                )
              </span>
            ))}
          </div>
        )}
        {slashSuggestions.length > 0 && !streaming && !agentActive && (
          <div
            role="listbox"
            aria-label={t.skillsSlashHint}
            className="absolute left-2.5 right-2.5 bottom-full mb-1 z-30 rounded-[var(--radius-md)] border border-[var(--border-strong)] carmen-glass p-1 divide-y divide-[var(--border)]"
            style={{ boxShadow: 'var(--shadow-float)' }}
          >
            {slashSuggestions.map((sk) => (
              <button
                key={sk.id}
                type="button"
                role="option"
                aria-selected={false}
                onClick={() => applySlashSuggestion(sk.slug)}
                className="w-full px-2.5 py-1.5 text-left hover:bg-[var(--surface-2)] rounded-[6px] flex items-center justify-between gap-2 cursor-pointer"
              >
                <div className="min-w-0">
                  <span className="font-mono text-[12px] font-semibold text-[var(--text)]">/{sk.slug}</span>
                  <span className="text-[12px] text-[var(--text-muted)] ml-2 truncate">{sk.description}</span>
                </div>
                <span className="text-[11px] font-mono text-[var(--text-muted)] shrink-0">{sk.category}</span>
              </button>
            ))}
          </div>
        )}
        {mode === 'discuss' && (
          <div className="text-[12px] text-[var(--text-muted)] px-0.5">{t.promptDiscussHint}</div>
        )}
        {attachedImage && (
          <div className="flex items-center justify-between gap-2 rounded-[6px] border border-[var(--border)] carmen-glass-silver px-2 py-1.5">
            <div className="flex items-center gap-2 min-w-0">
              <img
                src={attachedImage.previewUrl}
                alt={attachedImage.label || t.capturePreviewAttached}
                className="w-10 h-10 rounded-[4px] object-cover border border-[var(--border)] shrink-0 bg-[var(--bg)]"
              />
              <span className="text-[12px] text-[var(--text)] truncate">
                {attachedImage.label || t.capturePreviewAttached}
              </span>
            </div>
            {onClearAttachedImage && (
              <button
                type="button"
                onClick={onClearAttachedImage}
                aria-label={t.removeAttachedImage}
                title={t.removeAttachedImage}
                className="h-6 w-6 rounded-[4px] text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--surface)] flex items-center justify-center shrink-0 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" strokeWidth={1.6} />
              </button>
            )}
          </div>
        )}
        <div className="rounded-[16px] border border-[var(--border-strong)] carmen-glass-silver focus-within:ring-2 focus-within:ring-[var(--accent)] focus-within:border-[var(--accent)] px-1 pt-0.5">
          <label htmlFor="workspace-chat-input" className="sr-only">
            {t.promptForAiAria}
          </label>
          <textarea
            ref={textareaRef}
            id="workspace-chat-input"
            rows={2}
            readOnly={streaming || agentActive}
            value={inputValue}
            onChange={(e) => onInputChange(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault();
                submit();
              }
            }}
            placeholder={isMac ? t.promptChatMacPlaceholder : t.promptChatOtherPlaceholder}
            className="w-full resize-none bg-transparent px-2.5 pt-2 pb-1 text-[16px] sm:text-[13px] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none read-only:opacity-65"
          />
          <div className="flex items-center justify-between gap-2 px-2 pb-1.5">
            <div className="flex items-center gap-1.5 min-w-0 flex-1">
              <Wrench className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" strokeWidth={1.5} />
              <div className="min-w-0 flex-1 max-w-[230px]">
                <ModelSelect
                  ariaLabel={t.activeModelAria}
                  locale={locale}
                  models={models}
                  value={activeModel ? `${activeModel.providerKeyId}::${activeModel.id}` : ''}
                  onChange={onSelectModelKey}
                  placement="top"
                  compact
                  showTierFilter
                  popoverClassName="w-[min(340px,calc(100vw-24px))]"
                />
              </div>
              {activeModel && <TierBadge tier={activeModel.tier} locale={locale} note={activeModel.tierNote} />}
            </div>

            {streaming || agentActive ? (
              <button
                type="button"
                onClick={onStop}
                className="h-9 sm:h-7 px-2.5 rounded-[6px] border border-[var(--error)] text-[var(--error-text)] text-[12px] font-medium flex items-center gap-1 shrink-0 cursor-pointer"
              >
                <Square className="w-3 h-3 fill-current" />
                <span>{t.stop}</span>
              </button>
            ) : (
              <button
                type="button"
                disabled={!inputValue.trim() || models.length === 0}
                onClick={submit}
                aria-label={t.send}
                title={isMac ? 'Cmd+Enter' : 'Ctrl+Enter'}
                className="h-9 w-9 sm:h-7 sm:w-7 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white flex items-center justify-center disabled:opacity-40 disabled:cursor-not-allowed shrink-0 cursor-pointer"
              >
                <ArrowUp className="w-4 h-4" strokeWidth={1.5} />
              </button>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
