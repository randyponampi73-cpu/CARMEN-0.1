import type { Express } from 'express';
import type { ModelTier, ProviderType } from '../../src/types';
import {
  getActiveSessionCount,
  hasActiveSession,
  runAgentTurn,
  stopAgentSession,
} from '../agent/orchestrator';
import { listPendingApprovalsForProject, resolveToolApproval } from '../agent/permissionGate';
import { type RouteCandidate } from '../agent/router';
import { asyncDb } from '../db';
import type { AuthMiddleware, AuthedRequest } from '../middleware/auth';
import { asyncHandler, chatJsonParser, normalizeJsonBody } from '../middleware/httpHelpers';
import { chatRateLimiter } from '../middleware/rateLimiter';
import {
  buildPlatformFallbackAdapterConfig,
  DEFAULT_LOCAL_PROVIDER_URLS,
  getCachedModels,
  getProviderAdapter,
  isLocalProviderId,
  loadModelCatalog,
  resolveEffectiveProviderConfig,
  type ProviderAdapterConfig,
} from '../providers';
import {
  checkAndReserveSharedKeyQuota,
  getSharedKeyQuotaStatus,
  recordSharedKeyCompletionUsage,
} from '../providers/sharedQuota';
import { getSecretsToScrub, sanitizeOllamaModelOptions } from '../providers/types';
import { computeRuntimeResourceBudget } from '../runtime/resourceBudget';
import {
  MASTER_KEY_MISSING_ERROR,
  scrubSecrets,
  validateCustomBaseUrl,
  validateLocalProviderUrl,
  validateProviderChatPath,
  validateProviderExtraHeaders,
  validateProviderHeaderName,
} from '../security';
import {
  getUserByokAdapterConfigs,
  resolveAdapterConfigFromRow,
} from '../services/providerKeyService';
import type { SkillInvocationMode } from '../skills';
import { ensureBuiltinSkillsSyncedAsync } from './skillRoutes';

export interface ChatRoutesDeps {
  auth: AuthMiddleware;
  chatAdmittingProjects: Set<string>;
}

