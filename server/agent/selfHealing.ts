import { recordErrorFixAsync, refreshProjectCodeIndexAsync } from './codeMemory';
import { scrubSecrets } from '../security';
import { classifyInfrastructureError } from '../../shared/infraErrors';

export type FailureCategory =
  | 'infrastructure'
  | 'syntax'
  | 'type'
  | 'runtime'
  | 'test_assertion'
  | 'schema'
  | 'migration'
  | 'dependency'
  | 'import_resolution'
  | 'lint'
  | 'http_contract'
  | 'build'
  | 'unknown';

export interface FailureDiagnosis {
  category: FailureCategory;
  errorSignature: string;
  failingFile: string | null;
  failingLine: number | null;
  failingSymbol: string | null;
  sourceExcerpt: string | null;
  rootCauseHint: string;
}

export interface VerificationErrorDelta {
  beforeCount: number;
  afterCount: number;
  improved: boolean;
  regressed: boolean;
  unchanged: boolean;
  resolvedSignatures: string[];
  newSignatures: string[];
}

export function extractErrorSignatures(output: string): string[] {
  const lines = String(output || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) =>
      /(?:error\s+TS\d+:|SyntaxError:|TypeError:|ReferenceError:|AssertionError|ERR_ASSERTION|ERR_MODULE_NOT_FOUND|SQLITE_ERROR|not ok \d+|Cannot find module|HTTP\s+[45]\d\d)/i.test(
        l
      )
    );
  return Array.from(new Set(lines.map((l) => l.slice(0, 180))));
}

export function compareVerificationDelta(beforeOutput: string, afterOutput: string): VerificationErrorDelta {
  const before = extractErrorSignatures(beforeOutput);
  const after = extractErrorSignatures(afterOutput);
  const beforeSet = new Set(before);
  const afterSet = new Set(after);
  const resolvedSignatures = before.filter((s) => !afterSet.has(s));
  const newSignatures = after.filter((s) => !beforeSet.has(s));
  return {
    beforeCount: before.length,
    afterCount: after.length,
    improved: after.length < before.length,
    regressed: after.length > before.length || (after.length === before.length && newSignatures.length > 0 && resolvedSignatures.length === 0),
    unchanged: after.length === before.length && newSignatures.length === 0 && resolvedSignatures.length === 0,
    resolvedSignatures,
    newSignatures,
  };
}

