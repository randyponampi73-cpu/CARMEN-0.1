import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ChatMessage, ProjectType, ProviderErrorCode, ProviderType, ToolActionEvent } from '../../src/types';
import { asyncDb } from '../db';
import {
  estimateModelCostUsd,
  getProviderAdapter,
  getSecretsToScrub,
  type AdapterMessage,
  type ProviderAdapterConfig,
} from '../providers';
import { backendRuntimeManager } from '../runtime/backendRuntime';
import { inspectPreviewEntryHealth } from '../runtime/preview';
import { getWorkspacePaths, inspectMissingDependencies, projectRuntime } from '../runtime/sandbox';
import { scrubSecrets } from '../security';
import {
  classifyInfrastructureError,
  isFixWithAiPrompt,
  stripFixWithAiPrefix,
} from '../../shared/infraErrors';
import {
  getEngineeringMemoryAsync,
  refreshProjectCodeIndexAsync,
  retrieveIntelligentContext,
} from './codeMemory';
import { buildAgentSystemPrompt, parseStructuredActions } from './parser';
import { advancePlanForTool, buildExecutionPlan, formatPlanMarkdown, type AgentExecutionPlan } from './planner';
import {
  buildDeterministicHandoff,
  getProjectHandoffAsync,
  getProjectMemoryAsync,
  setProjectHandoffAsync,
  type HandoffTurnStatus,
} from './projectMemory';
import type { RoleExecutionGuardContext } from './roles';
import {
  buildOrderedFallbackChain,
  makeCredentialFingerprint,
  providerHealthMonitor,
  selectNextFallbackRoute,
  type ProviderHealthMonitor,
  type RouteCandidate,
} from './router';
import { diagnoseFailure, formatDiagnosisForPrompt } from './selfHealing';
import { isParallelReadOnlyTool } from './toolRegistry';
import { createWebCallBudget, DEFAULT_MAX_WEB_CALLS_PER_RUN } from './webTools';
import {
  prepareSkillsForAgentTurn,
  recordSkillExecutionResult,
  type SkillInvocationMode,
  type SkillPackageRecord,
  type SkillPermission,
  type SkillPreflightOutcome,
} from '../skills';
import {
  AGENT_TOOLS,
  classifyAgentToolError,
  MAX_IDENTICAL_FAILING_CALLS,
  MAX_TOOL_ARGS_TRUNCATED_RETRIES,
  resolveProviderAgentPolicy,
  type AgentErrorClass,
  type AgentTaskState,
} from './orchestratorPolicy';
import {
  activeSessions,
  captureWorkspaceSnapshotMapAsync,
  preTurnCheckpoints,
  restoreWorkspaceSnapshotMapAsync,
  setPreTurnCheckpoint,
  stopAgentSession,
  type PreTurnCheckpointEntry,
} from './sessionState';
import {
  createVersionSnapshotIfChangedAsync,
  sanitizeToolEventsForStorage,
} from './versionSnapshots';
import {
  compactLoopMessages,
  estimateMessagesChars,
  getRecentHistoryForPromptAsync,
  NO_CHANGE_WARNING_TEXT,
  NO_WRITE_RETRY_PROMPT,
  normalizeMessagesForRoute,
  optimizeLoopMessagesForTokens,
  StructuredActionStreamFilter,
} from './contextCompaction';
import { executeTool, userPromptRequestsFullRewrite } from './toolExecutor';

// Backward-compatible re-exports preserving the public orchestrator module contract
export * from './orchestratorPolicy';
export {
  captureWorkspaceSnapshotMapAsync,
  clearProjectCheckpoint,
  getActiveSessionCount,
  getActiveSessionId,
  hasActiveSession,
  restoreWorkspaceSnapshotMapAsync,
  stopAgentSession,
  stopAllAgentSessions,
} from './sessionState';
export * from './versionSnapshots';
export {
  compactLoopMessages,
  estimateMessagesChars,
  getRecentHistoryForPromptAsync,
  NO_CHANGE_WARNING_TEXT,
  NO_WRITE_RETRY_PROMPT,
  normalizeMessagesForRoute,
  optimizeLoopMessagesForTokens,
  truncateSafeForPrompt,
} from './contextCompaction';
export * from './toolExecutor';

export interface RunAgentTurnParams {
  projectId: string;
  userId?: string;
  prompt: string;
  mode: 'build' | 'discuss';
  imageBase64?: string;
  imageMimeType?: string;
  adapterConfig: ProviderAdapterConfig;
  modelId: string;
  fallbackCandidates?: RouteCandidate[];
  sessionId?: string;
  maxSteps?: number;
  maxTurnTokens?: number;
  maxTurnDurationMs?: number;
  autoVerifyAfterMutation?: boolean;
  requestTimeoutMs?: number;
  skillMode?: SkillInvocationMode;
  requestedSkillNames?: string[];
  disableAllSkills?: boolean;
  approvedSkillPermissions?: Record<string, SkillPermission[]>;
  forceEmptySkills?: boolean;
  loadSkillOverride?: (slug: string) => Promise<SkillPackageRecord | null>;
  skillPreflightOverride?: () => Promise<SkillPreflightOutcome>;
  adapterOverride?: ReturnType<typeof getProviderAdapter>;
  adapterResolver?: (provider: ProviderAdapterConfig['provider']) => ReturnType<typeof getProviderAdapter>;
  healthMonitor?: ProviderHealthMonitor;
  signal?: AbortSignal;
  roleContext?: RoleExecutionGuardContext;
  emit: (event: string, payload: unknown) => void;
}

/**
 * Builds the budgeted Project Intelligence context appendix for the orchestrator prompt.
 * Automatically attempts a bounded incremental AST index refresh when cold, and falls back
 * gracefully to existing memory or empty context if indexing fails, cancels, or times out.
 */
export async function buildOrchestratorContextAppendixAsync(params: {
  projectId: string;
  query: string;
  targetFiles?: string[];
  errorOutput?: string | null;
  fileCountHint?: number;
  activeSecrets?: string[];
  maxChars?: number;
  signal?: AbortSignal;
  cachedMemory?: Awaited<ReturnType<typeof getEngineeringMemoryAsync>> | null;
}): Promise<{
  appendix: string;
  usedFallback: boolean;
  selectedFiles: string[];
  impactedPackages: string[];
  relatedTestFiles: string[];
  estimatedTokens: number;
  memory: Awaited<ReturnType<typeof getEngineeringMemoryAsync>>;
}> {
  const {
    projectId,
    query,
    targetFiles = [],
    errorOutput = null,
    fileCountHint = 0,
    activeSecrets = [],
    maxChars = 2400,
    signal,
    cachedMemory,
  } = params;

  let engMemory = cachedMemory ?? (await getEngineeringMemoryAsync(projectId));
  let usedFallback = false;

  if (engMemory.codeIndex.fileCount === 0 && fileCountHint > 0) {
    try {
      const refreshed = await refreshProjectCodeIndexAsync(projectId, activeSecrets, {
        signal,
        timeoutMs: 3000,
        preferredPaths: targetFiles,
      });
      engMemory = { ...engMemory, codeIndex: refreshed };
    } catch {
      usedFallback = true;
    }
  }

  if (
    engMemory.codeIndex.fileCount === 0 &&
    engMemory.decisions.length === 0 &&
    engMemory.errorFixes.length === 0
  ) {
    return {
      appendix: '',
      usedFallback: usedFallback || fileCountHint > 0,
      selectedFiles: [],
      impactedPackages: [],
      relatedTestFiles: [],
      estimatedTokens: 0,
      memory: engMemory,
    };
  }

  const retrieved = retrieveIntelligentContext(engMemory, {
    query,
    targetFiles,
    errorOutput,
    activeSecrets,
    maxChars,
    budget: {
      maxFiles: 10,
      maxSymbols: 36,
      maxTokensEstimated: Math.ceil(maxChars / 4),
      maxChars,
      maxDependencyDepth: 2,
    },
  });

  return {
    appendix: retrieved.text,
    usedFallback,
    selectedFiles: retrieved.selectedFiles.map((f) => f.file),
    impactedPackages: retrieved.impactedPackages,
    relatedTestFiles: retrieved.relatedTestFiles,
    estimatedTokens: retrieved.estimatedTokens,
    memory: engMemory,
  };
}

