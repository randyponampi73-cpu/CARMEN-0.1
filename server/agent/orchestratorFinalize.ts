import crypto from 'node:crypto';
import type { ChatMessage, ProviderErrorCode, ToolActionEvent } from '../../src/types';
import { asyncDb } from '../db';
import { estimateModelCostUsd } from '../providers';
import { backendRuntimeManager } from '../runtime/backendRuntime';
import { inspectPreviewEntryHealth } from '../runtime/preview';
import { projectRuntime } from '../runtime/sandbox';
import { scrubSecrets } from '../security';
import { recordSkillExecutionResult, type SkillPreflightOutcome } from '../skills';
import { refreshProjectCodeIndexAsync } from './codeMemory';
import { NO_CHANGE_WARNING_TEXT } from './contextCompaction';
import type { AgentTaskState } from './orchestratorPolicy';
import { formatPlanMarkdown, type AgentExecutionPlan } from './planner';
import { buildDeterministicHandoff, setProjectHandoffAsync, type HandoffTurnStatus } from './projectMemory';
import type { RouteCandidate } from './router';
import { restoreWorkspaceSnapshotMapAsync } from './sessionState';
import { createVersionSnapshotIfChangedAsync, sanitizeToolEventsForStorage } from './versionSnapshots';

export interface FinalizeAgentTurnInput {
  projectId: string;
  effectiveUserId: string;
  prompt: string;
  mode: 'build' | 'discuss';
  isStillSessionOwner: () => boolean;
  filesMutated: boolean;
  hasSuccessfulWriteOrEdit: boolean;
  lastMutationEventIdx: number;
  toolEvents: ToolActionEvent[];
  verificationToolNames: Set<string>;
  turnCheckpoint: Record<string, string> | null;
  activeSecrets: Set<string>;
  activeRoute: RouteCandidate;
  executionPlan: AgentExecutionPlan;
  skillPreflight: SkillPreflightOutcome;
  skillTurnStartMs: number;
  fullAssistantText: string;
  aborted: boolean;
  loopBrokenReason: string | null;
  hitStepLimit: boolean;
  timedOut: boolean;
  lastStepTruncated: boolean;
  lastStreamError: { code: ProviderErrorCode; message: string } | null;
  tokensIn: number;
  tokensOut: number;
  totalCostUsd: number;
  modelCallCount: number;
  toolCallCount: number;
  readCacheHits: number;
  cacheReadTokensTotal: number;
  cacheCreationTokensTotal: number;
  setTaskState: (next: AgentTaskState, detail?: string) => void;
  emit: (event: string, payload: unknown) => void;
}

/**
 * Completes an agent turn after the model/tool loop exits: syncs runtime/index state,
 * computes honest post-mutation verification gates, applies opt-in rollback on failure,
 * persists assistant message, version snapshot, deterministic handoff, and skill metrics.
 */