export function registerChatRoutes(app: Express, deps: ChatRoutesDeps): void {
  const { requireAuth, requireProjectOwner } = deps.auth;
  const { chatAdmittingProjects } = deps;

  app.post('/api/projects/:id/chat', requireAuth, requireProjectOwner, chatRateLimiter, chatJsonParser, normalizeJsonBody, asyncHandler(async (req: AuthedRequest, res) => {
    // Reject concurrent chat turns on the same project explicitly with HTTP 409
    if (hasActiveSession(req.params.id) || chatAdmittingProjects.has(req.params.id)) {
      return res.status(409).json({
        error: 'Sesi AI sedang berjalan untuk proyek ini. Tunggu hingga selesai atau klik Hentikan terlebih dahulu.',
        code: 'AGENT_SESSION_ACTIVE',
      });
    }
    const chatAdmissionProjectId = req.params.id;
    chatAdmittingProjects.add(chatAdmissionProjectId);
    try {

    const {
      prompt,
      mode = 'build',
      providerKeyId,
      modelId,
      imageBase64,
      imageMimeType,
      localProviderConfig,
      ollamaOptions: rawTopLevelOllamaOptions,
      skillMode: rawSkillMode,
      selectedSkillNames: rawSelectedSkillNames,
      disableAllSkills: rawDisableAllSkills,
    } = req.body as {
      prompt?: unknown;
      mode?: 'build' | 'discuss';
      providerKeyId?: string;
      modelId?: string;
      imageBase64?: unknown;
      imageMimeType?: unknown;
      ollamaOptions?: unknown;
      skillMode?: SkillInvocationMode;
      selectedSkillNames?: string[];
      disableAllSkills?: boolean;
      localProviderConfig?: {
        provider: ProviderType;
        label: string;
        apiKey: string;
        tierDeclared: ModelTier;
        baseUrl?: string;
        authHeader?: string;
        chatPath?: string;
        ollamaOptions?: unknown;
      };
    };

    const skillMode: SkillInvocationMode =
      rawSkillMode === 'manual' || rawSkillMode === 'advanced' ? rawSkillMode : 'auto';
    const selectedSkillNames = Array.isArray(rawSelectedSkillNames)
      ? rawSelectedSkillNames
          .filter((s): s is string => typeof s === 'string')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
          .slice(0, 10)
      : undefined;
    const disableAllSkills = Boolean(rawDisableAllSkills);

    // Strict input validation on prompt and optional image attachment
    if (typeof prompt !== 'string' || !prompt.trim()) {
      return res.status(400).json({ error: 'Prompt wajib berupa teks dan tidak boleh kosong.' });
    }
    const maxPromptCharsInitial =
      localProviderConfig && typeof localProviderConfig === 'object' && localProviderConfig.provider === 'ollama'
        ? 1_000_000
        : 100_000;
    if (prompt.length > maxPromptCharsInitial && !(providerKeyId && !localProviderConfig)) {
      return res.status(400).json({ error: `Prompt melebihi batas maksimal ${maxPromptCharsInitial.toLocaleString('id-ID')} karakter.` });
    }

    let validatedImageBase64: string | undefined;
    let validatedImageMimeType: string | undefined;
    const ALLOWED_IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
    if (imageBase64 !== undefined && imageBase64 !== null && imageBase64 !== '') {
      if (typeof imageBase64 !== 'string') {
        return res.status(400).json({ error: 'Lampiran gambar harus berupa string base64.' });
      }
      if (imageBase64.length > 14_000_000) {
        return res.status(400).json({ error: 'Ukuran lampiran gambar melebihi batas maksimal 10 MB.' });
      }
      const cleanMime = typeof imageMimeType === 'string' ? imageMimeType.trim().toLowerCase() : 'image/png';
      if (!ALLOWED_IMAGE_MIME.has(cleanMime)) {
        return res.status(400).json({ error: 'Format gambar tidak didukung. Gunakan PNG, JPEG, WebP, atau GIF.' });
      }
      validatedImageBase64 = imageBase64;
      validatedImageMimeType = cleanMime;
    }

    let adapterConfig: ProviderAdapterConfig | null = null;
    const localProviderKeyless =
      Boolean(localProviderConfig) &&
      typeof localProviderConfig === 'object' &&
      isLocalProviderId(localProviderConfig.provider) &&
      !(typeof localProviderConfig.apiKey === 'string' && localProviderConfig.apiKey.trim());
    if (localProviderKeyless && localProviderConfig) {
      // Keyless Ollama / LM Studio: synthesize a sentinel key (never sent upstream, see buildLocalHeaders)
      localProviderConfig.apiKey = `${localProviderConfig.provider}-local`;
    }
    if (localProviderConfig && typeof localProviderConfig === 'object' && typeof localProviderConfig.apiKey === 'string' && localProviderConfig.apiKey.trim()) {
      if (
        !localProviderConfig.provider ||
        !['anthropic', 'openai', 'openrouter', 'groq', 'gemini', 'coarena', 'ollama', 'lmstudio', 'custom'].includes(
          localProviderConfig.provider
        )
      ) {
        return res.status(400).json({ error: 'Provider lokal tidak valid.' });
      }
      let normalizedLocalBaseUrl: string | undefined;
      if (localProviderConfig.provider === 'custom') {
        const check = validateCustomBaseUrl(typeof localProviderConfig.baseUrl === 'string' ? localProviderConfig.baseUrl : '');
        if (!check.valid) {
          return res.status(400).json({ error: check.error || 'Base URL Custom Provider tidak valid.' });
        }
        normalizedLocalBaseUrl = check.normalized;
      } else if (isLocalProviderId(localProviderConfig.provider)) {
        const candidate =
          typeof localProviderConfig.baseUrl === 'string' && localProviderConfig.baseUrl.trim()
            ? localProviderConfig.baseUrl
            : DEFAULT_LOCAL_PROVIDER_URLS[localProviderConfig.provider];
        const check = validateLocalProviderUrl(candidate);
        if (!check.valid) {
          return res.status(400).json({ error: check.error || 'Base URL provider lokal tidak valid.' });
        }
        normalizedLocalBaseUrl = check.normalized;
      } else if (
        localProviderConfig.provider === 'coarena' &&
        typeof localProviderConfig.baseUrl === 'string' &&
        localProviderConfig.baseUrl.trim()
      ) {
        const check = validateCustomBaseUrl(localProviderConfig.baseUrl);
        if (!check.valid) {
          return res.status(400).json({ error: check.error || 'Base URL Coarena AI tidak valid.' });
        }
        normalizedLocalBaseUrl = check.normalized;
      }
      let normalizedLocalAuthHeader: string | undefined;
      if (typeof localProviderConfig.authHeader === 'string' && localProviderConfig.authHeader.trim()) {
        const authCheck = validateProviderHeaderName(localProviderConfig.authHeader);
        if (!authCheck.valid) {
          return res.status(400).json({ error: authCheck.error });
        }
        normalizedLocalAuthHeader = authCheck.normalized;
      }
      const localChatPathCheck = validateProviderChatPath(
        typeof localProviderConfig.chatPath === 'string' ? localProviderConfig.chatPath : '/chat/completions'
      );
      if (!localChatPathCheck.valid) {
        return res.status(400).json({ error: localChatPathCheck.error });
      }
      const localRaw = localProviderConfig as Record<string, unknown>;
      const localExtraHeadersCheck = validateProviderExtraHeaders(localRaw.extraHeaders);
      if (!localExtraHeadersCheck.valid) {
        return res.status(400).json({ error: localExtraHeadersCheck.error });
      }
      const localCustomModels = Array.isArray(localRaw.customModels)
        ? localRaw.customModels.filter((m): m is string => typeof m === 'string').map((m) => m.trim()).filter(Boolean)
        : undefined;
      const localSupportsTools =
        localRaw.supportsTools === 'yes' || localRaw.supportsTools === 'no' || localRaw.supportsTools === 'unknown'
          ? localRaw.supportsTools
          : undefined;
      const localSupportsVision =
        localRaw.supportsVision === 'yes' || localRaw.supportsVision === 'no' || localRaw.supportsVision === 'unknown'
          ? localRaw.supportsVision
          : undefined;
      const sanitizedLocalOllamaOptions =
        localProviderConfig.provider === 'ollama'
          ? sanitizeOllamaModelOptions(localRaw.ollamaOptions ?? rawTopLevelOllamaOptions)
          : undefined;

      adapterConfig = {
        providerKeyId: 'local_device',
        provider: localProviderConfig.provider,
        label: (typeof localProviderConfig.label === 'string' ? localProviderConfig.label.trim().slice(0, 80) : '') || localProviderConfig.provider,
        apiKey: localProviderConfig.apiKey.trim(),
        tierDeclared:
          localProviderConfig.tierDeclared === 'free' || localProviderConfig.tierDeclared === 'paid' || localProviderConfig.tierDeclared === 'unknown'
            ? localProviderConfig.tierDeclared
            : 'unknown',
        baseUrl: normalizedLocalBaseUrl,
        authHeader: normalizedLocalAuthHeader,
        chatPath: localChatPathCheck.normalized,
        customModels: localCustomModels,
        ...(localExtraHeadersCheck.normalized ? { extraHeaders: localExtraHeadersCheck.normalized } : {}),
        supportsTools: localSupportsTools,
        supportsVision: localSupportsVision,
        ...(sanitizedLocalOllamaOptions ? { ollamaOptions: sanitizedLocalOllamaOptions } : {}),
      };
    } else {
      const userByokConfigs = await getUserByokAdapterConfigs(req.user!.id);
      const resolved = resolveEffectiveProviderConfig({
        userByokConfigs,
        requestedProviderKeyId: providerKeyId,
      });

      if (resolved) {
        adapterConfig = resolved;
      } else if (providerKeyId) {
        // Check if an encrypted user key failed decryption specifically so we return 503 with clear error
        const rawRow = await asyncDb.get<Record<string, unknown>>(
          'SELECT * FROM provider_keys WHERE id = ? AND user_id = ?',
          providerKeyId,
          req.user!.id
        );
        if (rawRow) {
          try {
            adapterConfig = resolveAdapterConfigFromRow(rawRow);
          } catch (err) {
            return res.status(503).json({
              error: err instanceof Error ? err.message : MASTER_KEY_MISSING_ERROR,
            });
          }
        }
      }

      if (!adapterConfig) {
        return res.status(400).json({
          error: 'Belum ada API key provider yang terhubung. Tambahkan key di Pengaturan > Provider & Key atau atur key platform di .env.',
        });
      }
      if (adapterConfig.provider === 'ollama') {
        const sanitizedOllama = sanitizeOllamaModelOptions(rawTopLevelOllamaOptions);
        if (sanitizedOllama) {
          adapterConfig = {
            ...adapterConfig,
            ollamaOptions: { ...(adapterConfig.ollamaOptions || {}), ...sanitizedOllama },
          };
        }
      }
    }

    const maxPromptCharsFinal = adapterConfig.provider === 'ollama' ? 1_000_000 : 100_000;
    if (prompt.length > maxPromptCharsFinal) {
      return res.status(400).json({
        error: `Prompt melebihi batas maksimal ${maxPromptCharsFinal.toLocaleString('id-ID')} karakter.`,
      });
    }

    const defaultModelForProvider =
      (getCachedModels(adapterConfig.providerKeyId) || []).find((m) => !m.isNonChat)?.id ||
      adapterConfig.customModels?.[0] ||
      loadModelCatalog().find((e) => e.provider === adapterConfig.provider)?.modelId ||
      '';
    const chosenModel = (typeof modelId === 'string' ? modelId : '').trim() || defaultModelForProvider;
    if (!chosenModel) {
      return res.status(400).json({
        error: 'Model AI belum dipilih. Pilih model pada pemilih model atau Pengaturan terlebih dahulu.',
      });
    }

    // Build ordered fallback candidates strictly from:
    //   (1) user's explicitly configured fallback model ("Model cadangan"), and
    //   (2) cached secondary models on the SAME provider key.
    // Never silently send user prompts/code to unrelated provider keys or call listModels() in the chat hot path.
    const fallbackCandidates: RouteCandidate[] = [];
    if (!localProviderConfig) {
      const seenRoutes = new Set<string>([`${adapterConfig.providerKeyId}::${chosenModel}`]);
      const pushCandidate = (cfg: ProviderAdapterConfig, candModel: string, priority: number) => {
        const k = `${cfg.providerKeyId}::${candModel}`;
        if (seenRoutes.has(k)) return;
        seenRoutes.add(k);
        const cachedMeta = (getCachedModels(cfg.providerKeyId) || []).find((m) => m.id === candModel);
        const caps = getProviderAdapter(cfg.provider).capabilities(candModel, cfg);
        const effectiveToolCalling = cachedMeta?.toolCalling ?? caps.toolCalling;
        const effectiveMaxContext =
          typeof cachedMeta?.maxContext === 'number' ? cachedMeta.maxContext : caps.maxContext;
        fallbackCandidates.push({
          adapterConfig: cfg,
          modelId: candModel,
          priority,
          supportsTools: effectiveToolCalling !== 'no',
          maxContext: effectiveMaxContext,
        });
      };

      // 1) User's explicitly configured fallback model ("Model cadangan") ALWAYS gets highest backup priority (500)
      const userFallbackKeyId = req.user!.fallbackProviderKeyId;
      const userFallbackModelId = req.user!.fallbackModelId;
      if (userFallbackKeyId && userFallbackModelId) {
        if (userFallbackKeyId.startsWith('key_platform_')) {
          const platProvider = userFallbackKeyId.slice('key_platform_'.length) as import('../../src/types').BuiltInProviderId;
          const platCfg = buildPlatformFallbackAdapterConfig(platProvider);
          if (platCfg) {
            pushCandidate(platCfg, userFallbackModelId, 500);
          }
        } else {
          const fbRow = await asyncDb.get<Record<string, unknown>>(
            'SELECT * FROM provider_keys WHERE id = ? AND user_id = ?',
            userFallbackKeyId,
            req.user!.id
          );
          if (fbRow) {
            try {
              pushCandidate(resolveAdapterConfigFromRow(fbRow), userFallbackModelId, 500);
            } catch {
              // Skip undecryptable fallback key
            }
          }
        }
      }

      // 2) Add secondary models from cached discovery for the ACTIVE provider key only (priority 60)
      const activeCached = getCachedModels(adapterConfig.providerKeyId) || [];
      let activeSameKeyAdded = 0;
      for (const m of activeCached) {
        if (m.isNonChat) continue;
        if (activeSameKeyAdded >= 6) break;
        const before = seenRoutes.size;
        pushCandidate(adapterConfig, m.id, 60);
        if (seenRoutes.size > before) activeSameKeyAdded += 1;
      }
    }

    const runtimeBudget = computeRuntimeResourceBudget();
    let pendingAdmittingOnly = 0;
    for (const pid of chatAdmittingProjects) {
      if (pid !== chatAdmissionProjectId && !hasActiveSession(pid)) {
        pendingAdmittingOnly += 1;
      }
    }
    const effectiveConcurrent = getActiveSessionCount() + pendingAdmittingOnly;
    if (!hasActiveSession(req.params.id) && effectiveConcurrent >= runtimeBudget.maxConcurrentAgentSessions) {
      return res.status(429).json({
        error: `Kapasitas sesi AI bersamaan penuh (${effectiveConcurrent}/${runtimeBudget.maxConcurrentAgentSessions}). Tunggu salah satu giliran selesai.`,
        code: 'AGENT_CAPACITY_EXCEEDED',
      });
    }

    // Enforce server-side shared-key daily request/token/cost quotas before executing platform .env fallback turns
    const usesPlatformSharedKey = !localProviderConfig && adapterConfig.providerKeyId.startsWith('key_platform_');
    if (usesPlatformSharedKey) {
      const quotaCheck = await checkAndReserveSharedKeyQuota(req.user!.id);
      if (!quotaCheck.ok) {
        return res.status(429).json({
          error: quotaCheck.error || 'Kuota harian key platform tercapai.',
          code: 'SHARED_KEY_QUOTA_EXCEEDED',
          quota: quotaCheck.summary,
        });
      }
    } else if (!localProviderConfig && fallbackCandidates.some((c) => c.adapterConfig.providerKeyId.startsWith('key_platform_'))) {
      // Strip platform fallback candidates if the user's daily shared-key quota is already exhausted
      const quotaStatus = await getSharedKeyQuotaStatus(req.user!.id);
      const exhausted =
        quotaStatus.requestCount >= quotaStatus.limits.maxRequestsPerDay ||
        quotaStatus.tokensUsed >= quotaStatus.limits.maxTokensPerDay ||
        quotaStatus.estimatedCostUsd >= quotaStatus.limits.maxCostUsdPerDay ||
        (quotaStatus.globalRequestCount ?? 0) >= quotaStatus.limits.globalMaxRequestsPerDay ||
        (quotaStatus.globalTokensUsed ?? 0) >= quotaStatus.limits.globalMaxTokensPerDay ||
        (quotaStatus.globalEstimatedCostUsd ?? 0) >= quotaStatus.limits.globalMaxCostUsdPerDay;
      if (exhausted) {
        for (let idx = fallbackCandidates.length - 1; idx >= 0; idx -= 1) {
          if (fallbackCandidates[idx].adapterConfig.providerKeyId.startsWith('key_platform_')) {
            fallbackCandidates.splice(idx, 1);
          }
        }
      }
    }

    const sessionId = `sess_${crypto.randomUUID().slice(0, 12)}`;

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    let clientClosed = false;
    const heartbeat = setInterval(() => {
      if (!clientClosed && !res.writableEnded) {
        res.write(': ping\n\n');
      }
    }, 15_000);
    heartbeat.unref?.();

    // Client disconnect detaches SSE writer only; the agent turn finishes & persists cleanly.
    // Explicit cancellation is performed via POST /api/projects/:id/chat/stop.
    res.on('close', () => {
      if (!res.writableEnded) {
        clientClosed = true;
        clearInterval(heartbeat);
      }
    });

    let actualRoutedProviderKeyId = adapterConfig.providerKeyId;
    const emit = (event: string, payload: unknown) => {
      if (event === 'done' && payload && typeof payload === 'object' && 'usedProviderKeyId' in payload) {
        const k = (payload as { usedProviderKeyId?: unknown }).usedProviderKeyId;
        if (typeof k === 'string') actualRoutedProviderKeyId = k;
      }
      if (clientClosed || res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    try {
      await ensureBuiltinSkillsSyncedAsync();
      const savedMsg = await runAgentTurn({
        projectId: req.params.id,
        userId: req.user!.id,
        prompt: prompt.trim(),
        mode: mode === 'discuss' ? 'discuss' : 'build',
        imageBase64: validatedImageBase64,
        imageMimeType: validatedImageMimeType,
        adapterConfig,
        modelId: chosenModel,
        fallbackCandidates,
        sessionId,
        skillMode,
        requestedSkillNames: selectedSkillNames,
        disableAllSkills,
        emit,
      });
      const routedToPlatformKey = actualRoutedProviderKeyId.startsWith('key_platform_');
      if (usesPlatformSharedKey || routedToPlatformKey) {
        const usedTokens = (savedMsg.tokensIn || 0) + (savedMsg.tokensOut || 0);
        const unreservedFallbackReq = !usesPlatformSharedKey && routedToPlatformKey ? 1 : 0;
        await recordSharedKeyCompletionUsage(
          req.user!.id,
          usedTokens,
          savedMsg.estimatedCostUsd || 0,
          new Date(),
          unreservedFallbackReq
        ).catch(() => {});
      }
    } catch (err) {
      const allChatSecrets = [
        ...getSecretsToScrub(adapterConfig),
        ...fallbackCandidates.flatMap((c) => getSecretsToScrub(c.adapterConfig)),
      ];
      const msg = scrubSecrets(err instanceof Error ? err.message : String(err), allChatSecrets);
      emit('error', { code: 'UNKNOWN', message: msg });
    } finally {
      clearInterval(heartbeat);
      if (!res.writableEnded) res.end();
    }
    } finally {
      chatAdmittingProjects.delete(chatAdmissionProjectId);
    }
  }));

  app.post('/api/projects/:id/chat/stop', requireAuth, requireProjectOwner, (req: AuthedRequest, res) => {
    const stopped = stopAgentSession(req.params.id);
    return res.json({ ok: true, stopped });
  });

  app.get('/api/projects/:id/chat/approvals', requireAuth, requireProjectOwner, (req: AuthedRequest, res) => {
    const approvals = listPendingApprovalsForProject(req.params.id, req.user!.id);
    return res.json({ approvals });
  });

  app.post('/api/projects/:id/chat/approval', requireAuth, requireProjectOwner, (req: AuthedRequest, res) => {
    const { approvalId, decision } = (req.body || {}) as {
      approvalId?: unknown;
      decision?: unknown;
    };
    if (typeof approvalId !== 'string' || !approvalId.trim()) {
      return res.status(400).json({ error: 'approvalId wajib berupa teks dan tidak boleh kosong.' });
    }
    if (decision !== 'allow' && decision !== 'deny') {
      return res.status(400).json({ error: 'decision wajib berupa "allow" atau "deny".' });
    }
    const result = resolveToolApproval({
      approvalId: approvalId.trim(),
      projectId: req.params.id,
      userId: req.user!.id,
      decision,
    });
    if (!result.ok) {
      const status = result.code === 'APPROVAL_FORBIDDEN' ? 403 : 404;
      return res.status(status).json({ error: result.error, code: result.code });
    }
    return res.json({ ok: true, approvalId: approvalId.trim(), decision });
  });

}
