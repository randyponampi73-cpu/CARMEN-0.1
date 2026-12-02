import { AlertCircle, Camera, ExternalLink, Loader2, Monitor, MousePointerClick, RefreshCw, ShieldCheck, Smartphone, Sparkles, Tablet, Wrench, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { COPY } from '../../i18n';
import { api } from '../../lib/api';
import {
  classifyPreviewHttpResponse,
  createPreviewRequestId,
  logPreviewDiagnostic,
  PREVIEW_CAPTURE_MAX_BYTES,
  PREVIEW_CAPTURE_MAX_WIDTH,
  resolvePreviewBridgeCredentials,
  resolvePreviewFetchCredentials,
  scrubClientPreviewMessage,
  validatePreviewBridgeApiPath,
  validatePreviewBridgeAssetPath,
  validatePreviewCaptureResultMessage,
  type PreviewLifecycleStage,
} from '../../lib/previewState';
import type { BrowserVerificationReport, Locale, VisualSelectedElement } from '../../types';
import { classifyInfrastructureError } from '../../../shared/infraErrors';

interface PreviewPaneProps {
  projectId: string;
  locale: Locale;
  reloadKey: number;
  previewToken?: string;
  previewOrigin?: string;
  runtimeError: string | null;
  isEmptyApp?: boolean;
  isAiWorking?: boolean;
  installingDependencies?: boolean;
  installPackageManager?: 'npm' | 'bun';
  missingPackages?: string[];
  lifecycleState?: 'active' | 'sleeping' | 'waking';
  supportsVision?: boolean;
  onRefresh: () => void;
  onFixWithAi: (errorText: string) => void;
  onApplyVisualEdit?: (
    element: VisualSelectedElement,
    patch: { newText?: string; newClassName?: string }
  ) => Promise<{ ok: boolean; filePath?: string; message: string }>;
  onVisualEditWithAi?: (element: VisualSelectedElement) => void;
  onCaptureScreenshot?: (capture: {
    imageBase64: string;
    imageMimeType: 'image/png' | 'image/jpeg' | 'image/webp';
    width: number;
    height: number;
  }) => void;
  onTokenExpired?: () => Promise<string | null | void> | string | null | void;
  onPreviewStatusChange?: (status: 'ready' | 'error' | 'installing', errorMessage?: string) => void;
}

type ViewportPreset = 'desktop' | 'tablet' | 'mobile';

const PREVIEW_HTML_TIMEOUT_MS = 15_000;
const PREVIEW_IFRAME_LOAD_TIMEOUT_MS = 10_000;
const PREVIEW_BRIDGE_HANDSHAKE_TIMEOUT_MS = 6_000;
const SAFE_REQ_ID_REGEX = /^[a-zA-Z0-9_-]{4,64}$/;

function generateBridgeNonce(): string {
  const bytes = new Uint8Array(16);
  if (typeof window !== 'undefined' && window.crypto?.getRandomValues) {
    window.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function PreviewPane({
  projectId,
  locale,
  reloadKey,
  previewToken,
  previewOrigin = '',
  runtimeError,
  isEmptyApp = false,
  isAiWorking = false,
  installingDependencies = false,
  installPackageManager = 'npm',
  missingPackages = [],
  lifecycleState = 'active',
  supportsVision = false,
  onRefresh,
  onFixWithAi,
  onApplyVisualEdit,
  onVisualEditWithAi,
  onCaptureScreenshot,
  onTokenExpired,
  onPreviewStatusChange,
}: PreviewPaneProps) {
  const t = COPY[locale];
  const [viewport, setViewport] = useState<ViewportPreset>('desktop');
  const [inspectMode, setInspectMode] = useState(false);
  const [capturingScreenshot, setCapturingScreenshot] = useState(false);
  const [captureNotice, setCaptureNotice] = useState<string | null>(null);
  const [selectedElement, setSelectedElement] = useState<VisualSelectedElement | null>(null);
  const [editTextDraft, setEditTextDraft] = useState('');
  const [editClassDraft, setEditClassDraft] = useState('');
  const [applyingVisualEdit, setApplyingVisualEdit] = useState(false);
  const [visualEditFeedback, setVisualEditFeedback] = useState<string | null>(null);
  const [verifyingBrowser, setVerifyingBrowser] = useState(false);
  const [verifyReport, setVerifyReport] = useState<BrowserVerificationReport | null>(null);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [stage, setStage] = useState<PreviewLifecycleStage>(
    isEmptyApp ? 'empty' : installingDependencies ? 'installing' : 'loading_html'
  );
  const [iframeError, setIframeError] = useState<string | null>(null);
  const [errorStatusCode, setErrorStatusCode] = useState<number | null>(null);
  const [iframeLoaded, setIframeLoaded] = useState(false);
  const [srcDocHtml, setSrcDocHtml] = useState<string | null>(null);
  const [renderNonce, setRenderNonce] = useState<string>('');
  const [localInstallMeta, setLocalInstallMeta] = useState<{
    packageManager?: 'npm' | 'bun';
    missingPackages?: string[];
  } | null>(null);

  const iframeRef = useRef<HTMLIFrameElement>(null);
  const bridgeNonceRef = useRef<string>('');
  const previewRequestIdRef = useRef<string>('');
  const pendingCaptureReqIdRef = useRef<string | null>(null);
  const captureTimeoutRef = useRef<number | null>(null);
  const runCounterRef = useRef<number>(0);
  const verifySeqRef = useRef<number>(0);
  const isMountedRef = useRef<boolean>(true);
  const loadStartMsRef = useRef<number>(0);
  const readyNotifiedRef = useRef<boolean>(false);

  // Keep volatile token/callbacks in refs so background token rotation or workspace reloads
  // never tear down an already-rendered preview iframe.
  const previewTokenRef = useRef<string | undefined>(previewToken);
  const onTokenExpiredRef = useRef(onTokenExpired);
  const onPreviewStatusChangeRef = useRef(onPreviewStatusChange);
  const onCaptureScreenshotRef = useRef(onCaptureScreenshot);
  const lifecycleStateRef = useRef(lifecycleState);
  const copyRef = useRef(t);

  useEffect(() => {
    previewTokenRef.current = previewToken;
  }, [previewToken]);

  useEffect(() => {
    onTokenExpiredRef.current = onTokenExpired;
  }, [onTokenExpired]);

  useEffect(() => {
    onPreviewStatusChangeRef.current = onPreviewStatusChange;
  }, [onPreviewStatusChange]);

  useEffect(() => {
    onCaptureScreenshotRef.current = onCaptureScreenshot;
  }, [onCaptureScreenshot]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (captureTimeoutRef.current !== null) {
        window.clearTimeout(captureTimeoutRef.current);
        captureTimeoutRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    lifecycleStateRef.current = lifecycleState;
  }, [lifecycleState]);

  useEffect(() => {
    copyRef.current = t;
  }, [t]);

  const normalizedOrigin = previewOrigin ? previewOrigin.replace(/\/+$/, '') : '';
  const previewBasePath = `${normalizedOrigin}/preview/${projectId}/`;

  useEffect(() => {
    const runId = ++runCounterRef.current;
    let cancelled = false;
    const controller = new AbortController();
    const isStale = () => cancelled || runCounterRef.current !== runId;

    // Clear stale screenshot capture / inspector / verify state on reload or project switch
    pendingCaptureReqIdRef.current = null;
    if (captureTimeoutRef.current !== null) {
      window.clearTimeout(captureTimeoutRef.current);
      captureTimeoutRef.current = null;
    }

    if (isEmptyApp) {
      queueMicrotask(() => {
        if (isStale()) return;
        setStage('empty');
        setSrcDocHtml(null);
        setIframeError(null);
        setErrorStatusCode(null);
        setIframeLoaded(false);
        setLocalInstallMeta(null);
        setCapturingScreenshot(false);
        setSelectedElement(null);
        setInspectMode(false);
        readyNotifiedRef.current = false;
      });
      return () => {
        cancelled = true;
        controller.abort();
      };
    }

    if (installingDependencies) {
      queueMicrotask(() => {
        if (isStale()) return;
        setStage('installing');
        setSrcDocHtml(null);
        setIframeError(null);
        setErrorStatusCode(null);
        setIframeLoaded(false);
        setCapturingScreenshot(false);
        setSelectedElement(null);
        setInspectMode(false);
        readyNotifiedRef.current = false;
      });
      return () => {
        cancelled = true;
        controller.abort();
      };
    }

    const nonce = generateBridgeNonce();
    const reqId = createPreviewRequestId();
    bridgeNonceRef.current = nonce;
    previewRequestIdRef.current = reqId;
    loadStartMsRef.current = Date.now();
    readyNotifiedRef.current = false;

    queueMicrotask(() => {
      if (isStale()) return;
      setRenderNonce(nonce);
      setStage('loading_html');
      setSrcDocHtml(null);
      setIframeError(null);
      setErrorStatusCode(null);
      setIframeLoaded(false);
      setLocalInstallMeta(null);
      setCapturingScreenshot(false);
      setSelectedElement(null);
      setInspectMode(false);
    });

    const fetchCredentials = resolvePreviewFetchCredentials(normalizedOrigin, window.location.origin);

    const fetchPreviewOnce = async (tokenOverride?: string): Promise<Response> => {
      const activeToken = tokenOverride ?? previewTokenRef.current;
      const headers: Record<string, string> = {
        'X-Carmen-Preview-Bridge-Nonce': nonce,
        'X-Carmen-Preview-Parent-Origin': window.location.origin,
        'X-Carmen-Preview-Request-Id': reqId,
      };
      if (activeToken) {
        headers['X-Carmen-Preview-Token'] = activeToken;
      }

      const timeoutHandle = window.setTimeout(() => controller.abort(), PREVIEW_HTML_TIMEOUT_MS);
      try {
        return await fetch(`${previewBasePath}?v=${reloadKey}`, {
          method: 'GET',
          headers,
          credentials: fetchCredentials,
          cache: 'no-store',
          signal: controller.signal,
        });
      } finally {
        window.clearTimeout(timeoutHandle);
      }
    };

    const failWithError = (message: string, statusCode: number | null, reason: string) => {
      if (isStale()) return;
      const clean = scrubClientPreviewMessage(message).slice(0, 400);
      setStage('error');
      setSrcDocHtml(null);
      setIframeLoaded(false);
      setIframeError(clean);
      setErrorStatusCode(statusCode);
      logPreviewDiagnostic({
        projectId,
        previewRequestId: reqId,
        stage: 'error',
        event: 'html_load_failed',
        status: statusCode ?? undefined,
        durationMs: Date.now() - loadStartMsRef.current,
        lifecycleState: lifecycleStateRef.current,
        reason,
      });
      onPreviewStatusChangeRef.current?.('error', clean);
    };

    const loadPreviewHtml = async () => {
      logPreviewDiagnostic({
        projectId,
        previewRequestId: reqId,
        stage: 'loading_html',
        event: 'html_fetch_start',
        lifecycleState: lifecycleStateRef.current,
      });

      try {
        let resp = await fetchPreviewOnce();
        if (isStale()) return;

        let body = await resp.text();
        if (isStale()) return;

        let classified = classifyPreviewHttpResponse({
          status: resp.status,
          redirected: resp.redirected,
          url: resp.url,
          contentType: resp.headers.get('content-type') || '',
          body,
          installingHeader: resp.headers.get('x-carmen-preview-installing'),
          previewBasePath,
        });

        // Bounded 1-shot inline token recovery for 401/403 — never triggers an infinite reloadKey loop
        if (classified.kind === 'auth_failed' && onTokenExpiredRef.current) {
          logPreviewDiagnostic({
            projectId,
            previewRequestId: reqId,
            stage: 'loading_html',
            event: 'token_recovery_attempt',
            status: classified.status,
            durationMs: Date.now() - loadStartMsRef.current,
            reason: classified.code,
          });
          const refreshed = await onTokenExpiredRef.current();
          if (isStale()) return;
          if (typeof refreshed === 'string' && refreshed.trim()) {
            previewTokenRef.current = refreshed.trim();
            resp = await fetchPreviewOnce(refreshed.trim());
            if (isStale()) return;
            body = await resp.text();
            if (isStale()) return;
            classified = classifyPreviewHttpResponse({
              status: resp.status,
              redirected: resp.redirected,
              url: resp.url,
              contentType: resp.headers.get('content-type') || '',
              body,
              installingHeader: resp.headers.get('x-carmen-preview-installing'),
              previewBasePath,
            });
          }
        }

        if (classified.kind === 'installing') {
          setStage('installing');
          setSrcDocHtml(null);
          setIframeError(null);
          setErrorStatusCode(null);
          setLocalInstallMeta({
            packageManager: classified.packageManager,
            missingPackages: classified.missingPackages,
          });
          logPreviewDiagnostic({
            projectId,
            previewRequestId: reqId,
            stage: 'installing',
            event: 'deps_installing_202',
            status: classified.status,
            durationMs: Date.now() - loadStartMsRef.current,
            installStatus: 'installing',
          });
          onPreviewStatusChangeRef.current?.('installing');
          return;
        }

        if (classified.kind === 'auth_failed') {
          failWithError(classified.message, classified.status, `auth_failed:${classified.code}`);
          return;
        }

        if (classified.kind === 'proxy_redirect') {
          failWithError(classified.message, classified.status, 'proxy_redirect');
          return;
        }

        if (classified.kind === 'non_html_error') {
          failWithError(classified.message, classified.status, `http_${classified.status}`);
          return;
        }

        if (classified.kind === 'html_error') {
          failWithError(classified.fallbackMessage, classified.status, `html_error_${classified.status}`);
          return;
        }

        logPreviewDiagnostic({
          projectId,
          previewRequestId: reqId,
          stage: 'mounting_iframe',
          event: 'html_fetch_ok',
          status: classified.status,
          durationMs: Date.now() - loadStartMsRef.current,
          lifecycleState: resp.headers.get('x-carmen-preview-state') || lifecycleStateRef.current,
        });

        setStage('mounting_iframe');
        setSrcDocHtml(classified.html);

        // Sync path-scoped HttpOnly preview cookie silently for new-tab launch (never exposed in URL)
        const activeToken = previewTokenRef.current;
        void fetch(`${previewBasePath}session`, {
          method: 'POST',
          credentials: 'include',
          headers: activeToken ? { 'X-Carmen-Preview-Token': activeToken } : undefined,
        }).catch(() => {});
      } catch (err) {
        if (isStale()) return;
        const isAbort = err instanceof DOMException && err.name === 'AbortError';
        if (isAbort && cancelled) return;
        const msg = isAbort
          ? copyRef.current.previewHtmlTimeout
          : err instanceof Error
            ? err.message
            : copyRef.current.previewLoadTimeout;
        failWithError(msg, null, isAbort ? 'html_fetch_timeout' : 'html_fetch_network_error');
      }
    };

    void loadPreviewHtml();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [reloadKey, projectId, previewBasePath, normalizedOrigin, isEmptyApp, installingDependencies]);

  // Deterministic bounded mount/bridge timeouts: never leave an indefinite spinner or trigger infinite reloads
  useEffect(() => {
    if (stage !== 'mounting_iframe') return;
    const timeoutMs = iframeLoaded ? PREVIEW_BRIDGE_HANDSHAKE_TIMEOUT_MS : PREVIEW_IFRAME_LOAD_TIMEOUT_MS;
    const timeoutMessage = iframeLoaded ? copyRef.current.previewBridgeTimeout : copyRef.current.previewLoadTimeout;
    const timeoutReason = iframeLoaded ? 'bridge_handshake_timeout' : 'iframe_onload_timeout';

    const timer = window.setTimeout(() => {
      setStage('error');
      setSrcDocHtml(null);
      setIframeLoaded(false);
      setIframeError((prev) => prev || timeoutMessage);
      logPreviewDiagnostic({
        projectId,
        previewRequestId: previewRequestIdRef.current,
        stage: 'error',
        event: 'preview_timeout',
        durationMs: Date.now() - loadStartMsRef.current,
        lifecycleState: lifecycleStateRef.current,
        reason: timeoutReason,
      });
      onPreviewStatusChangeRef.current?.('error', timeoutMessage);
    }, timeoutMs);

    return () => window.clearTimeout(timer);
  }, [stage, iframeLoaded, projectId]);

  useEffect(() => {
    const bridgeCredentials = resolvePreviewBridgeCredentials();
    const bridgeAbort = new AbortController();

    function handleMessage(event: MessageEvent) {
      if (!iframeRef.current || event.source !== iframeRef.current.contentWindow) return;
      const expectedOrigins = new Set<string>(['null', window.location.origin]);
      if (normalizedOrigin) expectedOrigins.add(normalizedOrigin);
      if (!expectedOrigins.has(event.origin)) return;

      const data = event.data as
        | {
            type?: string;
            projectId?: string;
            bridgeNonce?: string;
            message?: string;
            status?: number;
            code?: string;
            reqId?: string;
            apiPath?: string;
            assetPath?: string;
            method?: string;
            headers?: Record<string, unknown>;
            body?: string;
            mountTimeMs?: number;
          }
        | null
        | undefined;
      if (!data || typeof data !== 'object' || Array.isArray(data)) return;
      if (data.projectId !== projectId) return;

      const activeNonce = bridgeNonceRef.current;
      if (!activeNonce || data.bridgeNonce !== activeNonce) return;

      const replyOrigin = event.origin !== 'null' ? event.origin : '*';
      const replyBase = { projectId, bridgeNonce: activeNonce };
      const activeToken = previewTokenRef.current;

      if (data.type === 'carmen-preview-asset' && typeof data.reqId === 'string' && typeof data.assetPath === 'string') {
        const reqId = data.reqId;
        if (!SAFE_REQ_ID_REGEX.test(reqId)) return;
        const replyTarget = iframeRef.current?.contentWindow;
        const validatedAsset = validatePreviewBridgeAssetPath({
          rawAssetPath: data.assetPath,
          previewBasePath,
          currentWindowOrigin: window.location.origin,
        });
        if (!validatedAsset.ok) {
          replyTarget?.postMessage({ ...replyBase, type: 'carmen-preview-asset-result', reqId, ok: false, status: 400 }, replyOrigin);
          return;
        }
        if (!activeToken) {
          replyTarget?.postMessage({ ...replyBase, type: 'carmen-preview-asset-result', reqId, ok: false, status: 401 }, replyOrigin);
          return;
        }
        const headers: Record<string, string> = {
          'X-Carmen-Preview-Token': activeToken,
          'X-Carmen-Preview-Bridge': '1',
        };
        void fetch(validatedAsset.targetUrl, {
          headers,
          credentials: bridgeCredentials,
          redirect: 'manual',
          signal: bridgeAbort.signal,
        })
          .then(async (resp) => {
            if (bridgeAbort.signal.aborted || bridgeNonceRef.current !== activeNonce) return;
            if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
              iframeRef.current?.contentWindow?.postMessage(
                { ...replyBase, type: 'carmen-preview-asset-result', reqId, ok: false, status: 403 },
                replyOrigin
              );
              return;
            }
            const ct = resp.headers.get('content-type') || '';
            if (!resp.ok || !ct.startsWith('image/')) {
              iframeRef.current?.contentWindow?.postMessage(
                { ...replyBase, type: 'carmen-preview-asset-result', reqId, ok: false, status: resp.status },
                replyOrigin
              );
              return;
            }
            const blob = await resp.blob();
            if (bridgeAbort.signal.aborted || bridgeNonceRef.current !== activeNonce) return;
            if (blob.size > 1024 * 1024) {
              iframeRef.current?.contentWindow?.postMessage(
                { ...replyBase, type: 'carmen-preview-asset-result', reqId, ok: false, status: 413 },
                replyOrigin
              );
              return;
            }
            const reader = new FileReader();
            reader.onload = () => {
              if (bridgeAbort.signal.aborted || bridgeNonceRef.current !== activeNonce) return;
              iframeRef.current?.contentWindow?.postMessage(
                {
                  ...replyBase,
                  type: 'carmen-preview-asset-result',
                  reqId,
                  ok: true,
                  status: resp.status,
                  dataUrl: typeof reader.result === 'string' ? reader.result : '',
                },
                replyOrigin
              );
            };
            reader.onerror = () => {
              if (bridgeAbort.signal.aborted || bridgeNonceRef.current !== activeNonce) return;
              iframeRef.current?.contentWindow?.postMessage(
                { ...replyBase, type: 'carmen-preview-asset-result', reqId, ok: false, status: 500 },
                replyOrigin
              );
            };
            reader.readAsDataURL(blob);
          })
          .catch(() => {
            if (bridgeAbort.signal.aborted || bridgeNonceRef.current !== activeNonce) return;
            iframeRef.current?.contentWindow?.postMessage(
              { ...replyBase, type: 'carmen-preview-asset-result', reqId, ok: false },
              replyOrigin
            );
          });
        return;
      }

      if (data.type === 'carmen-preview-fetch' && typeof data.reqId === 'string' && typeof data.apiPath === 'string') {
        const reqId = data.reqId;
        if (!SAFE_REQ_ID_REGEX.test(reqId)) return;
        const method = String(data.method || 'GET').toUpperCase();
        const safeMethod = ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'HEAD'].includes(method);
        const validatedApi = validatePreviewBridgeApiPath({
          rawApiPath: data.apiPath,
          previewBasePath,
          currentWindowOrigin: window.location.origin,
        });
        const replyTarget = iframeRef.current?.contentWindow;
        if (!validatedApi.ok || !safeMethod) {
          replyTarget?.postMessage(
            { ...replyBase, type: 'carmen-preview-fetch-result', reqId, error: 'Path atau metode API pratinjau tidak diizinkan.' },
            replyOrigin
          );
          return;
        }
        if (!activeToken) {
          replyTarget?.postMessage(
            { ...replyBase, type: 'carmen-preview-fetch-result', reqId, error: 'Token pratinjau tidak tersedia.' },
            replyOrigin
          );
          return;
        }
        const targetUrl = validatedApi.targetUrl;
        const hasBody = typeof data.body === 'string' && method !== 'GET' && method !== 'HEAD';
        const headers: Record<string, string> = {};
        if (data.headers && typeof data.headers === 'object' && !Array.isArray(data.headers)) {
          for (const [rawKey, rawVal] of Object.entries(data.headers as Record<string, unknown>)) {
            const lower = String(rawKey || '').trim().toLowerCase();
            if (!lower || lower === 'cookie' || lower === 'origin' || lower === 'host' || lower.startsWith('x-carmen-')) {
              continue;
            }
            const allowed =
              lower === 'authorization' ||
              lower === 'accept' ||
              lower === 'x-requested-with' ||
              lower === 'content-type' ||
              lower.startsWith('x-app-');
            if (!allowed) continue;
            const cleanedVal = String(rawVal ?? '').replace(/[\r\n]/g, '').slice(0, 2048);
            if (cleanedVal) headers[lower] = cleanedVal;
          }
        }
        headers['X-Carmen-Preview-Token'] = activeToken;
        headers['X-Carmen-Preview-Bridge'] = '1';
        if (hasBody && !headers['content-type']) headers['content-type'] = 'application/json';

        const MAX_BINARY_BRIDGE_BYTES = 5 * 1024 * 1024;
        const isTextLike = (ct: string) =>
          !ct ||
          /^text\//i.test(ct) ||
          /json|xml|javascript|ecmascript|svg|csv|form-urlencoded/i.test(ct);

        void fetch(targetUrl, {
          method,
          credentials: bridgeCredentials,
          redirect: 'manual',
          headers,
          body: hasBody ? data.body : undefined,
          signal: bridgeAbort.signal,
        })
          .then(async (resp) => {
            if (bridgeAbort.signal.aborted || bridgeNonceRef.current !== activeNonce) return;
            if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
              iframeRef.current?.contentWindow?.postMessage(
                {
                  ...replyBase,
                  type: 'carmen-preview-fetch-result',
                  reqId,
                  error: 'Redirect pada bridge API pratinjau tidak diizinkan.',
                },
                replyOrigin
              );
              return;
            }
            const contentType = resp.headers.get('content-type') || 'application/json';
            if (isTextLike(contentType)) {
              const text = await resp.text();
              if (bridgeAbort.signal.aborted || bridgeNonceRef.current !== activeNonce) return;
              iframeRef.current?.contentWindow?.postMessage(
                {
                  ...replyBase,
                  type: 'carmen-preview-fetch-result',
                  reqId,
                  status: resp.status,
                  contentType,
                  body: text,
                  isBase64: false,
                },
                replyOrigin
              );
              return;
            }

            const buf = await resp.arrayBuffer();
            if (bridgeAbort.signal.aborted || bridgeNonceRef.current !== activeNonce) return;
            if (buf.byteLength > MAX_BINARY_BRIDGE_BYTES) {
              iframeRef.current?.contentWindow?.postMessage(
                {
                  ...replyBase,
                  type: 'carmen-preview-fetch-result',
                  reqId,
                  error: `Respons biner melebihi batas pratinjau (${Math.round(MAX_BINARY_BRIDGE_BYTES / (1024 * 1024))} MB).`,
                },
                replyOrigin
              );
              return;
            }
            const bytes = new Uint8Array(buf);
            let bin = '';
            const chunk = 0x8000;
            for (let i = 0; i < bytes.length; i += chunk) {
              bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
            }
            iframeRef.current?.contentWindow?.postMessage(
              {
                ...replyBase,
                type: 'carmen-preview-fetch-result',
                reqId,
                status: resp.status,
                contentType,
                body: btoa(bin),
                isBase64: true,
              },
              replyOrigin
            );
          })
          .catch((err) => {
            if (bridgeAbort.signal.aborted || bridgeNonceRef.current !== activeNonce) return;
            iframeRef.current?.contentWindow?.postMessage(
              {
                ...replyBase,
                type: 'carmen-preview-fetch-result',
                reqId,
                error: err instanceof Error ? scrubClientPreviewMessage(err.message) : 'Preview API fetch failed',
              },
              replyOrigin
            );
          });
        return;
      }

      if (data.type === 'carmen-preview-ready') {
        setStage('ready');
        logPreviewDiagnostic({
          projectId,
          previewRequestId: previewRequestIdRef.current,
          stage: 'ready',
          event: 'bridge_ready',
          durationMs: Date.now() - loadStartMsRef.current,
          lifecycleState: lifecycleStateRef.current,
        });
        if (!readyNotifiedRef.current) {
          readyNotifiedRef.current = true;
          onPreviewStatusChangeRef.current?.('ready');
        }
        return;
      }

      if (data.type === 'carmen-preview-element-selected') {
        const raw = data as unknown as {
          element?: {
            tagName?: string;
            id?: string;
            className?: string;
            text?: string;
            selector?: string;
            computedStyles?: Record<string, string>;
          };
          tagName?: string;
          id?: string;
          className?: string;
          text?: string;
          selector?: string;
          computedStyles?: Record<string, string>;
        };
        const el = raw.element && typeof raw.element === 'object' ? raw.element : raw;
        const selected: VisualSelectedElement = {
          tagName: String(el.tagName || 'div'),
          id: String(el.id || ''),
          className: String(el.className || ''),
          text: String(el.text || ''),
          selector: String(el.selector || el.tagName || 'div'),
          computedStyles: el.computedStyles || {},
        };
        setSelectedElement(selected);
        setEditTextDraft(selected.text);
        setEditClassDraft(selected.className);
        setVisualEditFeedback(null);
        setInspectMode(false);
        return;
      }

      if (data.type === 'carmen-preview-capture-result') {
        const expectedReqId = pendingCaptureReqIdRef.current;
        if (!expectedReqId) return;
        const validated = validatePreviewCaptureResultMessage({
          eventOrigin: event.origin,
          allowedOrigins: expectedOrigins,
          expectedProjectId: projectId,
          expectedNonce: activeNonce,
          expectedReqId,
          data,
        });
        if (!validated.ok) {
          // Only clear pending state if this reply actually carried our pending reqId (ignore forged/stale frames).
          if (typeof data.reqId === 'string' && data.reqId === expectedReqId && activeNonce && data.bridgeNonce === activeNonce) {
            pendingCaptureReqIdRef.current = null;
            if (captureTimeoutRef.current !== null) {
              window.clearTimeout(captureTimeoutRef.current);
              captureTimeoutRef.current = null;
            }
            setCapturingScreenshot(false);
            setCaptureNotice(validated.error);
          }
          return;
        }
        pendingCaptureReqIdRef.current = null;
        if (captureTimeoutRef.current !== null) {
          window.clearTimeout(captureTimeoutRef.current);
          captureTimeoutRef.current = null;
        }
        setCapturingScreenshot(false);
        setCaptureNotice(null);
        onCaptureScreenshotRef.current?.({
          imageBase64: validated.imageBase64,
          imageMimeType: validated.imageMimeType,
          width: validated.width,
          height: validated.height,
        });
        return;
      }

      if (data.type !== 'carmen-preview-error') return;

      if (typeof data.message === 'string' && data.message.trim()) {
        const clean = scrubClientPreviewMessage(data.message.trim()).slice(0, 400);
        const statusNum = typeof data.status === 'number' ? data.status : null;
        setStage('error');
        setIframeError(clean);
        setErrorStatusCode(statusNum);
        logPreviewDiagnostic({
          projectId,
          previewRequestId: previewRequestIdRef.current,
          stage: 'error',
          event: 'bridge_error',
          status: statusNum ?? undefined,
          durationMs: Date.now() - loadStartMsRef.current,
          lifecycleState: lifecycleStateRef.current,
          reason: data.code || clean,
        });
        void api.reportPreviewError(projectId, clean).catch(() => {});
        onPreviewStatusChangeRef.current?.('error', clean);
      }
    }
    window.addEventListener('message', handleMessage);
    return () => {
      bridgeAbort.abort();
      window.removeEventListener('message', handleMessage);
    };
  }, [projectId, normalizedOrigin, previewBasePath]);

  useEffect(() => {
    if (!iframeRef.current?.contentWindow || stage !== 'ready') return;
    iframeRef.current.contentWindow.postMessage(
      {
        projectId,
        bridgeNonce: bridgeNonceRef.current,
        type: 'carmen-preview-inspect-mode',
        enabled: inspectMode,
      },
      '*'
    );
  }, [inspectMode, stage, projectId]);

  async function handleSaveVisualEdit(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedElement || !onApplyVisualEdit || applyingVisualEdit) return;
    setApplyingVisualEdit(true);
    setVisualEditFeedback(null);
    try {
      const res = await onApplyVisualEdit(selectedElement, {
        newText: editTextDraft !== selectedElement.text ? editTextDraft : undefined,
        newClassName: editClassDraft !== selectedElement.className ? editClassDraft : undefined,
      });
      setVisualEditFeedback(res.message);
      if (res.ok) {
        setSelectedElement((prev) =>
          prev ? { ...prev, text: editTextDraft, className: editClassDraft } : null
        );
      }
    } catch (err) {
      setVisualEditFeedback(err instanceof Error ? err.message : 'Gagal menerapkan edit visual.');
    } finally {
      setApplyingVisualEdit(false);
    }
  }

  function handleTriggerScreenshotCapture() {
    if (!supportsVision) {
      setCaptureNotice(t.capturePreviewNoVision);
      return;
    }
    if (capturingScreenshot || stage !== 'ready' || !iframeRef.current?.contentWindow || !bridgeNonceRef.current) {
      return;
    }
    const reqId = `cap_${createPreviewRequestId()}`;
    pendingCaptureReqIdRef.current = reqId;
    setCapturingScreenshot(true);
    setCaptureNotice(null);
    if (captureTimeoutRef.current !== null) {
      window.clearTimeout(captureTimeoutRef.current);
    }
    captureTimeoutRef.current = window.setTimeout(() => {
      if (pendingCaptureReqIdRef.current === reqId) {
        pendingCaptureReqIdRef.current = null;
        captureTimeoutRef.current = null;
        setCapturingScreenshot(false);
        setCaptureNotice(
          locale === 'id'
            ? 'Tangkapan layar pratinjau melewati batas waktu. Coba muat ulang pratinjau.'
            : 'Preview screenshot timed out. Try refreshing the preview.'
        );
      }
    }, 10_000);
    iframeRef.current.contentWindow.postMessage(
      {
        projectId,
        bridgeNonce: bridgeNonceRef.current,
        type: 'carmen-preview-capture',
        reqId,
        maxWidth: PREVIEW_CAPTURE_MAX_WIDTH,
        maxBytes: PREVIEW_CAPTURE_MAX_BYTES,
      },
      '*'
    );
  }

  useEffect(() => {
    const seq = ++verifySeqRef.current;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled || verifySeqRef.current !== seq) return;
      setVerifyReport(null);
      setVerifyError(null);
      setVerifyingBrowser(false);
    });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  async function handleVerifyBrowser() {
    if (verifyingBrowser || isEmptyApp) return;
    const seq = ++verifySeqRef.current;
    setVerifyingBrowser(true);
    setVerifyError(null);
    try {
      const res = await api.verifyProjectBrowser(projectId, { routePath: '/' });
      if (!isMountedRef.current || verifySeqRef.current !== seq) return;
      setVerifyReport(res.report);
    } catch (err) {
      if (!isMountedRef.current || verifySeqRef.current !== seq) return;
      setVerifyError(
        err instanceof Error
          ? err.message
          : locale === 'id'
            ? 'Gagal menjalankan verifikasi browser.'
            : 'Browser verification failed.'
      );
    } finally {
      if (isMountedRef.current && verifySeqRef.current === seq) {
        setVerifyingBrowser(false);
      }
    }
  }

  const effectiveInstalling = installingDependencies || stage === 'installing';
  const effectivePackageManager = localInstallMeta?.packageManager ?? installPackageManager;
  const effectiveMissingPackages =
    localInstallMeta?.missingPackages && localInstallMeta.missingPackages.length > 0
      ? localInstallMeta.missingPackages
      : missingPackages;
  const isLoadingOverlayVisible =
    !isEmptyApp &&
    !effectiveInstalling &&
    (stage === 'loading_html' || (stage === 'mounting_iframe' && !iframeLoaded));
  const activeError = iframeError || runtimeError;
  const activeErrorInfra = activeError ? classifyInfrastructureError(activeError) : null;
  const isInfraError = Boolean(activeErrorInfra?.isInfrastructure);
  const showFullErrorStage = Boolean(
    activeError && !effectiveInstalling && !isEmptyApp && stage !== 'ready' && !isLoadingOverlayVisible
  );

  const frameClass =
    viewport === 'mobile'
      ? 'w-[390px] max-w-full h-[760px] max-h-full rounded-[8px] border border-[var(--border)] bg-[var(--bg)]'
      : viewport === 'tablet'
        ? 'w-[768px] max-w-full h-full rounded-[8px] border border-[var(--border)] bg-[var(--bg)]'
        : 'w-full h-full bg-[var(--bg)]';

  return (
    <div data-preview-state={effectiveInstalling ? 'installing' : isEmptyApp ? 'empty' : stage} className="h-full flex flex-col bg-[var(--bg)]">
      {/* Preview Toolbar */}
      <div className="h-10 sm:h-9 px-2.5 sm:px-3 border-b border-[var(--border)] bg-[var(--surface)] flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <button
            type="button"
            onClick={onRefresh}
            aria-label={t.refreshPreviewAria}
            title={t.refreshPreviewTitle}
            className="h-8 w-8 sm:h-7 sm:w-7 rounded-[6px] text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--surface-2)] flex items-center justify-center shrink-0 cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" strokeWidth={1.5} />
          </button>
          <div
            title={t.previewIsolationTooltip}
            className="h-7 px-2 sm:px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface-2)] text-[12px] font-mono text-[var(--text-muted)] flex items-center gap-1.5 truncate max-w-[200px] sm:max-w-[320px]"
          >
            <ShieldCheck className="w-3.5 h-3.5 text-[var(--success-text)] shrink-0" strokeWidth={1.5} />
            <span className="truncate">/preview/{projectId}/</span>
          </div>
          {lifecycleState === 'sleeping' && (
            <span className="hidden md:inline-flex h-6 px-2 items-center rounded-[4px] border border-[var(--border)] bg-[var(--surface-2)] text-[11px] text-[var(--text-muted)]">
              {t.previewSleepingBadge}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {!isEmptyApp && !effectiveInstalling && (
            <button
              type="button"
              disabled={verifyingBrowser}
              aria-label={locale === 'id' ? 'Uji Browser' : 'Verify App'}
              onClick={() => void handleVerifyBrowser()}
              title={
                locale === 'id'
                  ? 'Uji aplikasi secara terisolasi di Headless Chromium (console, pageerror, blank root, responsif)'
                  : 'Verify app in isolated Headless Chromium (console, pageerror, blank root, responsive)'
              }
              className={`h-7 px-2 rounded-[6px] border text-[12px] font-medium flex items-center gap-1.5 cursor-pointer disabled:opacity-50 ${
                verifyReport?.status === 'PASS'
                  ? 'border-[var(--success)] bg-[var(--surface-2)] text-[var(--success-text)]'
                  : verifyReport?.status === 'FAIL'
                    ? 'border-[var(--error)] bg-[var(--surface-2)] text-[var(--error-text)]'
                    : 'border-[var(--border)] bg-[var(--surface-2)] text-[var(--text-muted)] hover:text-[var(--text)]'
              }`}
            >
              {verifyingBrowser ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={1.6} />
              ) : (
                <ShieldCheck className="w-3.5 h-3.5" strokeWidth={1.6} />
              )}
              <span className="hidden md:inline">
                {locale === 'id' ? 'Uji Browser' : 'Verify App'}
              </span>
            </button>
          )}
          {(onApplyVisualEdit || onVisualEditWithAi) && stage === 'ready' && !isEmptyApp && (
            <button
              type="button"
              aria-pressed={inspectMode}
              aria-label={locale === 'id' ? 'Inspeksi elemen visual' : 'Inspect visual element'}
              onClick={() => setInspectMode((v) => !v)}
              title={locale === 'id' ? 'Pilih elemen di pratinjau untuk edit visual' : 'Select element in preview for visual editing'}
              className={`h-7 px-2 rounded-[6px] border text-[12px] font-medium flex items-center gap-1.5 cursor-pointer ${
                inspectMode
                  ? 'border-[var(--accent)] bg-[var(--accent)] text-white'
                  : 'border-[var(--border)] bg-[var(--surface-2)] text-[var(--text-muted)] hover:text-[var(--text)]'
              }`}
            >
              <MousePointerClick className="w-3.5 h-3.5" strokeWidth={1.6} />
              <span className="hidden md:inline">{locale === 'id' ? 'Inspeksi' : 'Inspect'}</span>
            </button>
          )}
          {onCaptureScreenshot && stage === 'ready' && !isEmptyApp && (
            <button
              type="button"
              aria-disabled={!supportsVision}
              aria-label={t.capturePreviewLabel}
              disabled={capturingScreenshot}
              onClick={handleTriggerScreenshotCapture}
              title={supportsVision ? t.capturePreviewTitle : t.capturePreviewNoVision}
              className={`h-7 px-2 rounded-[6px] border text-[12px] font-medium flex items-center gap-1.5 ${
                supportsVision
                  ? 'border-[var(--border)] bg-[var(--surface-2)] text-[var(--text-muted)] hover:text-[var(--text)] cursor-pointer disabled:opacity-50'
                  : 'border-[var(--border)] bg-[var(--surface-2)] text-[var(--text-muted)] opacity-55 cursor-not-allowed'
              }`}
            >
              {capturingScreenshot ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={1.6} />
              ) : (
                <Camera className="w-3.5 h-3.5" strokeWidth={1.6} />
              )}
              <span className="hidden md:inline">{t.capturePreviewLabel}</span>
            </button>
          )}
          <div
            role="group"
            aria-label={t.previewViewportAria}
            className="hidden sm:inline-flex items-center rounded-[6px] border border-[var(--border)] bg-[var(--surface-2)] p-0.5"
          >
            {(
              [
                ['desktop', Monitor, 'Desktop'],
                ['tablet', Tablet, 'Tablet'],
                ['mobile', Smartphone, 'Mobile'],
              ] as const
            ).map(([id, Icon, label]) => (
              <button
                key={id}
                type="button"
                aria-label={label}
                title={label}
                aria-pressed={viewport === id}
                onClick={() => setViewport(id)}
                className={`h-7 w-7 rounded-[6px] flex items-center justify-center cursor-pointer ${
                  viewport === id
                    ? 'bg-[var(--surface)] text-[var(--text)] border border-[var(--border)]'
                    : 'text-[var(--text-muted)] hover:text-[var(--text)]'
                }`}
              >
                <Icon className="w-3.5 h-3.5" strokeWidth={1.5} />
              </button>
            ))}
          </div>

          <a
            href={previewBasePath}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => {
              const activeToken = previewTokenRef.current;
              if (activeToken) {
                void fetch(`${previewBasePath}session`, {
                  method: 'POST',
                  credentials: 'include',
                  headers: { 'X-Carmen-Preview-Token': activeToken },
                }).catch(() => {});
              }
            }}
            aria-label={t.openPreviewNewTabAria}
            title={t.openPreviewNewTabTitle}
            className="h-8 w-8 sm:h-7 sm:w-7 rounded-[6px] text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--surface-2)] flex items-center justify-center"
          >
            <ExternalLink className="w-3.5 h-3.5" strokeWidth={1.5} />
          </a>
        </div>
      </div>

      {(verifyReport || verifyError) && (
        <div
          role={verifyReport?.status === 'FAIL' || verifyError ? 'alert' : 'status'}
          className={`px-3 py-2 border-b text-[12px] shrink-0 space-y-1.5 ${
            verifyError || verifyReport?.status === 'FAIL'
              ? 'border-[var(--error)] bg-[var(--surface)]'
              : verifyReport?.status === 'BLOCKED'
                ? 'border-[var(--warning)] bg-[var(--surface-2)]'
                : 'border-[var(--success)] bg-[var(--surface-2)]'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span
                className={`px-1.5 py-0.5 rounded font-mono text-[10px] font-semibold border shrink-0 ${
                  verifyError || verifyReport?.status === 'FAIL'
                    ? 'border-[var(--error)] text-[var(--error-text)]'
                    : verifyReport?.status === 'BLOCKED'
                      ? 'border-[var(--warning)] text-[var(--warning-text)]'
                      : 'border-[var(--success)] text-[var(--success-text)]'
                }`}
              >
                {verifyError ? 'ERROR' : verifyReport?.status}
              </span>
              <span className="text-[var(--text)] truncate">
                {verifyError || verifyReport?.summary}
              </span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {verifyReport?.status === 'FAIL' && (
                <button
                  type="button"
                  onClick={() => {
                    const details = [
                      verifyReport.summary,
                      ...verifyReport.pageErrors.map((e) => `pageerror: ${e}`),
                      ...verifyReport.consoleErrors.map((e) => `console.error: ${e}`),
                      ...verifyReport.failedRequests.map((r) => `HTTP ${r.status} ${r.url}`),
                    ].join('\n');
                    onFixWithAi(details);
                  }}
                  className="h-6 px-2 rounded-[5px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white text-[11px] font-medium flex items-center gap-1 cursor-pointer"
                >
                  <Wrench className="w-3 h-3" strokeWidth={1.6} />
                  <span>{t.fixWithAi}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setVerifyReport(null);
                  setVerifyError(null);
                }}
                aria-label={t.close}
                className="h-6 w-6 rounded text-[var(--text-muted)] hover:text-[var(--text)] flex items-center justify-center cursor-pointer"
              >
                <X className="w-3.5 h-3.5" strokeWidth={1.5} />
              </button>
            </div>
          </div>
          {verifyReport && verifyReport.checks.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
              {verifyReport.checks.map((c) => (
                <span
                  key={c.name}
                  title={c.detail}
                  className={`px-1.5 py-0.5 rounded border ${
                    c.status === 'PASS'
                      ? 'border-[var(--border)] text-[var(--success-text)] bg-[var(--bg)]'
                      : c.status === 'WARN'
                        ? 'border-[var(--warning)] text-[var(--warning-text)] bg-[var(--bg)]'
                        : 'border-[var(--error)] text-[var(--error-text)] bg-[var(--bg)]'
                  }`}
                >
                  {c.name}: {c.status}
                </span>
              ))}
              <span className="text-[var(--text-muted)]">{verifyReport.durationMs}ms</span>
            </div>
          )}
        </div>
      )}

      {captureNotice && (
        <div
          role="status"
          className="px-3 py-1.5 border-b border-[var(--border)] bg-[var(--surface-2)] text-[12px] text-[var(--text-muted)] flex items-center justify-between gap-2 shrink-0"
        >
          <span className="truncate">{captureNotice}</span>
          <button
            type="button"
            onClick={() => setCaptureNotice(null)}
            aria-label={locale === 'id' ? 'Tutup pemberitahuan' : 'Dismiss notice'}
            className="h-5 w-5 rounded text-[var(--text-muted)] hover:text-[var(--text)] flex items-center justify-center shrink-0 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" strokeWidth={1.5} />
          </button>
        </div>
      )}

      {/* Visual Element Inspector Bar (Source-Synced Direct Edit + AI Handoff) */}
      {selectedElement && (
        <form
          onSubmit={handleSaveVisualEdit}
          className="px-3 py-2 border-b border-[var(--border-strong)] bg-[var(--surface-2)] space-y-2 text-[12px] shrink-0"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="px-1.5 py-0.5 rounded bg-[var(--accent)] text-white font-mono text-[11px] shrink-0">
                &lt;{selectedElement.tagName}&gt;
              </span>
              <span className="font-mono text-[11px] text-[var(--text-muted)] truncate">
                {selectedElement.selector}
              </span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {onVisualEditWithAi && (
                <button
                  type="button"
                  onClick={() => onVisualEditWithAi(selectedElement)}
                  className="h-7 px-2.5 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface)] hover:bg-[var(--bg)] text-[11px] font-medium text-[var(--text)] flex items-center gap-1 cursor-pointer"
                >
                  <Sparkles className="w-3 h-3 text-[var(--accent-text)]" />
                  <span>{locale === 'id' ? 'Edit dengan AI' : 'Edit with AI'}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setSelectedElement(null);
                  setVisualEditFeedback(null);
                }}
                aria-label={t.close}
                className="h-7 w-7 rounded-[6px] flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text)] cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {selectedElement.computedStyles && (
            <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-[var(--text-muted)]">
              {selectedElement.computedStyles.color && (
                <span className="px-1.5 py-0.5 rounded border border-[var(--border)] bg-[var(--bg)]">
                  color: {selectedElement.computedStyles.color}
                </span>
              )}
              {selectedElement.computedStyles.backgroundColor && (
                <span className="px-1.5 py-0.5 rounded border border-[var(--border)] bg-[var(--bg)]">
                  bg: {selectedElement.computedStyles.backgroundColor}
                </span>
              )}
              {selectedElement.computedStyles.fontSize && (
                <span className="px-1.5 py-0.5 rounded border border-[var(--border)] bg-[var(--bg)]">
                  font: {selectedElement.computedStyles.fontSize}
                </span>
              )}
              {selectedElement.computedStyles.padding && (
                <span className="px-1.5 py-0.5 rounded border border-[var(--border)] bg-[var(--bg)]">
                  pad: {selectedElement.computedStyles.padding}
                </span>
              )}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-5 gap-2">
            <input
              type="text"
              aria-label={locale === 'id' ? 'Teks elemen' : 'Element text'}
              value={editTextDraft}
              onChange={(e) => setEditTextDraft(e.target.value)}
              placeholder={locale === 'id' ? 'Teks elemen...' : 'Element text...'}
              className="sm:col-span-2 h-7 px-2 rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg)] text-[12px] text-[var(--text)]"
            />
            <input
              type="text"
              aria-label={locale === 'id' ? 'Kelas CSS / Tailwind' : 'CSS / Tailwind classes'}
              value={editClassDraft}
              onChange={(e) => setEditClassDraft(e.target.value)}
              placeholder="className / Tailwind classes..."
              className="sm:col-span-2 h-7 px-2 rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg)] text-[12px] font-mono text-[var(--text)]"
            />
            <button
              type="submit"
              disabled={
                applyingVisualEdit ||
                !onApplyVisualEdit ||
                (editTextDraft === selectedElement.text && editClassDraft === selectedElement.className)
              }
              className="h-7 px-2.5 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white text-[12px] font-medium cursor-pointer disabled:opacity-40"
            >
              {applyingVisualEdit ? '...' : locale === 'id' ? 'Simpan ke Kode' : 'Sync to Code'}
            </button>
          </div>
          {visualEditFeedback && (
            <div className="text-[11px] text-[var(--text-muted)]">{visualEditFeedback}</div>
          )}
        </form>
      )}

      {/* Auto-fix Error Banner (WS-9) — shown only when live preview is visible alongside an error */}
      {activeError && !effectiveInstalling && !isEmptyApp && !showFullErrorStage && (
        <div
          role="alert"
          className="px-3 py-2 border-b border-[var(--error)] bg-[var(--surface)] flex flex-wrap items-center justify-between gap-2 text-[12px]"
        >
          <div className="flex items-center gap-2 text-[var(--error-text)] min-w-0">
            <AlertCircle className="w-4 h-4 shrink-0" strokeWidth={1.5} />
            <span className="font-mono truncate">
              {isInfraError && activeErrorInfra
                ? locale === 'id'
                  ? activeErrorInfra.userMessageId
                  : activeErrorInfra.userMessageEn
                : activeError}
            </span>
          </div>
          {isInfraError ? (
            <button
              type="button"
              onClick={onRefresh}
              className="h-7 px-2.5 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface-2)] hover:bg-[var(--bg)] text-[12px] text-[var(--text)] flex items-center gap-1.5 shrink-0 cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" strokeWidth={1.5} />
              <span>{t.previewRetryButton}</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => onFixWithAi(activeError)}
              className="h-7 px-2.5 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white text-[12px] font-medium flex items-center gap-1.5 shrink-0 cursor-pointer"
            >
              <Wrench className="w-3.5 h-3.5" strokeWidth={1.5} />
              <span>{t.fixWithAi}</span>
            </button>
          )}
        </div>
      )}

      {/* Sandboxed opaque-origin iframe stage or Empty State */}
      <div className={`flex-1 overflow-auto flex justify-center ${viewport === 'desktop' ? '' : 'p-4 items-start'}`}>
        <div className={`${frameClass} flex flex-col overflow-hidden relative`}>
          {viewport === 'mobile' && (
            <div className="h-7 border-b border-[var(--border)] bg-[var(--surface)] px-3 flex items-center justify-between text-[12px] font-mono text-[var(--text-muted)] shrink-0">
              <span>Mobile · 390px</span>
            </div>
          )}
          {isEmptyApp ? (
            <div
              data-testid="preview-empty-state"
              className="flex-1 flex flex-col items-center justify-center p-8 text-center bg-[var(--bg)] text-[var(--text)]"
            >
              {isAiWorking ? (
                <>
                  <Loader2 className="w-6 h-6 text-[var(--accent-text)] animate-spin mb-3" strokeWidth={1.75} />
                  <p className="text-[14px] font-medium text-[var(--text)]">{t.previewEmptyAiWorkingTitle}</p>
                  <p className="text-[12px] text-[var(--text-muted)] mt-1 max-w-sm">{t.previewEmptyAiWorkingSub}</p>
                </>
              ) : (
                <>
                  <p className="text-[14px] font-medium text-[var(--text)]">{t.previewEmptyIdleTitle}</p>
                  <p className="text-[12px] text-[var(--text-muted)] mt-1 max-w-sm">{t.previewEmptyIdleSub}</p>
                </>
              )}
            </div>
          ) : effectiveInstalling ? (
            <div
              data-testid="preview-installing-state"
              className="flex-1 flex flex-col items-center justify-center p-8 text-center bg-[var(--bg)] text-[var(--text)]"
            >
              <Loader2 className="w-6 h-6 text-[var(--accent-text)] animate-spin mb-3" strokeWidth={1.75} />
              <p className="text-[14px] font-medium text-[var(--text)]">{t.previewInstallingDeps}</p>
              <p className="text-[12px] text-[var(--text-muted)] mt-1 max-w-md">{t.previewInstallingDepsSub}</p>
              <div className="mt-3 flex flex-wrap items-center justify-center gap-1.5 max-w-md">
                <span className="px-2 py-0.5 rounded-[4px] border border-[var(--border-strong)] bg-[var(--surface)] font-mono text-[11px] text-[var(--text)]">
                  {effectivePackageManager} install
                </span>
                {effectiveMissingPackages.slice(0, 6).map((pkg) => (
                  <span
                    key={pkg}
                    className="px-2 py-0.5 rounded-[4px] border border-[var(--border)] bg-[var(--surface-2)] font-mono text-[11px] text-[var(--text-muted)]"
                  >
                    {pkg}
                  </span>
                ))}
                {effectiveMissingPackages.length > 6 && (
                  <span className="px-1.5 py-0.5 text-[11px] font-mono text-[var(--text-muted)]">
                    +{effectiveMissingPackages.length - 6}
                  </span>
                )}
              </div>
            </div>
          ) : (
            <div className="relative flex-1 flex flex-col min-h-0">
              {isLoadingOverlayVisible && (
                <div
                  data-testid="preview-loading-overlay"
                  className="absolute inset-0 z-10 bg-[var(--bg)] flex flex-col items-center justify-center gap-2 text-[12px] text-[var(--text-muted)] animate-pulse"
                >
                  <Loader2 className="w-5 h-5 animate-spin text-[var(--accent-text)]" strokeWidth={1.5} />
                  <span>{lifecycleState === 'sleeping' || lifecycleState === 'waking' ? t.previewWaking : t.previewLoading}</span>
                </div>
              )}
              {showFullErrorStage && (
                <div
                  data-testid="preview-error-stage"
                  className="absolute inset-0 z-20 bg-[var(--bg)] flex items-center justify-center p-6"
                >
                  <div className="max-w-lg w-full rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-5 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-[14px] font-semibold text-[var(--error-text)]">
                        <AlertCircle className="w-4 h-4 shrink-0" strokeWidth={1.6} />
                        <span>
                          {isInfraError
                            ? locale === 'id'
                              ? 'Kendala Infrastruktur Sandbox'
                              : 'Sandbox Infrastructure Issue'
                            : t.previewErrorTitle}
                        </span>
                      </div>
                      {errorStatusCode !== null && (
                        <span className="px-2 py-0.5 rounded-[4px] border border-[var(--border-strong)] bg-[var(--surface-2)] font-mono text-[11px] text-[var(--text-muted)]">
                          HTTP {errorStatusCode}
                        </span>
                      )}
                    </div>
                    {isInfraError && activeErrorInfra && (
                      <p className="text-[12px] text-[var(--text)] leading-relaxed">
                        {locale === 'id' ? activeErrorInfra.userMessageId : activeErrorInfra.userMessageEn}
                      </p>
                    )}
                    <pre className="p-3 rounded-[6px] border border-[var(--border)] bg-[var(--bg)] text-[12px] font-mono text-[var(--text)] whitespace-pre-wrap break-words max-h-48 overflow-auto">
                      {activeError}
                    </pre>
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <button
                        type="button"
                        onClick={onRefresh}
                        className="h-8 px-3 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface-2)] hover:bg-[var(--surface)] text-[12px] text-[var(--text)] flex items-center gap-1.5 cursor-pointer"
                      >
                        <RefreshCw className="w-3.5 h-3.5" strokeWidth={1.5} />
                        <span>{t.previewRetryButton}</span>
                      </button>
                      {!isInfraError && (
                        <button
                          type="button"
                          onClick={() => onFixWithAi(activeError || '')}
                          className="h-8 px-3 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white text-[12px] font-medium flex items-center gap-1.5 cursor-pointer"
                        >
                          <Wrench className="w-3.5 h-3.5" strokeWidth={1.5} />
                          <span>{t.fixWithAi}</span>
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              )}
              {srcDocHtml !== null && (
                <iframe
                  ref={iframeRef}
                  key={`${reloadKey}-${renderNonce}`}
                  srcDoc={srcDocHtml}
                  onLoad={() => {
                    setIframeLoaded(true);
                    logPreviewDiagnostic({
                      projectId,
                      previewRequestId: previewRequestIdRef.current,
                      stage: 'mounting_iframe',
                      event: 'iframe_onload',
                      durationMs: Date.now() - loadStartMsRef.current,
                      lifecycleState: lifecycleStateRef.current,
                    });
                  }}
                  title={t.preview}
                  sandbox="allow-scripts allow-forms allow-downloads"
                  referrerPolicy="no-referrer"
                  className="w-full flex-1 border-0 bg-[var(--bg)]"
                />
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