export async function finalizeAgentTurnAsync(input: FinalizeAgentTurnInput): Promise<ChatMessage> {
  const {
    projectId,
    effectiveUserId,
    prompt,
    mode,
    isStillSessionOwner,
    filesMutated,
    hasSuccessfulWriteOrEdit,
    lastMutationEventIdx,
    toolEvents,
    verificationToolNames,
    turnCheckpoint,
    activeSecrets,
    activeRoute,
    executionPlan,
    skillPreflight,
    skillTurnStartMs,
    fullAssistantText,
    aborted,
    loopBrokenReason,
    hitStepLimit,
    timedOut,
    lastStepTruncated,
    lastStreamError,
    tokensIn,
    tokensOut,
    totalCostUsd,
    modelCallCount,
    toolCallCount,
    readCacheHits,
    cacheReadTokensTotal,
    cacheCreationTokensTotal,
    setTaskState,
    emit,
  } = input;

  if (filesMutated && isStillSessionOwner()) {
    backendRuntimeManager.stopBackend(projectId);
    projectRuntime.clearError(projectId);
    await projectRuntime.ensureReadyAsync(projectId);
    await refreshProjectCodeIndexAsync(projectId, Array.from(activeSecrets)).catch(() => {});
  }

  // Tool-Evidence Verification Gate: track latest post-mutation outcome per check so any failing check blocks verified_pass
  const postMutationVerifications = toolEvents
    .slice(Math.max(0, lastMutationEventIdx + 1))
    .filter((ev) => verificationToolNames.has(ev.tool));
  const latestCheckStatus = new Map<string, 'success' | 'error'>();
  for (const ev of postMutationVerifications) {
    if (ev.status === 'success' || ev.status === 'error') {
      latestCheckStatus.set(`${ev.tool}(${ev.target})`, ev.status);
    }
  }
  const passedChecks = Array.from(latestCheckStatus.entries())
    .filter(([, status]) => status === 'success')
    .map(([key]) => key);
  const failedChecks = Array.from(latestCheckStatus.entries())
    .filter(([, status]) => status === 'error')
    .map(([key]) => key);

  const verificationGateStatus: 'verified_pass' | 'verified_fail' | 'not_verified' | 'not_required' =
    mode !== 'build' || !filesMutated
      ? 'not_required'
      : failedChecks.length > 0
        ? 'verified_fail'
        : passedChecks.length > 0
          ? 'verified_pass'
          : 'not_verified';

  let rolledBackOnVerifyFail = false;
  if (
    verificationGateStatus === 'verified_fail' &&
    process.env.CARMEN_ROLLBACK_ON_VERIFY_FAIL === '1' &&
    turnCheckpoint &&
    isStillSessionOwner()
  ) {
    await restoreWorkspaceSnapshotMapAsync(projectId, turnCheckpoint);
    backendRuntimeManager.stopBackend(projectId);
    projectRuntime.clearError(projectId);
    await projectRuntime.ensureReadyAsync(projectId);
    await refreshProjectCodeIndexAsync(projectId, Array.from(activeSecrets)).catch(() => {});
    rolledBackOnVerifyFail = true;
    emit('status', {
      warning:
        'Verifikasi gagal dan CARMEN_ROLLBACK_ON_VERIFY_FAIL=1 aktif: workspace dipulihkan ke checkpoint pra-giliran.',
    });
  }

  const effectiveFilesMutated = filesMutated && !rolledBackOnVerifyFail;

  let previewRunning = false;
  if (effectiveFilesMutated && isStillSessionOwner()) {
    try {
      const entryHealth = await inspectPreviewEntryHealth(projectId);
      const hasBackend = await backendRuntimeManager.hasRunnableBackend(projectId);
      let backendHealthy = true;
      if (hasBackend) {
        const backendStatus = await backendRuntimeManager.checkHealth(projectId);
        backendHealthy = backendStatus.status === 'running' && backendStatus.healthy;
      }
      previewRunning = Boolean(entryHealth.ok && backendHealthy && !projectRuntime.getLastError(projectId));
    } catch {
      previewRunning = false;
    }
  }

  const compiledPassed = passedChecks.some((c) => c.startsWith('build_project('));
  const testsPassed = passedChecks.some((c) => c.startsWith('run_tests('));
  const runtimeVerified =
    verificationGateStatus === 'verified_pass' && !rolledBackOnVerifyFail && (previewRunning || testsPassed);

  emit('verification_gate', {
    status: verificationGateStatus,
    passedChecks,
    failedChecks,
    stages: {
      codeWritten: effectiveFilesMutated,
      compiled: compiledPassed,
      testsPassed,
      previewRunning,
      runtimeVerified,
      deployed: false,
    },
  });

  const assistantMessageId = `msg_${crypto.randomUUID().slice(0, 10)}`;
  let versionId: string | null = null;
  if (effectiveFilesMutated && isStillSessionOwner()) {
    const versionLabel = verificationGateStatus === 'verified_fail' ? `[VERIFY FAILED] ${prompt}` : prompt;
    versionId = await createVersionSnapshotIfChangedAsync(projectId, assistantMessageId, versionLabel);
    if (versionId) {
      emit('version', { versionId });
    }
  }

  let finalText = fullAssistantText.trim();
  if (!finalText) {
    if (aborted) {
      finalText = 'Generasi dihentikan oleh pengguna.';
    } else if (loopBrokenReason) {
      finalText = loopBrokenReason;
    } else if (timedOut && lastStreamError) {
      finalText = lastStreamError.message;
    } else if (lastStreamError) {
      finalText = lastStreamError.message;
    } else if (effectiveFilesMutated) {
      finalText = 'Perubahan file selesai diterapkan dan pratinjau telah diperbarui.';
    } else if (mode === 'build' && !hasSuccessfulWriteOrEdit) {
      finalText = NO_CHANGE_WARNING_TEXT;
      emit('status', { warning: NO_CHANGE_WARNING_TEXT });
    } else {
      finalText = 'Tidak ada respons teks dari model.';
    }
  } else if (loopBrokenReason && !finalText.includes(loopBrokenReason)) {
    finalText = `${finalText}\n\n${loopBrokenReason}`;
  }
  if (lastStreamError && !aborted && !finalText.includes(lastStreamError.message)) {
    finalText = `${finalText}\n\n${lastStreamError.message}`;
  }

  if (lastStepTruncated && !aborted && !lastStreamError) {
    const truncNote =
      'Peringatan: Respons terakhir model mencapai batas output token (terpotong). Periksa hasil atau kirim "lanjutkan" bila masih ada bagian yang belum lengkap.';
    emit('status', { warning: truncNote });
    if (!finalText.includes(truncNote)) {
      finalText = `${finalText}\n\n${truncNote}`;
    }
  }

  if (!aborted && !lastStreamError) {
    if (verificationGateStatus === 'verified_fail') {
      const failNote = rolledBackOnVerifyFail
        ? `[VERIFY FAILED — ROLLBACK DITERAPKAN]: Tool verifikasi gagal (${failedChecks.join(', ')}). Workspace dikembalikan ke checkpoint pra-giliran.`
        : `[VERIFY FAILED]: Tool verifikasi gagal setelah perubahan terakhir (${failedChecks.join(', ')}).`;
      if (!finalText.includes('[VERIFY FAILED')) {
        finalText = `${finalText}\n\n${failNote}`;
      }
    } else if (
      verificationGateStatus === 'not_verified' &&
      /\b(?:build\s+lulus|tests?\s+(?:passed|lulus)|semua\s+(?:test|uji|verifikasi)\s+lulus|verified\s+pass)\b/i.test(
        finalText
      )
    ) {
      finalText = `${finalText}\n\n[NOT VERIFIED: Belum ada eksekusi validate_project/build_project/run_tests yang lulus setelah mutasi file terakhir.]`;
    }
  }

  if (aborted) {
    setTaskState('cancelled');
  } else if (lastStreamError || loopBrokenReason || verificationGateStatus === 'verified_fail') {
    setTaskState('failed', lastStreamError?.message || loopBrokenReason || 'Verification failed');
  } else {
    setTaskState('completed');
  }

  const planText = executionPlan.requiresHeavyPlanning ? formatPlanMarkdown(executionPlan) : null;
  const secretListForScrub = Array.from(activeSecrets);
  const scrubbedFinalText = scrubSecrets(finalText, secretListForScrub);

  if (mode === 'build' && isStillSessionOwner()) {
    const handoffStatus: HandoffTurnStatus = aborted
      ? 'aborted'
      : lastStreamError
        ? 'error'
        : hitStepLimit
          ? 'step_limit'
          : loopBrokenReason
            ? 'loop_broken'
            : !filesMutated && !hasSuccessfulWriteOrEdit && finalText === NO_CHANGE_WARNING_TEXT
              ? 'no_change'
              : 'completed';

    const modifiedFiles = Array.from(
      new Set(
        toolEvents
          .filter(
            (e) =>
              e.status === 'success' &&
              (e.tool === 'write_file' || e.tool === 'edit_file' || e.tool === 'delete_file') &&
              e.target
          )
          .map((e) => String(e.target))
      )
    );
    const completedActions = toolEvents
      .filter((e) => e.status === 'success')
      .map((e) => `${e.tool}(${e.target})`);
    const failedActions = toolEvents
      .filter((e) => e.status === 'error')
      .map((e) => `${e.tool}(${e.target}): ${String(e.detail || '').slice(0, 80)}`);
    const remainingSteps = executionPlan.steps
      .filter((s) => s.status !== 'done')
      .map((s) => s.title);

    const handoffText = buildDeterministicHandoff({
      objective: executionPlan.objective,
      lastPrompt: prompt,
      provider: activeRoute.adapterConfig.provider,
      model: activeRoute.modelId,
      status: handoffStatus,
      completedActions,
      failedActions,
      modifiedFiles,
      remainingSteps,
      lastError: lastStreamError?.message || projectRuntime.getLastError(projectId),
      summaryNote: scrubbedFinalText.slice(0, 300),
    });
    await setProjectHandoffAsync(projectId, handoffText, secretListForScrub);
  }

  const estimatedCostUsd =
    totalCostUsd > 0
      ? totalCostUsd
      : estimateModelCostUsd(activeRoute.adapterConfig.provider, activeRoute.modelId, tokensIn, tokensOut);

  const persistedToolEvents = sanitizeToolEventsForStorage(toolEvents);

  await asyncDb.run(
    `INSERT INTO messages (id, project_id, role, content, mode, plan, tool_events_json, provider, model, tokens_in, tokens_out, estimated_cost_usd, version_id)
     VALUES (?, ?, 'assistant', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    assistantMessageId,
    projectId,
    scrubbedFinalText,
    mode,
    planText,
    JSON.stringify(persistedToolEvents),
    activeRoute.adapterConfig.provider,
    activeRoute.modelId,
    tokensIn || null,
    tokensOut || null,
    estimatedCostUsd > 0 ? estimatedCostUsd : null,
    versionId
  );

  const saved: ChatMessage = {
    id: assistantMessageId,
    projectId,
    role: 'assistant',
    content: scrubbedFinalText,
    mode,
    plan: planText,
    toolEvents: persistedToolEvents,
    provider: activeRoute.adapterConfig.provider,
    model: activeRoute.modelId,
    tokensIn: tokensIn || null,
    tokensOut: tokensOut || null,
    estimatedCostUsd: estimatedCostUsd > 0 ? estimatedCostUsd : null,
    versionId,
    createdAt: new Date().toISOString(),
  };

  if (skillPreflight.loadedSkills.length > 0) {
    const skillDurationMs = Date.now() - skillTurnStartMs;
    const toolsInvoked = Array.from(new Set(toolEvents.map((e) => e.tool)));
    const turnSucceeded =
      !aborted &&
      !lastStreamError &&
      !loopBrokenReason &&
      (mode === 'discuss' || hasSuccessfulWriteOrEdit || filesMutated || Boolean(scrubbedFinalText));
    const hadToolRecovery = toolEvents.some((e) => e.status === 'error') && turnSucceeded;

    for (const pkg of skillPreflight.loadedSkills) {
      const match = skillPreflight.selectedMatches.find((m) => m.skill.slug === pkg.slug);
      const status = turnSucceeded ? (hadToolRecovery ? 'fallback' : 'success') : 'failed';
      const reason = match?.reason || 'Skill dijalankan bersama CARMEN Agent Core.';
      const errSummary = !turnSucceeded
        ? lastStreamError?.message || loopBrokenReason || 'Giliran selesai tanpa mutasi/respons sukses.'
        : hadToolRecovery
          ? 'Sebagian langkah tool gagal lalu dipulihkan oleh kemampuan agen bawaan.'
          : null;

      emit('skill_execution', {
        skillId: pkg.id,
        skillName: pkg.slug,
        mode: skillPreflight.mode,
        status,
        reason,
        fallbackUsed: status === 'fallback' || status === 'failed',
        durationMs: skillDurationMs,
        toolsInvoked,
        errorSummary: errSummary,
      });

      await recordSkillExecutionResult({
        projectId,
        userId: effectiveUserId,
        attempt: {
          skillId: pkg.id,
          skillName: pkg.slug,
          mode: skillPreflight.mode,
          status,
          confidence: match?.confidence ?? 0.5,
          reason,
          fallbackUsed: status !== 'success',
          toolsInvoked,
          errorSummary: errSummary,
          durationMs: skillDurationMs,
        },
        activeSecrets: secretListForScrub,
      });
    }
  }

  const incomplete = Boolean(
    !aborted && (loopBrokenReason || lastStepTruncated || verificationGateStatus === 'verified_fail')
  );
  emit('done', {
    message: saved,
    filesMutated,
    usedProviderKeyId: activeRoute.adapterConfig.providerKeyId,
    incomplete,
    canContinue: incomplete && !lastStreamError,
    stopReason: aborted
      ? 'aborted'
      : lastStreamError
        ? 'error'
        : hitStepLimit
          ? 'step_limit'
          : loopBrokenReason
            ? 'loop_broken'
            : lastStepTruncated
              ? 'truncated'
              : verificationGateStatus === 'verified_fail'
                ? 'verify_failed'
                : 'completed',
    usageSummary: {
      tokensIn,
      tokensOut,
      estimatedCostUsd,
      modelCalls: modelCallCount,
      toolCalls: toolCallCount,
      readCacheHits,
      cacheReadTokens: cacheReadTokensTotal,
      cacheCreationTokens: cacheCreationTokensTotal,
    },
  });

  return saved;
}