export async function runAgentTurn(params: RunAgentTurnParams): Promise<ChatMessage> {
  const {
    projectId,
    userId,
    prompt,
    mode,
    imageBase64,
    imageMimeType,
    adapterConfig,
    modelId,
    fallbackCandidates = [],
    sessionId = `sess_${crypto.randomUUID().slice(0, 12)}`,
    maxSteps: explicitMaxSteps,
    maxTurnTokens: explicitMaxTurnTokens,
    maxTurnDurationMs: explicitMaxTurnDurationMs,
    autoVerifyAfterMutation = true,
    requestTimeoutMs: explicitRequestTimeoutMs,
    skillMode = 'auto',
    requestedSkillNames,
    disableAllSkills = false,
    approvedSkillPermissions,
    forceEmptySkills = false,
    loadSkillOverride,
    skillPreflightOverride,
    adapterOverride,
    adapterResolver,
    healthMonitor = providerHealthMonitor,
    signal: externalSignal,
    roleContext,
    emit,
  } = params;

  const explicitPolicyOverrides = {
    ...(explicitMaxSteps !== undefined ? { maxSteps: explicitMaxSteps } : {}),
    ...(explicitMaxTurnTokens !== undefined ? { maxTurnTokens: explicitMaxTurnTokens } : {}),
    ...(explicitMaxTurnDurationMs !== undefined ? { maxTurnDurationMs: explicitMaxTurnDurationMs } : {}),
    ...(explicitRequestTimeoutMs !== undefined ? { requestTimeoutMs: explicitRequestTimeoutMs } : {}),
  };

  const project = await asyncDb.get<{ id: string; user_id: string; name: string; type: ProjectType; stack: string; rules: string }>(
    'SELECT id, user_id, name, type, stack, rules FROM projects WHERE id = ?',
    projectId
  );

  if (!project) {
    throw new Error('Proyek tidak ditemukan.');
  }
  if (userId && userId !== project.user_id) {
    throw new Error('Akses ditolak: pengguna tidak memiliki proyek ini.');
  }
  const effectiveUserId = userId || project.user_id;

  // Persist user message immediately
  const userMessageId = `msg_${crypto.randomUUID().slice(0, 10)}`;
  await asyncDb.run(
    `INSERT INTO messages (id, project_id, role, content, mode) VALUES (?, ?, 'user', ?, ?)`,
    userMessageId,
    projectId,
    prompt,
    mode
  );

  // Fase 1 Poin 5: Never spend AI tokens or mutate project code for sandbox/Docker/network/disk infrastructure errors
  // or for an imported project whose dependencies have not yet been installed.
  if (isFixWithAiPrompt(prompt)) {
    const errorPayload = stripFixWithAiPrefix(prompt);
    const infraClass = classifyInfrastructureError(errorPayload);
    let blockReason: string | null = null;
    if (infraClass.isInfrastructure) {
      blockReason =
        `[ERROR INFRASTRUKTUR: ${infraClass.code}] ${infraClass.userMessageId}\n\n` +
        `Kode proyek tidak diubah karena kegagalan berasal dari infrastruktur sandbox, bukan bug pada source code.`;
    } else {
      const isImportedProject =
        project.stack === 'Imported ZIP Project' ||
        project.stack === 'Imported GitHub Repository' ||
        Boolean(
          await asyncDb.get<{ project_id: string }>(
            'SELECT project_id FROM project_git_remotes WHERE project_id = ?',
            projectId
          )
        );
      if (isImportedProject) {
        const priorAssistantCount = await asyncDb.get<{ c: number | string }>(
          `SELECT COUNT(*) as c FROM messages WHERE project_id = ? AND role = 'assistant'`,
          projectId
        );
        const isUntouchedImport = Number(priorAssistantCount?.c ?? 0) === 0;
        const looksLikeMissingInstall =
          /\b(?:vite|tsc|tsx|next|nuxt|esbuild):\s*not found\b|exit\s+127|DEP_INSTALL_FAILED|Paket belum terpasang|Instalasi dependensi/i.test(
            errorPayload
          );
        if (isUntouchedImport && looksLikeMissingInstall) {
          const wsDir = getWorkspacePaths(projectId).workspaceDir;
          const depCheck = inspectMissingDependencies(wsDir);
          const missingAny =
            depCheck.missingPackages.length > 0
              ? depCheck.missingPackages
              : depCheck.allPackages.length > 0 && !fs.existsSync(path.join(wsDir, 'node_modules'))
                ? depCheck.allPackages
                : [];
          if (depCheck.hasPackageJson && missingAny.length > 0) {
            blockReason =
              `Proyek ini merupakan hasil impor yang dependensinya belum terpasang (${missingAny.slice(0, 6).join(', ')}` +
              `${missingAny.length > 6 ? `, +${missingAny.length - 6} lainnya` : ''}).\n\n` +
              `Auto-fix AI tidak dijalankan sebelum \`npm install\` + \`npm run build\` selesai tanpa kendala infrastruktur. ` +
              `Jalankan instalasi paket di tab Terminal lalu coba build kembali.`;
          }
        }
      }
    }

    if (blockReason) {
      const assistantMessageId = `msg_${crypto.randomUUID().slice(0, 10)}`;
      const createdAt = new Date().toISOString();
      await asyncDb.run(
        `INSERT INTO messages (id, project_id, role, content, mode, provider, model, tokens_in, tokens_out, estimated_cost_usd)
         VALUES (?, ?, 'assistant', ?, ?, ?, ?, 0, 0, 0)`,
        assistantMessageId,
        projectId,
        blockReason,
        mode,
        adapterConfig.provider,
        modelId
      );
      emit('status', { warning: blockReason.split('\n')[0] });
      emit('text_delta', { text: blockReason });
      const msg: ChatMessage = {
        id: assistantMessageId,
        projectId,
        role: 'assistant',
        content: blockReason,
        mode,
        plan: null,
        toolEvents: [],
        provider: adapterConfig.provider,
        model: modelId,
        tokensIn: 0,
        tokensOut: 0,
        estimatedCostUsd: 0,
        versionId: null,
        createdAt,
      };
      emit('done', { message: msg });
      return msg;
    }
  }

  // Race-free atomic session registration: abort any previous session, claim the slot immediately,
  // then await teardown of the previous session before touching project workspace state.
  const previousSession = activeSessions.get(projectId);
  stopAgentSession(projectId);
  const turnStartedAtMs = Date.now();
  const abortController = new AbortController();
  let resolveSettled!: () => void;
  const settled = new Promise<void>((r) => {
    resolveSettled = r;
  });
  const onExternalAbort = () => {
    if (!abortController.signal.aborted) {
      abortController.abort(externalSignal?.reason || new Error('Sesi agen dibatalkan.'));
    }
  };
  if (externalSignal?.aborted) {
    onExternalAbort();
  } else if (externalSignal) {
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  activeSessions.set(projectId, {
    sessionId,
    controller: abortController,
    startedAt: turnStartedAtMs,
    settled,
  });
  if (previousSession) {
    await Promise.race([previousSession.settled, new Promise<void>((r) => setTimeout(r, 1500))]);
  }

  // Capture pre-turn workspace checkpoint for safe rollback in build mode (bounded LRU + TTL)
  let turnCheckpointEntry: PreTurnCheckpointEntry | null = null;
  let turnCheckpoint: Record<string, string> | null = null;

  try {
    if (mode === 'build') {
      turnCheckpoint = await captureWorkspaceSnapshotMapAsync(projectId);
      turnCheckpointEntry = setPreTurnCheckpoint(projectId, turnCheckpoint);
    }

  const fileRows = await asyncDb.all<{ path: string; content: string }>(
    'SELECT path, content FROM project_files WHERE project_id = ? ORDER BY path',
    projectId
  );
  const initialFilePaths = fileRows.map((f) => f.path);
  const indexContent = fileRows.find((f) => f.path === 'index.html')?.content || '';
  const isBlankStarter = !indexContent || indexContent.includes('<!-- carmen:blank-starter -->');
  const initialRuntimeError = projectRuntime.getLastError(projectId);
  const initialHandoff = await getProjectHandoffAsync(projectId);

  // Optional Dynamic Skill Intelligence Layer: discovery -> on-demand activation -> permission check -> composition.
  // Built-in Agent Core MUST proceed cleanly even if the skill system has 0 skills, is disabled, or throws.
  const skillTurnStartMs = Date.now();
  let skillPreflight: SkillPreflightOutcome;
  try {
    skillPreflight = skillPreflightOverride
      ? await skillPreflightOverride()
      : await prepareSkillsForAgentTurn({
          ctx: {
            prompt,
            mode,
            projectId,
            userId: effectiveUserId,
            projectType: project.type,
            stack: project.stack,
            existingFiles: initialFilePaths,
            lastError: initialRuntimeError,
            skillMode,
            requestedSkillNames,
            disableAllSkills,
          },
          forceEmptySkills,
          approvedPermissionsOverride: approvedSkillPermissions,
          loadSkillOverride,
        });
  } catch (skillErr) {
    const errMsg = skillErr instanceof Error ? skillErr.message : String(skillErr);
    skillPreflight = {
      skillSystemAvailable: false,
      mode: skillMode,
      disabled: disableAllSkills,
      discoveredCount: 0,
      selectedMatches: [],
      loadedSkills: [],
      composition: { steps: [], skippedConflicts: [], missingDependencies: [], hasCycle: false },
      deniedSkills: [],
      loadFailures: [{ skillName: 'skill-system', error: errMsg }],
      promptInstructions: '',
      warnings: [`Sistem Skill mengalami gangguan (${errMsg}); melanjutkan dengan Agent Core bawaan.`],
    };
  }

  const activeSkillSlugs = skillPreflight.loadedSkills.map((s) => s.slug);

  emit('skill_discovery', {
    available: skillPreflight.skillSystemAvailable,
    disabled: skillPreflight.disabled,
    mode: skillPreflight.mode,
    discoveredCount: skillPreflight.discoveredCount,
    selectedCount: skillPreflight.loadedSkills.length,
    warnings: skillPreflight.warnings,
  });

  for (const match of skillPreflight.selectedMatches) {
    if (!activeSkillSlugs.includes(match.skill.slug)) continue;
    emit('skill_selected', {
      skillId: match.skill.id,
      skillName: match.skill.slug,
      category: match.skill.category,
      confidence: match.confidence,
      reason: match.reason,
      explicit: match.explicit,
    });
    emit('skill_execution', {
      skillId: match.skill.id,
      skillName: match.skill.slug,
      mode: skillPreflight.mode,
      status: 'running',
      reason: match.reason,
      fallbackUsed: false,
    });
  }

  for (const denied of skillPreflight.deniedSkills) {
    emit('skill_permission_required', denied);
    emit('skill_execution', {
      skillName: denied.skillName,
      mode: skillPreflight.mode,
      status: 'denied',
      reason: denied.reason,
      fallbackUsed: true,
      missingPermissions: denied.missingPermissions,
    });
    await recordSkillExecutionResult({
      projectId,
      userId: effectiveUserId,
      attempt: {
        skillId: '',
        skillName: denied.skillName,
        mode: skillPreflight.mode,
        status: 'denied',
        confidence: 0,
        reason: denied.reason,
        fallbackUsed: true,
        toolsInvoked: [],
        errorSummary: denied.reason,
        durationMs: 0,
        missingPermissions: denied.missingPermissions,
      },
    });
  }

  for (const failure of skillPreflight.loadFailures) {
    emit('skill_execution', {
      skillName: failure.skillName,
      mode: skillPreflight.mode,
      status: 'fallback',
      reason: failure.error,
      fallbackUsed: true,
    });
    await recordSkillExecutionResult({
      projectId,
      userId: effectiveUserId,
      attempt: {
        skillId: '',
        skillName: failure.skillName,
        mode: skillPreflight.mode,
        status: 'fallback',
        confidence: 0,
        reason: 'Skill gagal dimuat; beralih aman ke kemampuan bawaan CARMEN.',
        fallbackUsed: true,
        toolsInvoked: [],
        errorSummary: failure.error,
        durationMs: 0,
      },
    });
  }

  // Structured intent classification & execution planning (with continuation handoff inheritance)
  let executionPlan: AgentExecutionPlan = buildExecutionPlan({
    prompt,
    mode,
    projectType: project.type,
    existingFiles: initialFilePaths,
    lastError: initialRuntimeError,
    isBlankStarter,
    projectHandoff: initialHandoff,
  });
  if (activeSkillSlugs.length > 0) {
    executionPlan = { ...executionPlan, activeSkills: activeSkillSlugs };
  }

  const resolveAdapter = (provider: ProviderAdapterConfig['provider']) => {
    if (adapterResolver) return adapterResolver(provider);
    if (adapterOverride) return adapterOverride;
    return getProviderAdapter(provider);
  };

  // Enrich fallback candidates with real adapter capabilities (supportsTools / maxContext)
  const enrichedFallbackCandidates: RouteCandidate[] = fallbackCandidates.map((cand) => {
    const adp = resolveAdapter(cand.adapterConfig.provider);
    const caps = adp.capabilities(cand.modelId, cand.adapterConfig);
    return {
      ...cand,
      supportsTools: cand.supportsTools ?? caps.toolCalling !== 'no',
      maxContext: cand.maxContext ?? caps.maxContext,
    };
  });

  // Build ordered intelligent routing & fallback chain
  const primaryAdapter = resolveAdapter(adapterConfig.provider);
  const primaryCaps = primaryAdapter.capabilities(modelId, adapterConfig);
  const primaryCandidate: RouteCandidate = {
    adapterConfig,
    modelId,
    priority: 100,
    supportsTools: primaryCaps.toolCalling !== 'no',
    maxContext: primaryCaps.maxContext,
  };
  const orderedChain = buildOrderedFallbackChain({
    primary: primaryCandidate,
    candidates: enrichedFallbackCandidates,
    complexity: executionPlan.complexity,
    requireTools: mode === 'build',
    health: healthMonitor,
  });

  let activeRoute: RouteCandidate = orderedChain[0] ?? primaryCandidate;
  const getActivePolicy = () =>
    resolveProviderAgentPolicy(activeRoute.adapterConfig.provider, explicitPolicyOverrides);
  const attemptedRoutes = new Set<string>([`${activeRoute.adapterConfig.providerKeyId}::${activeRoute.modelId}`]);
  const activeSecrets = new Set<string>([
    ...getSecretsToScrub(adapterConfig),
    ...enrichedFallbackCandidates.flatMap((c) => getSecretsToScrub(c.adapterConfig)),
  ]);
  const forcedStructuredRoutes = new Set<string>();
  const compactedRoutes = new Set<string>();
  let cachedEngMemory: Awaited<ReturnType<typeof getEngineeringMemoryAsync>> | null = null;
  let cachedEngMemoryMutationIdx = -2;
  let cachedSystemPromptSig = '';
  let cachedSystemPromptResult: {
    systemPrompt: string;
    useStructuredFallback: boolean;
    toolCallingCapability: 'yes' | 'no' | 'unknown';
    maxContext: number | 'unknown';
  } | null = null;

  const getActiveSystemPrompt = async (route: RouteCandidate): Promise<{
    systemPrompt: string;
    useStructuredFallback: boolean;
    toolCallingCapability: 'yes' | 'no' | 'unknown';
    maxContext: number | 'unknown';
  }> => {
    const adp = resolveAdapter(route.adapterConfig.provider);
    const routePolicy = resolveProviderAgentPolicy(route.adapterConfig.provider, explicitPolicyOverrides);
    const caps = adp.capabilities(route.modelId, route.adapterConfig);
    const effectiveToolCalling: 'yes' | 'no' | 'unknown' =
      route.supportsTools === false
        ? 'no'
        : route.supportsTools === true && caps.toolCalling === 'no'
          ? 'yes'
          : caps.toolCalling;
    const effectiveMaxContext: number | 'unknown' =
      typeof route.maxContext === 'number' && route.maxContext > 0 ? route.maxContext : caps.maxContext;
    const routeKey = `${route.adapterConfig.providerKeyId}::${route.modelId}`;
    const useStructuredFallback =
      mode === 'build' && (effectiveToolCalling === 'no' || forcedStructuredRoutes.has(routeKey));
    const currentLastError = projectRuntime.getLastError(projectId);
    const planStepsSig = executionPlan.requiresHeavyPlanning
      ? executionPlan.steps.map((s) => `${s.id}:${s.status}`).join('|')
      : '';
    const promptCacheSig = `${routeKey}::${effectiveToolCalling}::${effectiveMaxContext}::${useStructuredFallback ? 1 : 0}::${lastMutationEventIdx}::${currentLastError || ''}::${planStepsSig}`;
    if (cachedSystemPromptResult && cachedSystemPromptSig === promptCacheSig) {
      return cachedSystemPromptResult;
    }
    const currentFilePaths = (
      await asyncDb.all<{ path: string }>('SELECT path FROM project_files WHERE project_id = ? ORDER BY path', projectId)
    ).map((r) => r.path);
    const basePrompt = buildAgentSystemPrompt({
      projectName: project.name,
      projectType: project.type,
      stack: project.stack,
      filePaths: currentFilePaths,
      rules: project.rules || '',
      lastError: currentLastError,
      mode,
      useStructuredFallback,
      projectMemory: await getProjectMemoryAsync(projectId),
      projectHandoff: await getProjectHandoffAsync(projectId),
      skillInstructions: skillPreflight.promptInstructions,
      maxAutoFixCycles: Number.isFinite(routePolicy.maxAutoFixCycles) ? routePolicy.maxAutoFixCycles : undefined,
    });
    const memoryIsFresh = cachedEngMemory !== null && cachedEngMemoryMutationIdx === lastMutationEventIdx;
    const contextResult = await buildOrchestratorContextAppendixAsync({
      projectId,
      query: `${prompt} ${executionPlan.objective}`,
      targetFiles: executionPlan.relevantFiles,
      errorOutput: currentLastError,
      fileCountHint: currentFilePaths.length,
      activeSecrets: Array.from(activeSecrets),
      maxChars: routePolicy.contextAppendixMaxChars,
      signal: abortController.signal,
      cachedMemory: memoryIsFresh ? cachedEngMemory : null,
    });
    cachedEngMemory = contextResult.memory;
    cachedEngMemoryMutationIdx = lastMutationEventIdx;
    const memoryAppendix = contextResult.appendix ? `\n\n${contextResult.appendix}` : '';
    const planAppendix = executionPlan.requiresHeavyPlanning
      ? `\n\nRencana Eksekusi Terstruktur:\n${formatPlanMarkdown(executionPlan)}`
      : '';
    cachedSystemPromptSig = promptCacheSig;
    cachedSystemPromptResult = {
      systemPrompt: `${basePrompt}${memoryAppendix}${planAppendix}`,
      useStructuredFallback,
      toolCallingCapability: effectiveToolCalling,
      maxContext: effectiveMaxContext,
    };
    return cachedSystemPromptResult;
  };

  // Load LATEST messages in chronological order without duplicating the new user message
  const initialPolicy = getActivePolicy();
  let loopMessages: AdapterMessage[] = await getRecentHistoryForPromptAsync(
    projectId,
    userMessageId,
    initialPolicy.historyLimit,
    initialPolicy.historyMaxCharsPerMessage
  );
  loopMessages.push({
    role: 'user',
    content: prompt,
    imageBase64,
    imageMimeType,
  });

  const toolEvents: ToolActionEvent[] = [];
  let fullAssistantText = '';
  let tokensIn = 0;
  let tokensOut = 0;
  let filesMutated = false;
  let hasSuccessfulWriteOrEdit = false;
  let retriedNoWrite = false;
  let timedOut = false;
  let lastStreamError: { code: ProviderErrorCode; message: string } | null = null;
  let stepCount = 0;
  let failedVerificationCycles = 0;
  let toolArgsTruncatedRetries = 0;
  const failedCallCounts = new Map<string, number>();
  let loopBrokenReason: string | null = null;
  let lastStepHadToolCalls = false;
  let lastStepRequestedRetry = false;
  let truncationContinuations = 0;
  let lastStepTruncated = false;
  let lastMutationEventIdx = -1;
  let taskState: AgentTaskState = 'idle';
  let totalCostUsd = 0;
  let cacheReadTokensTotal = 0;
  let cacheCreationTokensTotal = 0;
  let modelCallCount = 0;
  let toolCallCount = 0;
  let currentStateWebCalls = 0;
  let readCacheHits = 0;
  // Per-turn read cache for pure read-only workspace tools. A hit is only honoured while no mutation happened
  // since the cached call and the earlier result is still recent in the loop context.
  const READ_CACHEABLE_TOOLS = new Set(['read_file', 'list_files', 'search_files', 'inspect_dependencies']);
  const READ_CACHE_MAX_STEP_DISTANCE = 3;
  const readCache = new Map<string, { step: number; mutationIdx: number }>();
  const repeatedReadCounts = new Map<string, number>();
  const recentToolActionWindow: string[] = [];
  let consecutiveStagnantTruncations = 0;

  const setTaskState = (next: AgentTaskState, detail?: string) => {
    if (taskState === next && !detail) return;
    taskState = next;
    emit('task_state', {
      state: next,
      sessionId,
      stepCount,
      ...(detail ? { detail } : {}),
      timestamp: Date.now(),
    });
  };

  setTaskState('planning');

  emit('plan', {
    intent: executionPlan.intent,
    complexity: executionPlan.complexity,
    objective: executionPlan.objective,
    requiresHeavyPlanning: executionPlan.requiresHeavyPlanning,
    steps: executionPlan.steps,
    ...(executionPlan.ambiguities && executionPlan.ambiguities.length > 0
      ? { ambiguities: executionPlan.ambiguities }
      : {}),
    ...(executionPlan.missingTechnicalInfo && executionPlan.missingTechnicalInfo.length > 0
      ? { missingTechnicalInfo: executionPlan.missingTechnicalInfo }
      : {}),
    ...(executionPlan.architecturalRisks && executionPlan.architecturalRisks.length > 0
      ? { architecturalRisks: executionPlan.architecturalRisks }
      : {}),
  });

  emit('status', { stage: 'thinking', sessionId });

  type ExecutedToolResult = {
    ok: boolean;
    target: string;
    result: string;
    mutated: boolean;
    isVerificationCmd?: boolean;
    errorClass?: AgentErrorClass;
  };

  interface UnifiedToolCallSpec {
    id?: string;
    name: string;
    arguments: Record<string, unknown>;
  }

  const VERIFICATION_TOOL_NAMES = new Set(['validate_project', 'build_project', 'run_tests', 'verify_browser']);
  const runWebBudget = createWebCallBudget(DEFAULT_MAX_WEB_CALLS_PER_RUN);

  // Shared tool execution & outcome recording helper used by native tool-calls, structured fallback, and auto-verification (A7)
  const prepareAndExecuteToolCall = async (
    tc: UnifiedToolCallSpec,
    secretList: string[]
  ): Promise<{ tc: UnifiedToolCallSpec; targetLabel: string; actionEvent: ToolActionEvent; execRes: ExecutedToolResult }> => {
    const rawTargetLabel = String(
      tc.arguments.path ||
        tc.arguments.cmd ||
        tc.arguments.command ||
        tc.arguments.url ||
        tc.arguments.query ||
        tc.arguments.dir ||
        tc.arguments.packages ||
        tc.name
    );
    const targetLabel = scrubSecrets(rawTargetLabel, secretList);

    if (
      tc.name === 'list_files' ||
      tc.name === 'read_file' ||
      tc.name === 'search_files' ||
      tc.name === 'inspect_dependencies' ||
      tc.name === 'workspace_diff' ||
      tc.name === 'web_search' ||
      tc.name === 'web_fetch'
    ) {
      setTaskState('executing', targetLabel);
      emit('status', { stage: 'inspecting', target: targetLabel });
    } else if (
      tc.name === 'write_file' ||
      tc.name === 'edit_file' ||
      tc.name === 'delete_file' ||
      tc.name === 'create_directory' ||
      tc.name === 'rollback_checkpoint'
    ) {
      const isRepair = failedVerificationCycles > 0 || tc.name === 'rollback_checkpoint';
      setTaskState(isRepair ? 'repairing' : 'executing', targetLabel);
      emit('status', {
        stage: isRepair ? 'repairing' : 'executing',
        target: targetLabel,
      });
    } else if (
      tc.name === 'validate_project' ||
      tc.name === 'build_project' ||
      tc.name === 'run_tests' ||
      tc.name === 'read_logs' ||
      tc.name === 'run_command'
    ) {
      setTaskState('verifying', targetLabel);
      emit('status', { stage: 'verifying', target: targetLabel });
    }

    executionPlan = advancePlanForTool(executionPlan, tc.name, 'running');
    emit('plan', {
      intent: executionPlan.intent,
      complexity: executionPlan.complexity,
      objective: executionPlan.objective,
      requiresHeavyPlanning: executionPlan.requiresHeavyPlanning,
      steps: executionPlan.steps,
    });

    const actionEvent: ToolActionEvent = {
      id: tc.id || `act_${crypto.randomUUID().slice(0, 6)}`,
      tool: tc.name as ToolActionEvent['tool'],
      target: targetLabel,
      status: 'running',
    };
    toolEvents.push(actionEvent);
    emit('tool_event', actionEvent);

    let execRes: ExecutedToolResult;
    toolCallCount += 1;
    const readCacheKey = READ_CACHEABLE_TOOLS.has(tc.name) ? `${tc.name}:${JSON.stringify(tc.arguments)}` : null;
    const cachedRead = readCacheKey ? readCache.get(readCacheKey) : undefined;
    if (
      readCacheKey &&
      cachedRead &&
      cachedRead.mutationIdx === lastMutationEventIdx &&
      stepCount - cachedRead.step <= READ_CACHE_MAX_STEP_DISTANCE &&
      stepCount > cachedRead.step
    ) {
      readCacheHits += 1;
      return {
        tc,
        targetLabel,
        actionEvent,
        execRes: {
          ok: true,
          target: targetLabel,
          result: `[CACHE HIT: ${tc.name}(${targetLabel}) sudah dibaca pada langkah ${cachedRead.step} dan belum berubah sejak itu; gunakan hasil sebelumnya di konteks.]`,
          mutated: false,
        },
      };
    }
    try {
      const effectiveRoleContext: RoleExecutionGuardContext | undefined = roleContext
        ? {
            ...roleContext,
            currentStateToolCalls: Math.max(0, toolCallCount - 1),
            currentStateWebCalls,
          }
        : undefined;
      if (tc.name === 'web_search' || tc.name === 'web_fetch' || tc.name === 'fetch_url') {
        currentStateWebCalls += 1;
      }
      execRes = await executeTool(
        projectId,
        tc.name,
        tc.arguments,
        secretList,
        abortController.signal,
        effectiveRoleContext,
        { budget: runWebBudget, allowFullRewrite: userPromptRequestsFullRewrite(prompt) }
      );
    } catch (toolErr) {
      execRes = {
        ok: false,
        target: targetLabel,
        result: scrubSecrets(
          `Tool ${tc.name} error: ${toolErr instanceof Error ? toolErr.message : String(toolErr)}`,
          secretList
        ),
        mutated: false,
      };
    }
    if (readCacheKey && execRes.ok && !execRes.mutated) {
      if (readCache.size >= 200) readCache.clear();
      readCache.set(readCacheKey, { step: stepCount, mutationIdx: lastMutationEventIdx });
    }
    return { tc, targetLabel, actionEvent, execRes };
  };

  const recordUnifiedToolOutcome = (
    outcome: { tc: UnifiedToolCallSpec; targetLabel: string; actionEvent: ToolActionEvent; execRes: ExecutedToolResult },
    options?: { appendNativeToolMessage?: boolean; skipCycleCount?: boolean }
  ): boolean => {
    const { tc, actionEvent, execRes } = outcome;
    actionEvent.status = execRes.ok ? 'success' : 'error';
    actionEvent.detail = execRes.result;
    if (execRes.mutated) {
      filesMutated = true;
      lastMutationEventIdx = toolEvents.indexOf(actionEvent);
      readCache.clear();
      repeatedReadCounts.clear();
      failedCallCounts.clear();
    }
    if (execRes.ok && (tc.name === 'write_file' || tc.name === 'edit_file')) {
      hasSuccessfulWriteOrEdit = true;
    }
    executionPlan = advancePlanForTool(executionPlan, tc.name, actionEvent.status);
    emit('plan', {
      intent: executionPlan.intent,
      complexity: executionPlan.complexity,
      objective: executionPlan.objective,
      requiresHeavyPlanning: executionPlan.requiresHeavyPlanning,
      steps: executionPlan.steps,
    });
    emit('tool_event', actionEvent);

    if (options?.appendNativeToolMessage) {
      loopMessages.push({
        role: 'tool',
        toolCallId: tc.id,
        toolName: tc.name,
        toolProvider: activeRoute.adapterConfig.provider,
        toolModel: activeRoute.modelId,
        content: execRes.result,
      });
    }

    if (!execRes.ok) {
      const errClass = execRes.errorClass || classifyAgentToolError(execRes.result);
      const sig = `${tc.name}:${JSON.stringify(tc.arguments)}`;
      const nextFailCount = (failedCallCounts.get(sig) || 0) + 1;
      failedCallCounts.set(sig, nextFailCount);
      if (errClass === 'permission' && nextFailCount >= 2) {
        loopBrokenReason = `Eksekusi tool "${tc.name}" dihentikan karena penolakan izin/keamanan berulang (${execRes.result.slice(0, 120)}).`;
        emit('status', { warning: loopBrokenReason });
        return false;
      }
      if (nextFailCount >= MAX_IDENTICAL_FAILING_CALLS) {
        loopBrokenReason = `Loop dihentikan otomatis karena pemanggilan tool "${tc.name}" gagal berulang (${MAX_IDENTICAL_FAILING_CALLS}x) dengan argumen identik.`;
        emit('status', { warning: loopBrokenReason });
        return false;
      }
      if (execRes.isVerificationCmd && !options?.skipCycleCount) {
        failedVerificationCycles += 1;
        setTaskState('repairing', tc.name);
        const curMaxAutoFix = getActivePolicy().maxAutoFixCycles;
        if (Number.isFinite(curMaxAutoFix) && failedVerificationCycles > curMaxAutoFix) {
          loopBrokenReason = `Batas maksimal perbaikan otomatis (${curMaxAutoFix} siklus build/test) tercapai. Periksa log error di tab Terminal.`;
          emit('status', { warning: loopBrokenReason });
          return false;
        }
      }
    }
    if (execRes.ok && READ_CACHEABLE_TOOLS.has(tc.name)) {
      const readSig = `${tc.name}:${JSON.stringify(tc.arguments)}`;
      const nextReadCount = (repeatedReadCounts.get(readSig) || 0) + 1;
      repeatedReadCounts.set(readSig, nextReadCount);
      if (nextReadCount >= 5) {
        loopBrokenReason = `Loop dihentikan otomatis karena pemanggilan baca "${tc.name}" diulang ${nextReadCount}x berturut-turut tanpa perubahan file.`;
        emit('status', { warning: loopBrokenReason });
        return false;
      }
    }

    // Oscillation circuit breaker (not cleared on mutation): detects A->B->A->B->A->B or A->B->C repeating 3x identically
    const actionFp = `${tc.name}:${crypto.createHash('sha256').update(JSON.stringify(tc.arguments)).digest('hex').slice(0, 12)}:${execRes.ok ? '1' : '0'}`;
    recentToolActionWindow.push(actionFp);
    if (recentToolActionWindow.length > 12) {
      recentToolActionWindow.shift();
    }
    for (const period of [2, 3] as const) {
      const needed = period * 3;
      if (recentToolActionWindow.length < needed) continue;
      const tail = recentToolActionWindow.slice(-needed);
      let oscillating = true;
      for (let i = 0; i < period; i += 1) {
        if (tail[i] !== tail[i + period] || tail[i] !== tail[i + period * 2]) {
          oscillating = false;
          break;
        }
      }
      if (oscillating) {
        loopBrokenReason = `Loop osilasi terdeteksi (pola eksekusi tool berulang 3x identik tanpa progres). Dihentikan otomatis agar sesi tidak macet.`;
        emit('status', { warning: loopBrokenReason });
        return false;
      }
    }
    return true;
  };

  // A1: Automatic post-mutation verification & repair loop with rollback-on-regression protection
  let lastVerificationFailureCount: number | null = null;
  let preRepairSnapshot: Record<string, string> | null = null;

  const runAutoPostMutationVerification = async (
    secretList: string[],
    assistantStepSummary: string
  ): Promise<'done' | 'retry'> => {
    if (
      mode !== 'build' ||
      !autoVerifyAfterMutation ||
      !filesMutated ||
      abortController.signal.aborted ||
      lastStreamError ||
      loopBrokenReason
    ) {
      return 'done';
    }
    const checksToRun: UnifiedToolCallSpec[] = [{ name: 'validate_project', arguments: {} }];
    const pkgRow = await asyncDb.get<{ content: string }>(
      'SELECT content FROM project_files WHERE project_id = ? AND path = ?',
      projectId,
      'package.json'
    );
    if (pkgRow?.content) {
      try {
        const parsedPkg = JSON.parse(pkgRow.content) as { scripts?: Record<string, unknown> };
        const scripts = parsedPkg?.scripts && typeof parsedPkg.scripts === 'object' ? parsedPkg.scripts : {};
        if (typeof scripts.build === 'string' && scripts.build.trim()) {
          checksToRun.push({ name: 'build_project', arguments: {} });
        }
        if (
          typeof scripts.test === 'string' &&
          scripts.test.trim() &&
          !/no test specified/i.test(scripts.test)
        ) {
          checksToRun.push({ name: 'run_tests', arguments: {} });
        }
      } catch {
        // Invalid package.json will be caught by validate_project
      }
    }

    // Already verified only if EVERY applicable check has its latest post-mutation outcome = success
    // (generic run_command is not an explicit verification and never satisfies this gate).
    const latestPostMutation = new Map<string, 'success' | 'error' | 'running'>();
    for (const ev of toolEvents.slice(Math.max(0, lastMutationEventIdx + 1))) {
      if (ev.tool === 'validate_project' || ev.tool === 'build_project' || ev.tool === 'run_tests') {
        latestPostMutation.set(ev.tool, ev.status as 'success' | 'error' | 'running');
      }
    }
    const pendingChecks = checksToRun.filter((c) => latestPostMutation.get(c.name) !== 'success');
    if (pendingChecks.length === 0) {
      return 'done';
    }

    const failedReports: string[] = [];
    for (const check of pendingChecks) {
      if (abortController.signal.aborted) break;
      const out = await prepareAndExecuteToolCall(check, secretList);
      const keepGoing = recordUnifiedToolOutcome(out, { appendNativeToolMessage: false, skipCycleCount: true });
      if (!out.execRes.ok) {
        failedReports.push(`[${check.name} GAGAL]:\n${out.execRes.result}`);
      }
      if (!keepGoing || loopBrokenReason) {
        return 'done';
      }
    }

    const verifyPolicy = getActivePolicy();
    if (failedReports.length > 0) {
      // Fase 1 Poin 5: Do NOT dispatch infrastructure errors (Docker pull, sandbox unavailable, OOM/timeout, ENOSPC)
      // to the AI as code-repair cycles.
      const allInfraFailures = failedReports.every((rep) => classifyInfrastructureError(rep).isInfrastructure);
      if (allInfraFailures) {
        const infraSummary = classifyInfrastructureError(failedReports.join('\n\n'));
        loopBrokenReason = `[ERROR INFRASTRUKTUR: ${infraSummary.code}] ${infraSummary.userMessageId}`;
        emit('status', { warning: loopBrokenReason });
        return 'done';
      }

      // One repair cycle per verification pass, regardless of how many checks failed in it
      failedVerificationCycles += 1;
      setTaskState('repairing', 'verification');
      if (Number.isFinite(verifyPolicy.maxAutoFixCycles) && failedVerificationCycles > verifyPolicy.maxAutoFixCycles) {
        loopBrokenReason = `Batas maksimal perbaikan otomatis (${verifyPolicy.maxAutoFixCycles} siklus build/test) tercapai. Periksa log error di tab Terminal.`;
        emit('status', { warning: loopBrokenReason });
        return 'done';
      }
    }

    if (failedReports.length === 0) {
      lastVerificationFailureCount = 0;
      preRepairSnapshot = null;
      return 'done';
    }

    // Rollback-on-regression: if a repair attempt worsened failure count, restore pre-repair snapshot cleanly
    let regressionNotice = '';
    if (
      lastVerificationFailureCount !== null &&
      failedReports.length > lastVerificationFailureCount &&
      preRepairSnapshot
    ) {
      await restoreWorkspaceSnapshotMapAsync(projectId, preRepairSnapshot);
      readCache.clear();
      regressionNotice =
        `[ROLLBACK_ON_REGRESSION] Perbaikan terakhir meningkatkan jumlah kegagalan (${lastVerificationFailureCount} -> ${failedReports.length}); ` +
        `workspace dipulihkan ke checkpoint pra-perbaikan agar tidak menimbulkan regresi.\n\n`;
      emit('status', {
        stage: 'repairing',
        warning: `Regresi terdeteksi saat self-repair (${lastVerificationFailureCount} -> ${failedReports.length}); dipulihkan ke checkpoint pra-perbaikan.`,
      });
    } else {
      lastVerificationFailureCount = failedReports.length;
      preRepairSnapshot = await captureWorkspaceSnapshotMapAsync(projectId);
    }

    if (failedReports.length > 0 && stepCount < verifyPolicy.maxSteps && !abortController.signal.aborted) {
      const currentSnapshot = preRepairSnapshot ?? (await captureWorkspaceSnapshotMapAsync(projectId));
      const diagnosis = diagnoseFailure(failedReports.join('\n\n'), currentSnapshot);
      const formattedDiag = formatDiagnosisForPrompt(diagnosis);
      const cycleBudgetLabel = Number.isFinite(verifyPolicy.maxAutoFixCycles)
        ? `${failedVerificationCycles}/${verifyPolicy.maxAutoFixCycles}`
        : `${failedVerificationCycles}`;
      emit('status', {
        stage: 'repairing',
        warning: `Verifikasi otomatis pasca-perubahan mendeteksi kegagalan (${failedReports.length}, kategori=${diagnosis.category}); meminta model memperbaiki (siklus ${cycleBudgetLabel}).`,
      });
      if (assistantStepSummary.trim()) {
        loopMessages.push({ role: 'assistant', content: assistantStepSummary.trim() });
      }
      loopMessages.push({
        role: 'user',
        content:
          `${regressionNotice}Verifikasi otomatis setelah perubahan terakhirmu GAGAL:\n\n${formattedDiag}\n\nDetail output:\n${failedReports.join('\n\n')}\n\n` +
          `Perbaiki akar masalahnya secara minimal dan terarah (jangan menimpa file membabi buta), lalu verifikasi ulang sampai seluruh pengujian lulus.`,
      });
      return 'retry';
    }

    return 'done';
  };

  while (stepCount < getActivePolicy().maxSteps && !abortController.signal.aborted) {
    const stepPolicy = getActivePolicy();
    // A5: Enforce per-turn token & wall-clock duration budgets dynamically per active provider
    if (Number.isFinite(stepPolicy.maxTurnTokens) && tokensIn + tokensOut >= stepPolicy.maxTurnTokens) {
      loopBrokenReason = `Batas anggaran token per giliran (${stepPolicy.maxTurnTokens.toLocaleString('en-US')} token) tercapai. Kirim "lanjutkan" untuk meneruskan dari checkpoint ini.`;
      emit('status', { warning: loopBrokenReason });
      break;
    }
    if (Number.isFinite(stepPolicy.maxTurnDurationMs) && Date.now() - turnStartedAtMs >= stepPolicy.maxTurnDurationMs) {
      const secs = Math.max(1, Math.round(stepPolicy.maxTurnDurationMs / 1000));
      loopBrokenReason = `Batas durasi maksimal per giliran (${secs} detik) tercapai. Kirim "lanjutkan" untuk meneruskan dari checkpoint ini.`;
      emit('status', { warning: loopBrokenReason });
      break;
    }

    stepCount += 1;
    lastStepHadToolCalls = false;
    lastStepRequestedRetry = false;
    const routeKey = `${activeRoute.adapterConfig.providerKeyId}::${activeRoute.modelId}`;
    const currentAdapter = resolveAdapter(activeRoute.adapterConfig.provider);
    const { systemPrompt, useStructuredFallback, toolCallingCapability, maxContext } = await getActiveSystemPrompt(activeRoute);

    if (stepCount === 1 && useStructuredFallback) {
      emit('status', {
        warning: 'Model tidak mendukung tool-calling asli; menggunakan mode format teks terstruktur.',
      });
    }

    const routeMaxContentChars =
      typeof maxContext === 'number' && maxContext > 0
        ? Math.max(16_000, Math.floor(maxContext * 3) - systemPrompt.length)
        : 120_000;

    const optimizedLoopMessages = stepPolicy.preemptiveCompaction
      ? optimizeLoopMessagesForTokens(loopMessages)
      : loopMessages;
    const compactedForBudget =
      stepPolicy.preemptiveCompaction &&
      estimateMessagesChars(systemPrompt, optimizedLoopMessages) > systemPrompt.length + routeMaxContentChars
        ? compactLoopMessages(optimizedLoopMessages, routeMaxContentChars)
        : optimizedLoopMessages;
    if (compactedForBudget.length < optimizedLoopMessages.length) {
      readCache.clear();
    }
    const preparedMessages = normalizeMessagesForRoute({
      messages: compactedForBudget,
      targetProvider: activeRoute.adapterConfig.provider,
      targetModel: activeRoute.modelId,
      supportsTools: mode === 'build' && !useStructuredFallback,
    });

    const assistantTextBeforeStep = fullAssistantText;
    const structuredFilter = mode === 'build' && useStructuredFallback ? new StructuredActionStreamFilter() : null;
    let stepText = '';
    const stepToolCalls: Array<{
      id: string;
      name: string;
      arguments: Record<string, unknown>;
      thoughtSignature?: string;
      provider?: ProviderType;
      model?: string;
    }> = [];
    let streamError: { code: ProviderErrorCode; message: string } | null = null;
    let stepTruncated = false;

    // Per-step idle watchdog (resets on stream progress) plus hard upper ceiling & independent turn duration ceiling.
    const stepAbort = new AbortController();
    let stepIdleTimedOut = false;
    let turnDurationExceeded = false;
    const onParentAbort = () => stepAbort.abort();
    abortController.signal.addEventListener('abort', onParentAbort, { once: true });
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    const effectiveStepTimeoutMs = stepPolicy.requestTimeoutMs;
    const hasStepTimeout = Number.isFinite(effectiveStepTimeoutMs) && effectiveStepTimeoutMs > 0;
    const armIdleWatchdog = () => {
      if (!hasStepTimeout) return;
      if (timeoutHandle) clearTimeout(timeoutHandle);
      timeoutHandle = setTimeout(() => {
        stepIdleTimedOut = true;
        stepAbort.abort();
      }, effectiveStepTimeoutMs);
    };
    let hardCeilingHandle: ReturnType<typeof setTimeout> | null = null;
    if (hasStepTimeout) {
      const hardCeilingMs = Math.max(effectiveStepTimeoutMs * 4, 600_000);
      hardCeilingHandle = setTimeout(() => {
        stepIdleTimedOut = true;
        stepAbort.abort();
      }, hardCeilingMs);
      armIdleWatchdog();
    }
    let turnDurationHandle: ReturnType<typeof setTimeout> | null = null;
    if (Number.isFinite(stepPolicy.maxTurnDurationMs)) {
      const remainingTurnMs = Math.max(50, stepPolicy.maxTurnDurationMs - (Date.now() - turnStartedAtMs));
      turnDurationHandle = setTimeout(() => {
        turnDurationExceeded = true;
        stepAbort.abort();
      }, remainingTurnMs);
    }
    const stepStartMs = Date.now();
    modelCallCount += 1;

    try {
      for await (const evt of currentAdapter.chatStream({
        config: activeRoute.adapterConfig,
        modelId: activeRoute.modelId,
        systemPrompt,
        messages: preparedMessages,
        tools: mode === 'build' && !useStructuredFallback ? AGENT_TOOLS : undefined,
        ollamaOptions: activeRoute.adapterConfig.ollamaOptions,
        signal: stepAbort.signal,
      })) {
        if (abortController.signal.aborted || stepIdleTimedOut || turnDurationExceeded) break;
        armIdleWatchdog();
        if (evt.type === 'thinking_delta') {
          emit('thinking_delta', { text: evt.text });
        } else if (evt.type === 'text_delta') {
          stepText += evt.text;
          if (structuredFilter) {
            const visibleText = structuredFilter.push(evt.text);
            if (visibleText) {
              fullAssistantText += visibleText;
              emit('text_delta', { text: visibleText });
            }
          } else {
            fullAssistantText += evt.text;
            emit('text_delta', { text: evt.text });
          }
        } else if (evt.type === 'tool_call') {
          stepToolCalls.push({
            id: evt.id,
            name: evt.name,
            arguments: evt.arguments,
            provider: activeRoute.adapterConfig.provider,
            model: activeRoute.modelId,
            ...(evt.thoughtSignature ? { thoughtSignature: evt.thoughtSignature } : {}),
          });
        } else if (evt.type === 'usage') {
          tokensIn += evt.tokensIn;
          tokensOut += evt.tokensOut;
          cacheReadTokensTotal += evt.cacheReadTokens || 0;
          cacheCreationTokensTotal += evt.cacheCreationTokens || 0;
          // Cost is accumulated per route so failovers are priced with the model that actually served each step
          totalCostUsd += estimateModelCostUsd(
            activeRoute.adapterConfig.provider,
            activeRoute.modelId,
            evt.tokensIn,
            evt.tokensOut
          );
          emit('usage', {
            tokensIn,
            tokensOut,
            estimatedCostUsd: totalCostUsd,
            modelCalls: modelCallCount,
            toolCalls: toolCallCount,
            cacheHits: readCacheHits,
          });
        } else if (evt.type === 'truncated') {
          stepTruncated = true;
          lastStepTruncated = true;
        } else if (evt.type === 'error') {
          streamError = { code: evt.code, message: evt.message };
          lastStreamError = streamError;
          break;
        }
      }
      if (structuredFilter && !streamError && !abortController.signal.aborted && !stepIdleTimedOut && !turnDurationExceeded) {
        const tailVisible = structuredFilter.flush();
        if (tailVisible) {
          fullAssistantText += tailVisible;
          emit('text_delta', { text: tailVisible });
        }
      }
    } catch (err) {
      if (!stepIdleTimedOut && !turnDurationExceeded && !abortController.signal.aborted) {
        const msg = err instanceof Error ? err.message : 'Gagal membaca stream dari model AI.';
        streamError = { code: 'PROVIDER_DOWN', message: msg };
        lastStreamError = streamError;
      }
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (hardCeilingHandle) clearTimeout(hardCeilingHandle);
      if (turnDurationHandle) clearTimeout(turnDurationHandle);
      abortController.signal.removeEventListener('abort', onParentAbort);
    }

    if (turnDurationExceeded && !abortController.signal.aborted) {
      const secs = Math.max(1, Math.round(stepPolicy.maxTurnDurationMs / 1000));
      fullAssistantText = assistantTextBeforeStep || fullAssistantText;
      emit('text_reset', { reason: 'turn_duration_limit', text: fullAssistantText });
      loopBrokenReason = `Batas durasi maksimal per giliran (${secs} detik) tercapai. Kirim "lanjutkan" untuk meneruskan dari checkpoint ini.`;
      emit('status', { warning: loopBrokenReason });
      break;
    }

    if (stepIdleTimedOut) {
      timedOut = true;
      const secs = Math.max(1, Math.round(effectiveStepTimeoutMs / 1000));
      streamError = {
        code: 'PROVIDER_DOWN',
        message: `Permintaan ke model melebihi batas waktu (${secs} detik). Silakan coba lagi atau pilih model lain.`,
      };
      lastStreamError = streamError;
    }

    // Recover gracefully when an unknown-capability model rejects native `tools` (HTTP 400 / UNKNOWN)
    if (
      streamError &&
      !abortController.signal.aborted &&
      mode === 'build' &&
      !useStructuredFallback &&
      toolCallingCapability === 'unknown' &&
      streamError.code === 'UNKNOWN' &&
      !forcedStructuredRoutes.has(routeKey) &&
      /\b(tools?|tool_choice|function(?:_call|s)?|not\s+support|unsupported)\b/i.test(streamError.message)
    ) {
      forcedStructuredRoutes.add(routeKey);
      fullAssistantText = assistantTextBeforeStep;
      emit('text_reset', { reason: 'structured_fallback', text: assistantTextBeforeStep });
      lastStreamError = null;
      stepCount = Math.max(0, stepCount - 1);
      emit('status', {
        warning: 'Model menolak parameter tool-calling asli; beralih otomatis ke mode format teks terstruktur.',
      });
      continue;
    }

    // Recover from CONTEXT_TOO_LONG by compacting loopMessages once before failing over to another route
    if (
      streamError &&
      !abortController.signal.aborted &&
      streamError.code === 'CONTEXT_TOO_LONG' &&
      !compactedRoutes.has(routeKey)
    ) {
      compactedRoutes.add(routeKey);
      fullAssistantText = assistantTextBeforeStep;
      emit('text_reset', { reason: 'context_compaction', text: assistantTextBeforeStep });
      loopMessages = compactLoopMessages(loopMessages, 24_000);
      readCache.clear();
      lastStreamError = null;
      stepCount = Math.max(0, stepCount - 1);
      emit('status', {
        warning: 'Konteks melebihi kapasitas model; memadatkan riwayat tool dan mencoba ulang.',
      });
      continue;
    }

    // A12: Recover from TOOL_ARGS_TRUNCATED on the SAME route without switching models by instructing chunked writes/edits
    if (
      streamError &&
      !abortController.signal.aborted &&
      streamError.code === 'TOOL_ARGS_TRUNCATED' &&
      toolArgsTruncatedRetries < MAX_TOOL_ARGS_TRUNCATED_RETRIES
    ) {
      toolArgsTruncatedRetries += 1;
      fullAssistantText = assistantTextBeforeStep;
      emit('text_reset', { reason: 'tool_args_truncated', text: assistantTextBeforeStep });
      const errDetail = streamError.message;
      lastStreamError = null;
      loopMessages.push({
        role: 'user',
        content:
          `Pemanggilan tool sebelumnya gagal karena argumen JSON terpotong oleh batas output token (${errDetail}). ` +
          `Jangan tulis file raksasa dalam satu panggilan. Pecah perubahan menjadi beberapa file modular yang lebih kecil (~150-300 baris) atau gunakan edit_file secara bertahap.`,
      });
      emit('status', {
        warning: `Argumen tool terpotong; meminta model memecah perubahan menjadi bagian lebih kecil (percobaan ${toolArgsTruncatedRetries}/${MAX_TOOL_ARGS_TRUNCATED_RETRIES}).`,
      });
      lastStepRequestedRetry = true;
      continue;
    }

    // Automatic multi-provider / multi-model fallback while preserving task context & plan.
    // Never force fallback away from local Ollama solely due to slow response/timeout.
    if (streamError && !abortController.signal.aborted) {
      const suppressSlowLocalFallback =
        !stepPolicy.allowSlowFallback &&
        (stepIdleTimedOut || /\b(timeout|batas waktu|timed out|aborted)\b/i.test(streamError.message));
      healthMonitor.recordFailure(
        activeRoute.adapterConfig.provider,
        activeRoute.modelId,
        streamError.code,
        Date.now(),
        makeCredentialFingerprint(activeRoute.adapterConfig)
      );
      const { next, decision } = suppressSlowLocalFallback
        ? { next: null, decision: { reason: 'Local Ollama slow-response fallback suppressed by policy.' } }
        : selectNextFallbackRoute({
            chain: orderedChain,
            attemptedIds: attemptedRoutes,
            failedCandidate: activeRoute,
            errorCode: streamError.code,
            health: healthMonitor,
          });

      if (next) {
        const previous = activeRoute;
        activeRoute = next;
        attemptedRoutes.add(`${next.adapterConfig.providerKeyId}::${next.modelId}`);
        timedOut = false;
        lastStreamError = null;
        // Roll back partial text emitted before the failed stream errored
        fullAssistantText = assistantTextBeforeStep;
        emit('text_reset', { reason: 'fallback', text: assistantTextBeforeStep });
        // Do not consume a full agent step on transparent failover
        stepCount = Math.max(0, stepCount - 1);
        emit('fallback', {
          fromProvider: previous.adapterConfig.provider,
          fromModel: previous.modelId,
          toProvider: next.adapterConfig.provider,
          toModel: next.modelId,
          errorCode: streamError.code,
          reason: decision.reason,
        });
        emit('status', {
          stage: 'thinking',
          warning: `Beralih otomatis dari ${previous.adapterConfig.provider}/${previous.modelId} ke ${next.adapterConfig.provider}/${next.modelId} (${streamError.code}).`,
        });
        continue;
      }

      // Preserve any non-mutated rollback before terminating on fatal stream error
      fullAssistantText = assistantTextBeforeStep || fullAssistantText;
      emit('error', streamError);
      break;
    }

    if (abortController.signal.aborted) {
      break;
    }

    healthMonitor.recordSuccess(
      activeRoute.adapterConfig.provider,
      activeRoute.modelId,
      Date.now() - stepStartMs,
      makeCredentialFingerprint(activeRoute.adapterConfig)
    );

    const secretList = Array.from(activeSecrets);

    // Multi-step structured fallback parsing for non-tool-calling models (Section 7.4)
    if (mode === 'build' && useStructuredFallback && stepToolCalls.length === 0) {
      const parsed = parseStructuredActions(stepText);
      // Ensure persisted text contains only clean narrative (never raw <carmen_action> blocks)
      const separator = assistantTextBeforeStep.trim() && parsed.cleanText ? '\n' : '';
      fullAssistantText = `${assistantTextBeforeStep.trimEnd()}${separator}${parsed.cleanText}`;

      if (parsed.actions.length > 0) {
        const actionResultLines: string[] = [];
        lastStepHadToolCalls = true;

        for (const act of parsed.actions) {
          if (abortController.signal.aborted) break;
          const out = await prepareAndExecuteToolCall(
            { name: act.tool, arguments: act.args },
            secretList
          );
          const keepGoing = recordUnifiedToolOutcome(out, { appendNativeToolMessage: false });
          actionResultLines.push(`[Hasil ${act.tool} (${out.targetLabel}) — ${out.execRes.ok ? 'OK' : 'GAGAL'}]:\n${out.execRes.result}`);
          if (!keepGoing) break;
        }

        loopMessages.push({
          role: 'assistant',
          content:
            parsed.cleanText ||
            `[Menjalankan aksi terstruktur: ${parsed.actions.map((a) => a.tool).join(', ')}]`,
        });
        if (actionResultLines.length > 0) {
          loopMessages.push({
            role: 'user',
            content: `${actionResultLines.join('\n\n')}\n\nLanjutkan langkah berikutnya atau berikan ringkasan akhir tanpa blok <carmen_action> jika semua sudah selesai.`,
          });
        }

        if (loopBrokenReason) break;
        continue;
      }

      if (stepTruncated && truncationContinuations < stepPolicy.maxTruncationContinuations && stepCount < stepPolicy.maxSteps) {
        if (!parsed.cleanText.trim()) {
          consecutiveStagnantTruncations += 1;
          if (consecutiveStagnantTruncations >= 2) {
            loopBrokenReason = 'Respons terpotong berulang tanpa konten baru. Kirim "lanjutkan" untuk meneruskan.';
            emit('status', { warning: loopBrokenReason });
            break;
          }
        } else {
          consecutiveStagnantTruncations = 0;
        }
        truncationContinuations += 1;
        emit('status', {
          warning: 'Respons model terpotong oleh batas output token. Meminta lanjutan otomatis...',
        });
        loopMessages.push({
          role: 'assistant',
          content: parsed.cleanText || '[Respons terpotong karena batas output token]',
        });
        loopMessages.push({
          role: 'user',
          content:
            'Respons sebelumnya terpotong oleh batas output token. Lanjutkan blok aksi atau bagian yang terpotong tanpa mengulang yang sudah selesai.',
        });
        continue;
      }

      const structuredPromiseOnly =
        toolEvents.length > 0 &&
        !filesMutated &&
        !fullAssistantText.trim().endsWith('?') &&
        /(?:akan\s+(?:membuat|menulis|mengubah|memperbaiki)|let me\s+(?:create|write|update|implement)|i(?:'ll| will)\s+(?:create|write|implement|fix)|langkah selanjutnya)/i.test(
          fullAssistantText
        );
      if (!hasSuccessfulWriteOrEdit && (!fullAssistantText.trim() || structuredPromiseOnly) && !retriedNoWrite) {
        retriedNoWrite = true;
        emit('status', { warning: 'AI belum menulis file. Mencoba ulang otomatis...' });
        loopMessages.push({ role: 'user', content: NO_WRITE_RETRY_PROMPT });
        lastStepRequestedRetry = true;
        continue;
      }
      lastStepTruncated = stepTruncated;
      if (!stepTruncated) {
        const autoCheck = await runAutoPostMutationVerification(secretList, parsed.cleanText);
        if (autoCheck === 'retry') continue;
      }
      break;
    }

    if (stepToolCalls.length === 0) {
      if (stepTruncated && truncationContinuations < stepPolicy.maxTruncationContinuations && stepCount < stepPolicy.maxSteps) {
        if (!stepText.trim()) {
          consecutiveStagnantTruncations += 1;
          if (consecutiveStagnantTruncations >= 2) {
            loopBrokenReason = 'Respons terpotong berulang tanpa konten baru. Kirim "lanjutkan" untuk meneruskan.';
            emit('status', { warning: loopBrokenReason });
            break;
          }
        } else {
          consecutiveStagnantTruncations = 0;
        }
        truncationContinuations += 1;
        emit('status', {
          warning: 'Respons model terpotong oleh batas output token. Meminta lanjutan otomatis...',
        });
        loopMessages.push({
          role: 'assistant',
          content: stepText || '[Respons terpotong karena batas output token]',
        });
        loopMessages.push({
          role: 'user',
          content:
            'Respons sebelumnya terpotong oleh batas output token. Lanjutkan bagian yang belum selesai tanpa mengulang yang sudah selesai.',
        });
        continue;
      }
      const nativePromiseOnly =
        toolEvents.length > 0 &&
        !filesMutated &&
        !fullAssistantText.trim().endsWith('?') &&
        /(?:akan\s+(?:membuat|menulis|mengubah|memperbaiki)|let me\s+(?:create|write|update|implement)|i(?:'ll| will)\s+(?:create|write|implement|fix)|langkah selanjutnya)/i.test(
          fullAssistantText
        );
      if (mode === 'build' && !hasSuccessfulWriteOrEdit && (!fullAssistantText.trim() || nativePromiseOnly) && !retriedNoWrite) {
        retriedNoWrite = true;
        emit('status', { warning: 'AI belum menulis file. Mencoba ulang otomatis...' });
        loopMessages.push({ role: 'user', content: NO_WRITE_RETRY_PROMPT });
        lastStepRequestedRetry = true;
        continue;
      }
      lastStepTruncated = stepTruncated;
      if (!stepTruncated) {
        const autoCheck = await runAutoPostMutationVerification(secretList, stepText);
        if (autoCheck === 'retry') continue;
      }
      break;
    }
    lastStepTruncated = stepTruncated;

    loopMessages.push({
      role: 'assistant',
      content: stepText,
      toolCalls: stepToolCalls,
    });

    lastStepHadToolCalls = true;

    // Execute consecutive pure read-only tool calls in parallel while keeping verification, memory & mutating tools serialized
    const isReadOnlyBatchCandidate = (tc: (typeof stepToolCalls)[number]) => isParallelReadOnlyTool(tc.name);

    let tcIdx = 0;
    while (tcIdx < stepToolCalls.length && !abortController.signal.aborted) {
      if (isReadOnlyBatchCandidate(stepToolCalls[tcIdx])) {
        const readBatch: Array<(typeof stepToolCalls)[number]> = [];
        while (tcIdx < stepToolCalls.length && isReadOnlyBatchCandidate(stepToolCalls[tcIdx])) {
          readBatch.push(stepToolCalls[tcIdx]);
          tcIdx += 1;
        }
        const batchOutcomes = await Promise.all(
          readBatch.map((tc) => prepareAndExecuteToolCall(tc, secretList))
        );
        for (const out of batchOutcomes) {
          recordUnifiedToolOutcome(out, { appendNativeToolMessage: true });
        }
        if (loopBrokenReason) break;
        continue;
      }

      const out = await prepareAndExecuteToolCall(stepToolCalls[tcIdx], secretList);
      tcIdx += 1;
      if (!recordUnifiedToolOutcome(out, { appendNativeToolMessage: true })) break;
    }

    if (loopBrokenReason) {
      break;
    }
  }

  // The loop ended only because the per-turn step budget ran out while the model was still calling tools:
  // tell the user the work may be unfinished instead of reporting a false "done".
  const finalMaxSteps = getActivePolicy().maxSteps;
  const hitStepLimit =
    !loopBrokenReason &&
    !abortController.signal.aborted &&
    stepCount >= finalMaxSteps &&
    (lastStepHadToolCalls || lastStepRequestedRetry);
  if (hitStepLimit) {
    loopBrokenReason = `Batas ${finalMaxSteps} langkah per giliran tercapai, jadi pekerjaan mungkin belum selesai. Kirim "lanjutkan" untuk meneruskan dari titik ini.`;
    emit('status', { warning: loopBrokenReason });
  }

  const isStillSessionOwner = () => activeSessions.get(projectId)?.sessionId === sessionId;

  if (filesMutated && isStillSessionOwner()) {
    backendRuntimeManager.stopBackend(projectId);
    projectRuntime.clearError(projectId);
    await projectRuntime.ensureReadyAsync(projectId);
    await refreshProjectCodeIndexAsync(projectId, Array.from(activeSecrets)).catch(() => {});
  }

  // Tool-Evidence Verification Gate: track latest post-mutation outcome per check so any failing check blocks verified_pass
  const postMutationVerifications = toolEvents
    .slice(Math.max(0, lastMutationEventIdx + 1))
    .filter((ev) => VERIFICATION_TOOL_NAMES.has(ev.tool));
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

  // A2: Opt-in automatic rollback on verified_fail when CARMEN_ROLLBACK_ON_VERIFY_FAIL=1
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
    rolledBackOnVerifyFail = true;
    emit('status', {
      warning: 'Verifikasi gagal dan CARMEN_ROLLBACK_ON_VERIFY_FAIL=1 aktif: workspace dipulihkan ke checkpoint pra-giliran.',
    });
  }

  // A2: Compute previewRunning from real preview entry health + backend health (not just !getLastError)
  let previewRunning = false;
  if (filesMutated && isStillSessionOwner()) {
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

  const compiledPassed = passedChecks.some((c) => c.startsWith('build_project(') || c.startsWith('validate_project('));
  const testsPassed = passedChecks.some((c) => c.startsWith('run_tests('));
  const runtimeVerified = verificationGateStatus === 'verified_pass' && (compiledPassed || testsPassed);

  emit('verification_gate', {
    status: verificationGateStatus,
    passedChecks,
    failedChecks,
    stages: {
      codeWritten: filesMutated,
      compiled: compiledPassed,
      testsPassed,
      previewRunning,
      runtimeVerified,
      deployed: false,
    },
  });

  const assistantMessageId = `msg_${crypto.randomUUID().slice(0, 10)}`;
  let versionId: string | null = null;
  if (filesMutated && !rolledBackOnVerifyFail && isStillSessionOwner()) {
    const versionLabel =
      verificationGateStatus === 'verified_fail' ? `[VERIFY FAILED] ${prompt}` : prompt;
    versionId = await createVersionSnapshotIfChangedAsync(projectId, assistantMessageId, versionLabel);
    if (versionId) {
      emit('version', { versionId });
    }
  }

  let finalText = fullAssistantText.trim();
  if (!finalText) {
    if (abortController.signal.aborted) {
      finalText = 'Generasi dihentikan oleh pengguna.';
    } else if (loopBrokenReason) {
      finalText = loopBrokenReason;
    } else if (timedOut && lastStreamError) {
      finalText = lastStreamError.message;
    } else if (lastStreamError) {
      finalText = lastStreamError.message;
    } else if (mode === 'build' && !hasSuccessfulWriteOrEdit) {
      finalText = NO_CHANGE_WARNING_TEXT;
      emit('status', { warning: NO_CHANGE_WARNING_TEXT });
    } else if (filesMutated) {
      finalText = 'Perubahan file selesai diterapkan dan pratinjau telah diperbarui.';
    } else {
      finalText = 'Tidak ada respons teks dari model.';
    }
  } else if (loopBrokenReason && !finalText.includes(loopBrokenReason)) {
    finalText = `${finalText}\n\n${loopBrokenReason}`;
  }
  if (lastStreamError && !abortController.signal.aborted && !finalText.includes(lastStreamError.message)) {
    finalText = `${finalText}\n\n${lastStreamError.message}`;
  }

  if (lastStepTruncated && !abortController.signal.aborted && !lastStreamError) {
    const truncNote =
      'Peringatan: Respons terakhir model mencapai batas output token (terpotong). Periksa hasil atau kirim "lanjutkan" bila masih ada bagian yang belum lengkap.';
    emit('status', { warning: truncNote });
    if (!finalText.includes(truncNote)) {
      finalText = `${finalText}\n\n${truncNote}`;
    }
  }

  if (!abortController.signal.aborted && !lastStreamError) {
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

  if (abortController.signal.aborted) {
    setTaskState('cancelled');
  } else if (lastStreamError || loopBrokenReason || verificationGateStatus === 'verified_fail') {
    setTaskState('failed', lastStreamError?.message || loopBrokenReason || 'Verification failed');
  } else {
    setTaskState('completed');
  }

  const planText = executionPlan.requiresHeavyPlanning ? formatPlanMarkdown(executionPlan) : null;
  const secretListForScrub = Array.from(activeSecrets);
  const scrubbedFinalText = scrubSecrets(finalText, secretListForScrub);

  // Deterministic cross-provider handoff saved on EVERY build turn (success, error, abort, step-limit, failover)
  if (mode === 'build' && isStillSessionOwner()) {
    const handoffStatus: HandoffTurnStatus = abortController.signal.aborted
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
      !abortController.signal.aborted &&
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
      !abortController.signal.aborted && (loopBrokenReason || lastStepTruncated || verificationGateStatus === 'verified_fail')
    );
    emit('done', {
      message: saved,
      filesMutated,
      usedProviderKeyId: activeRoute.adapterConfig.providerKeyId,
      incomplete,
      canContinue: incomplete && !lastStreamError,
      stopReason: abortController.signal.aborted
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
  } finally {
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
    // A4: Race-free session release ONLY after post-turn runtime sync, snapshot, and persistence finish
    if (activeSessions.get(projectId)?.sessionId === sessionId) {
      activeSessions.delete(projectId);
    }
    if (turnCheckpointEntry && preTurnCheckpoints.get(projectId) === turnCheckpointEntry) {
      preTurnCheckpoints.delete(projectId);
    }
    resolveSettled();
  }
}