export function classifyFailureCategory(errorOutput: string): FailureCategory {
  const text = String(errorOutput || '');
  if (classifyInfrastructureError(text).isInfrastructure) return 'infrastructure';
  if (/\bSyntaxError\b|Unexpected token|Unterminated string/i.test(text)) return 'syntax';
  if (/\berror\s+TS\d+:|Type ['"].*is not assignable/i.test(text)) return 'type';
  if (/\bmigration\b.*(?:failed|error|conflict)|duplicate column name|already exists.*migration/i.test(text)) {
    return 'migration';
  }
  if (/\bSQLITE_ERROR\b|\bschema\.sql\b|no such table|no such column|UNIQUE constraint|FOREIGN KEY constraint/i.test(text)) {
    return 'schema';
  }
  if (/\bERR_MODULE_NOT_FOUND\b|Failed to resolve import|Cannot resolve ['"]\.{1,2}\//i.test(text)) {
    return 'import_resolution';
  }
  if (/Cannot find (?:module|package)|Could not resolve|ERESOLVE|peer dep/i.test(text)) return 'dependency';
  if (/\beslint\b|@typescript-eslint\/[\w-]+|@next\/[\w-]+|react-hooks\/[\w-]+|eslint-plugin-[\w-]+|no-unused-vars|preserve-caught-error/i.test(text)) {
    return 'lint';
  }
  if (/\bHTTP\s+[45]\d\d\b|status\s+(?:400|401|403|404|422|500|502|503)|ECONNREFUSED/i.test(text) && !/\bAssertionError\b/i.test(text)) {
    return 'http_contract';
  }
  if (/\bERR_ASSERTION\b|\bAssertionError\b|\bnot ok \d+\b|Expected .* to (?:equal|be|match)/i.test(text)) {
    return 'test_assertion';
  }
  if (/\b(?:TypeError|ReferenceError|RangeError|UnhandledPromiseRejection)\b/i.test(text)) return 'runtime';
  if (/\b(?:vite|esbuild|rollup|rolldown|tsc)\b.*(?:error|failed)/i.test(text)) return 'build';
  return 'unknown';
}

function extractLineExcerpt(content: string, lineNumber: number, radius = 8): string {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const start = Math.max(1, lineNumber - radius);
  const end = Math.min(lines.length, lineNumber + radius);
  const out: string[] = [];
  for (let ln = start; ln <= end; ln += 1) {
    const marker = ln === lineNumber ? '>' : ' ';
    out.push(`${marker}${String(ln).padStart(4, ' ')} | ${lines[ln - 1] ?? ''}`);
  }
  return out.join('\n');
}

/**
 * Deterministically parses real compiler, test, schema, and runtime error output
 * to locate the failing file, line number, symbol, and surrounding source code excerpt.
 */
export function diagnoseFailure(
  rawErrorOutput: string,
  projectFiles: Record<string, string>
): FailureDiagnosis {
  const cleanText = scrubSecrets(String(rawErrorOutput || '').trim());
  const infraInfo = classifyInfrastructureError(cleanText);
  const category = classifyFailureCategory(cleanText);
  const fileKeys = Object.keys(projectFiles).sort((a, b) => b.length - a.length);

  let failingFile: string | null = null;
  let failingLine: number | null = null;

  // Match file:line references (works for relative paths and /workspace/... sandbox paths)
  for (const relPath of fileKeys) {
    const escaped = relPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const locMatch = cleanText.match(new RegExp(`(?:^|[\\s(\\/'"])${escaped}(?::(\\d+)(?::\\d+)?|\\((\\d+),\\d+\\))`, 'm'));
    if (locMatch) {
      failingFile = relPath;
      const ln = Number(locMatch[1] || locMatch[2] || 0);
      failingLine = Number.isInteger(ln) && ln > 0 ? ln : null;
      break;
    }
  }

  // Fallback: match bare file mention without line number
  if (!failingFile) {
    for (const relPath of fileKeys) {
      if (cleanText.includes(relPath)) {
        failingFile = relPath;
        break;
      }
    }
  }

  const symbolMatch =
    cleanText.match(/\bat\s+(?:async\s+)?([A-Za-z_$][A-Za-z0-9_$.]*)\s+\(/) ||
    cleanText.match(/(?:ReferenceError|TypeError):\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+is\s+/);
  const failingSymbol = symbolMatch?.[1] ?? null;

  const firstMeaningfulLine =
    cleanText
      .split('\n')
      .map((l) => l.trim())
      .find((l) =>
        /(?:Error:|ERR_|TS\d+:|not ok|AssertionError|SQLITE_|Cannot find|failed|expected|actual)/i.test(l)
      ) ||
    cleanText.split('\n').find((l) => l.trim().length > 0) ||
    'Unknown failure';

  let sourceExcerpt: string | null = null;
  if (failingFile && projectFiles[failingFile] !== undefined) {
    if (failingLine) {
      sourceExcerpt = extractLineExcerpt(projectFiles[failingFile], failingLine, 8);
    } else {
      sourceExcerpt = extractLineExcerpt(projectFiles[failingFile], 1, 20);
    }
  }

  const hintByCategory: Record<FailureCategory, string> = {
    infrastructure:
      infraInfo.userMessageId ||
      'Error berasal dari infrastruktur sandbox/Docker/jaringan/disk, bukan bug kode proyek. Jangan memodifikasi kode proyek untuk error infrastruktur.',
    syntax: 'Periksa tanda kurung, titik koma, string literal, atau sintaks ESM pada file dan baris yang dilaporkan.',
    type: 'Periksa ketidakcocokan tipe TypeScript/kontrak antarmuka antara caller dan callee.',
    schema: 'Periksa definisi tabel/kolom pada schema.sql dan kesesuaian nama kolom pada query SQL.',
    migration: 'Pastikan migrasi idempoten (IF NOT EXISTS / cek kolom eksisting) dan tidak mengulang ALTER yang sudah diterapkan.',
    dependency: 'Pastikan paket tercantum di package.json, versi peer dependency cocok, dan tersedia di runtime.',
    import_resolution: 'Periksa path impor relatif, nama ekspor, dan kesesuaian huruf besar/kecil file target.',
    lint: 'Perbaiki pelanggaran aturan ESLint (unused vars, preserve-caught-error, hook deps) tanpa menonaktifkan aturan secara global.',
    http_contract: 'Periksa status HTTP, path endpoint, middleware auth/CSRF, dan format payload antara frontend dan backend.',
    test_assertion: 'Bandingkan nilai aktual vs ekspektasi pada assertion uji untuk menemukan logika bisnis yang menyimpang.',
    runtime: 'Periksa null/undefined guard, urutan inisialisasi, atau argumen fungsi pada stack trace.',
    build: 'Periksa konfigurasi bundler/entry point dan impor yang tidak valid saat kompilasi.',
    unknown: 'Inspeksi pesan error lengkap dan log runtime terbaru sebelum menerapkan patch minimal.',
  };

  return {
    category,
    errorSignature: firstMeaningfulLine.slice(0, 220),
    failingFile,
    failingLine,
    failingSymbol,
    sourceExcerpt,
    rootCauseHint: hintByCategory[category],
  };
}

export function formatDiagnosisForPrompt(diagnosis: FailureDiagnosis): string {
  const lines: string[] = [
    `Diagnosis Terstruktur (${diagnosis.category}): ${diagnosis.errorSignature}`,
    ...(diagnosis.failingFile
      ? [`Lokasi: ${diagnosis.failingFile}${diagnosis.failingLine ? `:${diagnosis.failingLine}` : ''}${diagnosis.failingSymbol ? ` (${diagnosis.failingSymbol})` : ''}`]
      : []),
    `Petunjuk Akar Masalah: ${diagnosis.rootCauseHint}`,
  ];
  if (diagnosis.sourceExcerpt) {
    lines.push('Cuplikan Kode Terkait:', '```', diagnosis.sourceExcerpt, '```');
  }
  return lines.join('\n');
}

export interface SelfHealingVerificationResult {
  ok: boolean;
  output: string;
}

export interface SelfHealingCycleResult {
  healed: boolean;
  rolledBack: boolean;
  regressionFailed: boolean;
  skippedRepeatedSignature?: boolean;
  diagnosis: FailureDiagnosis;
  delta?: VerificationErrorDelta;
  fixSummary: string;
  targetedOutput: string;
  regressionOutput: string;
}

/**
 * Controlled self-healing pipeline (Phase 6):
 * 1. Capture pre-fix workspace snapshot.
 * 2. Diagnose failing component & inspect relevant source code.
 * 3. Detect repeated identical ineffective repair signatures.
 * 4. Apply minimal targeted fix.
 * 5. Run targeted verification & compare before/after error delta.
 * 6. Run regression verification.
 * 7. Preserve the fix ONLY if both targeted and regression checks pass; otherwise rollback cleanly.
 * 8. Record verified/unverified repair telemetry into project architecture memory.
 */
export async function executeSelfHealingCycle(params: {
  projectId: string;
  errorOutput: string;
  captureSnapshot: () => Promise<Record<string, string>>;
  restoreSnapshot: (snapshot: Record<string, string>) => Promise<void>;
  applyMinimalFix: (diagnosis: FailureDiagnosis) => Promise<{ applied: boolean; rootCause: string; fixSummary: string }>;
  runTargetedVerification: () => Promise<SelfHealingVerificationResult>;
  runRegressionVerification: () => Promise<SelfHealingVerificationResult>;
  attemptedSignatures?: Set<string>;
  activeSecrets?: string[];
}): Promise<SelfHealingCycleResult> {
  const {
    projectId,
    errorOutput,
    captureSnapshot,
    restoreSnapshot,
    applyMinimalFix,
    runTargetedVerification,
    runRegressionVerification,
    attemptedSignatures,
    activeSecrets = [],
  } = params;

  const preFixSnapshot = await captureSnapshot();
  const diagnosis = diagnoseFailure(errorOutput, preFixSnapshot);
  if (diagnosis.category === 'infrastructure') {
    return {
      healed: false,
      rolledBack: false,
      regressionFailed: false,
      diagnosis,
      fixSummary: 'Kegagalan infrastruktur/lingkungan terdeteksi — perbaikan kode otomatis dilewati.',
      targetedOutput: '',
      regressionOutput: '',
    };
  }
  const sigKey = `${diagnosis.category}::${diagnosis.failingFile || 'unknown'}::${diagnosis.errorSignature}`;
  if (attemptedSignatures?.has(sigKey)) {
    return {
      healed: false,
      rolledBack: false,
      regressionFailed: false,
      skippedRepeatedSignature: true,
      diagnosis,
      fixSummary: `Perbaikan dihentikan untuk menghindari pengulangan patch identik pada signature error yang sama (${diagnosis.category}).`,
      targetedOutput: '',
      regressionOutput: '',
    };
  }
  attemptedSignatures?.add(sigKey);

  let fixResult: { applied: boolean; rootCause: string; fixSummary: string };
  try {
    fixResult = await applyMinimalFix(diagnosis);
  } catch (err) {
    await restoreSnapshot(preFixSnapshot);
    const msg = scrubSecrets(err instanceof Error ? err.message : String(err), activeSecrets);
    await recordErrorFixAsync(
      projectId,
      {
        errorSignature: diagnosis.errorSignature,
        category: diagnosis.category,
        failingFile: diagnosis.failingFile,
        rootCause: diagnosis.rootCauseHint,
        fixSummary: `Patch gagal diterapkan: ${msg}`,
        verified: false,
      },
      activeSecrets
    );
    return {
      healed: false,
      rolledBack: true,
      regressionFailed: false,
      diagnosis,
      fixSummary: `Patch gagal diterapkan: ${msg}`,
      targetedOutput: msg,
      regressionOutput: '',
    };
  }

  if (!fixResult.applied) {
    await restoreSnapshot(preFixSnapshot);
    return {
      healed: false,
      rolledBack: false,
      regressionFailed: false,
      diagnosis,
      fixSummary: fixResult.fixSummary || 'Tidak ada patch yang diterapkan.',
      targetedOutput: '',
      regressionOutput: '',
    };
  }

  let targeted: { ok: boolean; output: string };
  try {
    targeted = await runTargetedVerification();
  } catch (err) {
    await restoreSnapshot(preFixSnapshot);
    const msg = scrubSecrets(err instanceof Error ? err.message : String(err), activeSecrets);
    await recordErrorFixAsync(
      projectId,
      {
        errorSignature: diagnosis.errorSignature,
        category: diagnosis.category,
        failingFile: diagnosis.failingFile,
        rootCause: fixResult.rootCause || diagnosis.rootCauseHint,
        fixSummary: `${fixResult.fixSummary} (ditolak: uji target gagal dijalankan — ${msg}, rollback diterapkan)`,
        verified: false,
      },
      activeSecrets
    );
    return {
      healed: false,
      rolledBack: true,
      regressionFailed: false,
      diagnosis,
      fixSummary: fixResult.fixSummary,
      targetedOutput: msg,
      regressionOutput: '',
    };
  }

  const delta = compareVerificationDelta(errorOutput, targeted.output);
  if (!targeted.ok) {
    await restoreSnapshot(preFixSnapshot);
    await recordErrorFixAsync(
      projectId,
      {
        errorSignature: diagnosis.errorSignature,
        category: diagnosis.category,
        failingFile: diagnosis.failingFile,
        rootCause: fixResult.rootCause || diagnosis.rootCauseHint,
        fixSummary: `${fixResult.fixSummary} (ditolak: uji target masih gagal, rollback diterapkan)`,
        verified: false,
      },
      activeSecrets
    );
    return {
      healed: false,
      rolledBack: true,
      regressionFailed: false,
      diagnosis,
      delta,
      fixSummary: fixResult.fixSummary,
      targetedOutput: scrubSecrets(targeted.output, activeSecrets),
      regressionOutput: '',
    };
  }

  let regression: { ok: boolean; output: string };
  try {
    regression = await runRegressionVerification();
  } catch (err) {
    await restoreSnapshot(preFixSnapshot);
    const msg = scrubSecrets(err instanceof Error ? err.message : String(err), activeSecrets);
    await recordErrorFixAsync(
      projectId,
      {
        errorSignature: diagnosis.errorSignature,
        category: diagnosis.category,
        failingFile: diagnosis.failingFile,
        rootCause: fixResult.rootCause || diagnosis.rootCauseHint,
        fixSummary: `${fixResult.fixSummary} (ditolak: uji regresi gagal dijalankan — ${msg}, rollback diterapkan)`,
        verified: false,
      },
      activeSecrets
    );
    return {
      healed: false,
      rolledBack: true,
      regressionFailed: true,
      diagnosis,
      delta,
      fixSummary: fixResult.fixSummary,
      targetedOutput: scrubSecrets(targeted.output, activeSecrets),
      regressionOutput: msg,
    };
  }

  if (!regression.ok) {
    await restoreSnapshot(preFixSnapshot);
    await recordErrorFixAsync(
      projectId,
      {
        errorSignature: diagnosis.errorSignature,
        category: diagnosis.category,
        failingFile: diagnosis.failingFile,
        rootCause: fixResult.rootCause || diagnosis.rootCauseHint,
        fixSummary: `${fixResult.fixSummary} (ditolak: uji regresi gagal, rollback diterapkan)`,
        verified: false,
      },
      activeSecrets
    );
    return {
      healed: false,
      rolledBack: true,
      regressionFailed: true,
      diagnosis,
      delta,
      fixSummary: fixResult.fixSummary,
      targetedOutput: scrubSecrets(targeted.output, activeSecrets),
      regressionOutput: scrubSecrets(regression.output, activeSecrets),
    };
  }

  // Both targeted and regression checks passed — preserve fix & update memory/index
  await refreshProjectCodeIndexAsync(projectId, activeSecrets).catch(() => {});
  await recordErrorFixAsync(
    projectId,
    {
      errorSignature: diagnosis.errorSignature,
      category: diagnosis.category,
      failingFile: diagnosis.failingFile,
      rootCause: fixResult.rootCause || diagnosis.rootCauseHint,
      fixSummary: fixResult.fixSummary,
      verified: true,
    },
    activeSecrets
  );

  return {
    healed: true,
    rolledBack: false,
    regressionFailed: false,
    diagnosis,
    delta,
    fixSummary: fixResult.fixSummary,
    targetedOutput: scrubSecrets(targeted.output, activeSecrets),
    regressionOutput: scrubSecrets(regression.output, activeSecrets),
  };
}
