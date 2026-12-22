import type { ProjectType } from '../../src/types';

export type AgentIntent =
  | 'new_app'
  | 'fullstack_feature'
  | 'bug_repair'
  | 'simple_edit'
  | 'architecture_discuss';

export type TaskComplexity = 'low' | 'medium' | 'high';

export interface StructuredPlanStep {
  id: string;
  phase: 'inspect' | 'design' | 'implement' | 'verify' | 'repair';
  title: string;
  status: 'pending' | 'running' | 'done' | 'failed';
  dependsOn?: string[];
  requiredFiles?: string[];
  expectedModifications?: string[];
  acceptanceCriteria?: string[];
  verificationCommands?: string[];
  failureInfo?: string | null;
}

export interface ArchitecturalRisk {
  area: 'security' | 'database' | 'concurrency' | 'architecture' | 'integration' | 'performance';
  severity: 'low' | 'medium' | 'high';
  detail: string;
}

export interface AgentExecutionPlan {
  intent: AgentIntent;
  complexity: TaskComplexity;
  objective: string;
  requiresHeavyPlanning: boolean;
  requirements: string[];
  mandatoryRequirements?: string[];
  optionalRequirements?: string[];
  ambiguities?: string[];
  missingTechnicalInfo?: string[];
  architecturalRisks?: ArchitecturalRisk[];
  relevantFiles: string[];
  steps: StructuredPlanStep[];
  verificationCriteria: string[];
  activeSkills?: string[];
}

const REPAIR_KEYWORDS =
  /\b(error|bug|fix|perbaiki|gagal|broken|crash|exception|undefined|syntaxerror|referenceerror|typeerror|tidak jalan|rusak|repair|debug)\b/i;

const NEW_APP_KEYWORDS =
  /\b(buatkan|buat|bangun|create|build|generate|rancang)\b.*\b(aplikasi|website|web|landing|toko|e-?commerce|dashboard|saas|blog|cms|portal|kalkulator|kasir|todo|inventory|portfolio|sistem|manajemen|app)\b/i;

const FULLSTACK_KEYWORDS =
  /\b(database|sqlite|postgres(?:ql)?|pg|schema|sql|api|backend|endpoint|auth|login|register|crud|admin|pembayaran|checkout|cart|keranjang|multi-?page|tabel|table|express|hono|fastify|drizzle|prisma|fullstack|full-?stack|rest\s*api|sse|streaming|upload|jwt|cookie|middleware|webhook)\b/i;

const PERSISTENT_DATA_APP_KEYWORDS =
  /\b(toko|e-?commerce|kasir|pos|inventory|inventaris|gudang|crm|cms|booking|reservasi|todo|to-?do|catatan|notes|tracker|manajemen|absensi|perpustakaan|klinik|tiket|pesanan|transaksi|keuangan|pelanggan|karyawan|siswa|blog|forum|dashboard|saas)\b/i;

const EXPLICIT_STATIC_KEYWORDS =
  /\b(landing(?:\s*page)?|portfolio|portofolio|company\s*profile|profil\s*(?:perusahaan|bisnis|diri)|brosur|brochure|kalkulator|calculator|konverter|converter|timer|stopwatch|countdown|undangan|invitation|statis|static)\b/i;

const SIMPLE_EDIT_KEYWORDS =
  /\b((?:ganti|ubah)\s+(?:warna|teks|judul|label|ukuran|font|tombol)|typo|change color|change title|rename|adjust padding|margin|font size|perbesar|perkecil)\b/i;

const OPTIONAL_CLAUSE_RE = /\b(opsional|optional|bonus|jika sempat|kalau bisa|nice to have|if possible|plus)\b/i;

const CONTINUATION_PROMPT_RE =
  /^(?:tolong\s+|silakan\s+|coba\s+|please\s+)?(?:lanjut(?:kan)?|teruskan|terusin|sambung|continue|resume|keep\s+going|go\s+on|proceed)(?:\s+(?:pekerjaan|tugas|proyek|project|work|this|that|ini|itu|ya|dong|step|langkah|dari\s+titik\s+ini)){0,3}[\s.!?,]*$/i;

export function isContinuationPrompt(prompt: string): boolean {
  const normalized = prompt.trim().replace(/\s+/g, ' ');
  return CONTINUATION_PROMPT_RE.test(normalized);
}

export function parseProjectHandoffForPlan(handoff?: string): {
  objective: string;
  remainingSteps: string[];
  hadError: boolean;
} {
  if (!handoff || !handoff.trim()) {
    return { objective: '', remainingSteps: [], hadError: false };
  }
  let objective = '';
  const remainingSteps: string[] = [];
  let inRemaining = false;
  let hadError = false;

  for (const rawLine of handoff.split('\n')) {
    const line = rawLine.trim();
    if (/^Tujuan:\s*/i.test(line)) {
      objective = line.replace(/^Tujuan:\s*/i, '').trim();
      inRemaining = false;
      continue;
    }
    if (/^(Error terakhir:|Aksi gagal:)/i.test(line)) {
      hadError = true;
      inRemaining = false;
      continue;
    }
    if (/^Status giliran terakhir:.*\b(gagal|error|belum selesai|dihentikan)/i.test(line)) {
      hadError = hadError || /gagal|error/i.test(line);
      inRemaining = false;
      continue;
    }
    if (/^Sisa langkah:/i.test(line)) {
      inRemaining = true;
      continue;
    }
    if (/^[A-Za-z][A-Za-z /()-]+:\s*/.test(line)) {
      inRemaining = false;
      continue;
    }
    if (inRemaining && line.startsWith('- ')) {
      const title = line.slice(2).trim();
      if (title) remainingSteps.push(title);
    }
  }
  return { objective, remainingSteps, hadError };
}

function inferStepPhase(title: string): StructuredPlanStep['phase'] {
  const lower = title.toLowerCase();
  if (/inspeksi|baca|periksa|inspect|read|search/.test(lower)) return 'inspect';
  if (/rancang|desain|design/.test(lower)) return 'design';
  if (/perbaik|repair|fix|debug/.test(lower)) return 'repair';
  if (/validasi|verifikasi|test|uji|build|pratinjau|verify/.test(lower)) return 'verify';
  return 'implement';
}

export function classifyAgentIntent(params: {
  prompt: string;
  mode: 'build' | 'discuss';
  existingFiles: string[];
  hasRuntimeError: boolean;
  isBlankStarter: boolean;
}): { intent: AgentIntent; complexity: TaskComplexity } {
  const { prompt, mode, existingFiles, hasRuntimeError, isBlankStarter } = params;
  const trimmed = prompt.trim();

  if (mode === 'discuss') {
    return { intent: 'architecture_discuss', complexity: trimmed.length > 180 ? 'medium' : 'low' };
  }

  if (hasRuntimeError || REPAIR_KEYWORDS.test(trimmed)) {
    const complexRepair = FULLSTACK_KEYWORDS.test(trimmed) || existingFiles.length > 5;
    return { intent: 'bug_repair', complexity: complexRepair ? 'high' : 'medium' };
  }

  if (isBlankStarter || NEW_APP_KEYWORDS.test(trimmed)) {
    const isComplex = FULLSTACK_KEYWORDS.test(trimmed) || trimmed.length > 160;
    return { intent: 'new_app', complexity: isComplex ? 'high' : 'medium' };
  }

  if (SIMPLE_EDIT_KEYWORDS.test(trimmed) && trimmed.length < 140 && !FULLSTACK_KEYWORDS.test(trimmed)) {
    return { intent: 'simple_edit', complexity: 'low' };
  }

  const complexity: TaskComplexity =
    FULLSTACK_KEYWORDS.test(trimmed) || trimmed.length > 200 || existingFiles.length > 8
      ? 'high'
      : trimmed.length > 80
        ? 'medium'
        : 'low';

  return { intent: 'fullstack_feature', complexity };
}

export function extractRequirementsFromPrompt(prompt: string): string[] {
  const lines = prompt
    .split(/\n+/)
    .map((l) => l.replace(/^[-*•\d.)\s]+/, '').trim())
    .filter((l) => l.length >= 6);

  if (lines.length > 1) {
    return lines.slice(0, 8).map((l) => l.slice(0, 140));
  }

  const clauses = prompt
    .split(/(?:,|;|\bdengan\b|\bserta\b|\bdan\b|\bwith\b|\band\b)/i)
    .map((c) => c.trim())
    .filter((c) => c.length >= 8);

  if (clauses.length > 1) {
    return clauses.slice(0, 6).map((c) => c.slice(0, 140));
  }

  return [prompt.trim().slice(0, 160)];
}

export function splitMandatoryAndOptionalRequirements(requirements: string[]): {
  mandatoryRequirements: string[];
  optionalRequirements: string[];
} {
  const mandatoryRequirements: string[] = [];
  const optionalRequirements: string[] = [];
  for (const req of requirements) {
    if (OPTIONAL_CLAUSE_RE.test(req)) {
      optionalRequirements.push(req);
    } else {
      mandatoryRequirements.push(req);
    }
  }
  return { mandatoryRequirements, optionalRequirements };
}

export function analyzePromptAmbiguities(
  prompt: string,
  existingFiles: string[] = []
): { ambiguities: string[]; missingTechnicalInfo: string[] } {
  const text = prompt.trim();
  const ambiguities: string[] = [];
  const missingTechnicalInfo: string[] = [];

  if (text.length < 28 && !isContinuationPrompt(text) && !SIMPLE_EDIT_KEYWORDS.test(text)) {
    ambiguities.push('Instruksi sangat singkat; fitur inti, entitas data, dan alur pengguna perlu disimpulkan secara konservatif.');
  }
  if (/\b(etc|dll|dan lain-lain|sebagainya|seperti biasa|bagus|keren|modern)\b/i.test(text) && text.length < 90) {
    ambiguities.push('Spesifikasi masih mengandung deskripsi umum tanpa kriteria penerimaan konkret.');
  }
  if (/\b(payment|pembayaran|stripe|midtrans|xendit|oauth|google login|email|smtp|whatsapp)\b/i.test(text)) {
    missingTechnicalInfo.push('Integrasi eksternal (payment/OAuth/email) memerlukan kredensial environment & webhook secret — gunakan konfigurasi env + mode uji aman.');
  }
  if (/\b(auth|login|register|rbac|role|admin)\b/i.test(text) && !/\b(role|admin|member|user|owner|jwt|session|cookie)\b/i.test(text)) {
    missingTechnicalInfo.push('Model peran (roles) dan mekanisme sesi tidak dirinci; gunakan sesi HttpOnly cookie dengan peran standar (admin, user).');
  }
  if (/\b(import|integrasi|external api|third-party)\b/i.test(text) && !/https?:\/\//i.test(text)) {
    missingTechnicalInfo.push('Endpoint/URL API eksternal tidak disebutkan secara eksplisit.');
  }
  if (existingFiles.length === 0 && FULLSTACK_KEYWORDS.test(text) && !/\b(sqlite|postgres|postgresql|mysql)\b/i.test(text)) {
    missingTechnicalInfo.push('Mesin database tidak disebutkan; gunakan PostgreSQL 16+ bawaan workspace (skema tenant terisolasi).');
  }

  return { ambiguities, missingTechnicalInfo };
}

export function detectArchitecturalRisks(prompt: string, existingFiles: string[] = []): ArchitecturalRisk[] {
  const risks: ArchitecturalRisk[] = [];
  if (/\b(auth|login|register|password|token|rbac|admin|session|cookie|payment|checkout)\b/i.test(prompt)) {
    risks.push({
      area: 'security',
      severity: 'high',
      detail: 'Menyentuh autentikasi/otorisasi atau transaksi: wajib validasi server-side, hashing aman, proteksi CSRF/IDOR, dan scrubbing secret.',
    });
  }
  if (/\b(schema|migration|migrasi|alter table|drop|database|sqlite|postgres)\b/i.test(prompt)) {
    risks.push({
      area: 'database',
      severity: 'high',
      detail: 'Perubahan skema database: wajib migrasi aditif/idempoten, foreign key valid, dan mempertahankan data eksisting.',
    });
  }
  if (/\b(concurrent|concurrency|quota|saldo|balance|stock|stok|inventory|booking|reservasi|race)\b/i.test(prompt)) {
    risks.push({
      area: 'concurrency',
      severity: 'medium',
      detail: 'Operasi stok/saldo/kuota rentan race condition: gunakan transaksi atomik atau conditional UPDATE.',
    });
  }
  if (existingFiles.length >= 25 || /\b(refactor|monorepo|multi-?module|arsitektur|architecture)\b/i.test(prompt)) {
    risks.push({
      area: 'architecture',
      severity: 'medium',
      detail: 'Perubahan lintas banyak modul: periksa grafik dependensi/caller AST terlebih dahulu agar tidak memutus kontrak ekspor.',
    });
  }
  if (/\b(webhook|third-party|external api|proxy|fetch|scrape)\b/i.test(prompt)) {
    risks.push({
      area: 'integration',
      severity: 'medium',
      detail: 'Permintaan keluar wajib melewati validasi URL anti-SSRF, batas timeout, dan penanganan kegagalan jaringan.',
    });
  }
  if (/\b(realtime|real-?time|stream|sse|websocket|analytics|chart|large|ribuan|thousands)\b/i.test(prompt)) {
    risks.push({
      area: 'performance',
      severity: 'low',
      detail: 'Beban data/streaming tinggi: gunakan pagination/limit, indeks SQL, dan pembersihan listener/stream saat unmount.',
    });
  }
  return risks;
}

export function selectRelevantFiles(prompt: string, existingFiles: string[]): string[] {
  if (existingFiles.length === 0) {
    const wantsDb =
      FULLSTACK_KEYWORDS.test(prompt) ||
      (PERSISTENT_DATA_APP_KEYWORDS.test(prompt) && !EXPLICIT_STATIC_KEYWORDS.test(prompt));
    return wantsDb ? ['index.html', 'schema.sql', 'package.json'] : ['index.html', 'package.json'];
  }
  const lower = prompt.toLowerCase();
  const matched = existingFiles.filter((filePath) => {
    const base = filePath.toLowerCase();
    const stem = base.split('/').pop()?.replace(/\.[^.]+$/, '') || base;
    if (lower.includes(base) || (stem.length >= 3 && lower.includes(stem))) return true;
    if (/sql|database|tabel|table|schema|api|drizzle|postgres/.test(lower) && (base.endsWith('.sql') || base.startsWith('db/') || base.includes('schema'))) {
      return true;
    }
    if (
      /backend|server|api|endpoint|auth|login|route|express|hono|fastify|middleware|fullstack|full-stack|webhook|upload|sse|stream/.test(lower) &&
      (base === 'server.ts' ||
        base === 'server.js' ||
        base.startsWith('server/') ||
        base.startsWith('api/') ||
        base.startsWith('routes/') ||
        base.startsWith('shared/'))
    ) {
      return true;
    }
    if (/test|uji|spec/.test(lower) && /test|spec/.test(base)) return true;
    if (/package|dependen|script|build/.test(lower) && base === 'package.json') return true;
    if (
      /ui|style|css|tampilan|layout|halaman|page|nav|form|button|frontend|client|komponen|component/.test(lower) &&
      (base === 'index.html' || base === 'client/index.html' || base.startsWith('client/') || base.startsWith('src/') || base.endsWith('.css'))
    ) {
      return true;
    }
    return false;
  });

  if (matched.length > 0) return matched.slice(0, 10);
  const anchors = ['package.json', 'schema.sql', 'server.ts', 'server/index.ts', 'index.html', 'client/index.html'].filter((a) =>
    existingFiles.includes(a)
  );
  const merged = Array.from(new Set([...anchors, ...existingFiles]));
  return merged.slice(0, 8);
}

export function buildExecutionPlan(params: {
  prompt: string;
  mode: 'build' | 'discuss';
  projectType: ProjectType;
  existingFiles: string[];
  lastError: string | null;
  isBlankStarter: boolean;
  projectHandoff?: string;
}): AgentExecutionPlan {
  const { prompt, mode, existingFiles, lastError, isBlankStarter, projectHandoff } = params;
  const continuation = mode === 'build' && isContinuationPrompt(prompt);
  const handoffCtx = continuation ? parseProjectHandoffForPlan(projectHandoff) : null;

  if (continuation && handoffCtx && (handoffCtx.objective || handoffCtx.remainingSteps.length > 0)) {
    const inheritedObjective = handoffCtx.objective || prompt.trim().replace(/\s+/g, ' ').slice(0, 160);
    const inheritedIntent: AgentIntent =
      lastError || handoffCtx.hadError ? 'bug_repair' : 'fullstack_feature';
    const inheritedComplexity: TaskComplexity =
      handoffCtx.remainingSteps.length > 1 || existingFiles.length > 4 || inheritedObjective.length > 80
        ? 'high'
        : 'medium';
    const relFiles = selectRelevantFiles(`${inheritedObjective} ${prompt}`, existingFiles);
    const steps: StructuredPlanStep[] =
      handoffCtx.remainingSteps.length > 0
        ? handoffCtx.remainingSteps.slice(0, 5).map((title, idx) => ({
            id: `step_${idx + 1}`,
            phase: inferStepPhase(title),
            title,
            status: 'pending' as const,
            dependsOn: idx > 0 ? [`step_${idx}`] : [],
            requiredFiles: relFiles.slice(0, 4),
            verificationCommands: inferStepPhase(title) === 'verify' ? ['validate_project', 'run_tests'] : [],
          }))
        : [
            {
              id: 'step_1',
              phase: 'inspect',
              title: 'Periksa status file & serah-terima giliran sebelumnya',
              status: 'pending',
              dependsOn: [],
              requiredFiles: relFiles.slice(0, 4),
            },
            {
              id: 'step_2',
              phase: inheritedIntent === 'bug_repair' ? 'repair' : 'implement',
              title: `Lanjutkan implementasi: ${inheritedObjective.slice(0, 90)}`,
              status: 'pending',
              dependsOn: ['step_1'],
              requiredFiles: relFiles,
            },
            {
              id: 'step_3',
              phase: 'verify',
              title: 'Jalankan validasi proyek & pengujian',
              status: 'pending',
              dependsOn: ['step_2'],
              verificationCommands: ['validate_project', 'build_project', 'run_tests'],
            },
          ];
    const reqs = [inheritedObjective, ...handoffCtx.remainingSteps.slice(0, 4)];
    const { mandatoryRequirements, optionalRequirements } = splitMandatoryAndOptionalRequirements(reqs);
    return {
      intent: inheritedIntent,
      complexity: inheritedComplexity,
      objective: inheritedObjective,
      requiresHeavyPlanning: true,
      requirements: reqs,
      mandatoryRequirements,
      optionalRequirements,
      ambiguities: [],
      missingTechnicalInfo: [],
      architecturalRisks: detectArchitecturalRisks(inheritedObjective, existingFiles),
      relevantFiles: relFiles,
      steps,
      verificationCriteria: [
        'Melanjutkan pekerjaan sesuai serah-terima sebelumnya tanpa mengulang dari nol',
        'validate_project dan pengujian lulus',
      ],
    };
  }

  const { intent, complexity } = classifyAgentIntent({
    prompt,
    mode,
    existingFiles,
    hasRuntimeError: Boolean(lastError),
    isBlankStarter,
  });

  const requirements = extractRequirementsFromPrompt(prompt);
  const { mandatoryRequirements, optionalRequirements } = splitMandatoryAndOptionalRequirements(requirements);
  const { ambiguities, missingTechnicalInfo } = analyzePromptAmbiguities(prompt, existingFiles);
  const architecturalRisks = detectArchitecturalRisks(prompt, existingFiles);
  const relevantFiles = selectRelevantFiles(prompt, existingFiles);
  const objective = prompt.trim().replace(/\s+/g, ' ').slice(0, 160);

  if (intent === 'architecture_discuss') {
    return {
      intent,
      complexity,
      objective,
      requiresHeavyPlanning: false,
      requirements,
      mandatoryRequirements,
      optionalRequirements,
      ambiguities,
      missingTechnicalInfo,
      architecturalRisks,
      relevantFiles,
      steps: [
        { id: 'step_1', phase: 'inspect', title: 'Analisis konteks & arsitektur proyek', status: 'running', dependsOn: [], requiredFiles: relevantFiles },
        { id: 'step_2', phase: 'design', title: 'Susun rekomendasi arsitektur tanpa mengubah file', status: 'pending', dependsOn: ['step_1'] },
      ],
      verificationCriteria: ['Tidak ada file proyek yang dimodifikasi dalam mode Diskusi'],
    };
  }

  if (intent === 'simple_edit') {
    const primaryTarget = relevantFiles[0] || 'index.html';
    return {
      intent,
      complexity,
      objective,
      requiresHeavyPlanning: false,
      requirements,
      mandatoryRequirements,
      optionalRequirements,
      ambiguities,
      missingTechnicalInfo,
      architecturalRisks,
      relevantFiles,
      steps: [
        {
          id: 'step_1',
          phase: 'implement',
          title: `Terapkan perubahan terarah pada ${primaryTarget}`,
          status: 'pending',
          dependsOn: [],
          requiredFiles: [primaryTarget],
          expectedModifications: [primaryTarget],
          acceptanceCriteria: ['Perubahan diterapkan minimal tanpa merusak kode sekitar'],
        },
        {
          id: 'step_2',
          phase: 'verify',
          title: 'Validasi integritas proyek & pratinjau',
          status: 'pending',
          dependsOn: ['step_1'],
          verificationCommands: ['validate_project'],
        },
      ],
      verificationCriteria: ['Perubahan tersimpan bersih tanpa merusak fitur eksisting'],
    };
  }

  if (intent === 'bug_repair') {
    return {
      intent,
      complexity,
      objective,
      requiresHeavyPlanning: true,
      requirements,
      mandatoryRequirements,
      optionalRequirements,
      ambiguities,
      missingTechnicalInfo,
      architecturalRisks,
      relevantFiles,
      steps: [
        {
          id: 'step_1',
          phase: 'inspect',
          title: 'Inspeksi file terdampak, log runtime, dan error preview',
          status: 'pending',
          dependsOn: [],
          requiredFiles: relevantFiles,
          failureInfo: lastError || null,
        },
        {
          id: 'step_2',
          phase: 'repair',
          title: 'Terapkan patch minimal untuk akar masalah',
          status: 'pending',
          dependsOn: ['step_1'],
          requiredFiles: relevantFiles,
          expectedModifications: relevantFiles.slice(0, 4),
          acceptanceCriteria: ['Akar masalah diperbaiki tanpa regresi pada modul lain'],
        },
        {
          id: 'step_3',
          phase: 'verify',
          title: 'Jalankan validasi proyek & pengujian regresi',
          status: 'pending',
          dependsOn: ['step_2'],
          verificationCommands: ['validate_project', 'build_project', 'run_tests'],
          acceptanceCriteria: ['Seluruh pengujian target & regresi lulus'],
        },
      ],
      verificationCriteria: [
        'Error runtime/preview teratasi',
        'Validasi proyek dan pengujian (bila tersedia) lulus tanpa error',
      ],
    };
  }

  if (intent === 'new_app') {
    const wantsDbOrBackend =
      FULLSTACK_KEYWORDS.test(prompt) ||
      (PERSISTENT_DATA_APP_KEYWORDS.test(prompt) && !EXPLICIT_STATIC_KEYWORDS.test(prompt));
    const needsDb = wantsDbOrBackend;
    const steps: StructuredPlanStep[] = [
      {
        id: 'step_1',
        phase: 'design',
        title: 'Rancang struktur UI responsif, alur data, dan komponen utama',
        status: 'pending',
        dependsOn: [],
        requiredFiles: relevantFiles,
      },
      ...(needsDb
        ? [{
            id: 'step_2',
            phase: 'implement' as const,
            title: 'Tulis skema PostgreSQL (schema.sql) & antarmuka penuh (index.html)',
            status: 'pending' as const,
            dependsOn: ['step_1'],
            expectedModifications: ['schema.sql', 'index.html'],
            acceptanceCriteria: ['Skema relasional valid dan UI terhubung ke data persisten nyata'],
          }]
        : [{
            id: 'step_2',
            phase: 'implement' as const,
            title: 'Implementasikan antarmuka aplikasi lengkap (index.html)',
            status: 'pending' as const,
            dependsOn: ['step_1'],
            expectedModifications: ['index.html'],
            acceptanceCriteria: ['UI responsif, bebas placeholder starter, dan kontrol berfungsi penuh'],
          }]),
      {
        id: 'step_3',
        phase: 'verify',
        title: needsDb ? 'Verifikasi skema, validasi proyek, dan pratinjau aktif' : 'Verifikasi antarmuka, validasi proyek, dan pratinjau aktif',
        status: 'pending',
        dependsOn: ['step_2'],
        verificationCommands: needsDb ? ['check_migrations', 'validate_project', 'build_project', 'run_tests'] : ['validate_project', 'build_project'],
      },
    ];
    return {
      intent,
      complexity,
      objective,
      requiresHeavyPlanning: true,
      requirements,
      mandatoryRequirements,
      optionalRequirements,
      ambiguities,
      missingTechnicalInfo,
      architecturalRisks,
      relevantFiles,
      steps,
      verificationCriteria: [
        'index.html lengkap, responsif, dan bebas template starter',
        ...(needsDb ? ['Skema PostgreSQL valid bila aplikasi menggunakan database'] : []),
        'validate_project lulus tanpa error maupun kebocoran secret',
      ],
    };
  }

  // fullstack_feature
  return {
    intent,
    complexity,
    objective,
    requiresHeavyPlanning: true,
    requirements,
    mandatoryRequirements,
    optionalRequirements,
    ambiguities,
    missingTechnicalInfo,
    architecturalRisks,
    relevantFiles,
    steps: [
      {
        id: 'step_1',
        phase: 'inspect',
        title: 'Inspeksi file proyek & dependensi terkait',
        status: 'pending',
        dependsOn: [],
        requiredFiles: relevantFiles,
      },
      {
        id: 'step_2',
        phase: 'implement',
        title: 'Terapkan pembaruan multi-file (frontend, skema/API, logika)',
        status: 'pending',
        dependsOn: ['step_1'],
        requiredFiles: relevantFiles,
        expectedModifications: relevantFiles.slice(0, 6),
        acceptanceCriteria: ['Fitur baru terintegrasi penuh tanpa merusak kontrak eksisting'],
      },
      {
        id: 'step_3',
        phase: 'verify',
        title: 'Jalankan validasi, build/test, dan perbaiki error bila ada',
        status: 'pending',
        dependsOn: ['step_2'],
        verificationCommands: ['validate_project', 'build_project', 'run_tests'],
      },
    ],
    verificationCriteria: [
      'Fitur baru terintegrasi tanpa merusak fitur sebelumnya',
      'validate_project dan pengujian lulus',
    ],
  };
}

/**
 * Dynamically replans when requirements change or failures occur while preserving all completed (`done`) steps.
 */
export function replanExecutionPlan(params: {
  previousPlan: AgentExecutionPlan;
  updatedPrompt: string;
  mode?: 'build' | 'discuss';
  projectType?: ProjectType;
  existingFiles: string[];
  lastError?: string | null;
}): AgentExecutionPlan {
  const {
    previousPlan,
    updatedPrompt,
    mode = 'build',
    projectType = 'web',
    existingFiles,
    lastError = null,
  } = params;

  const completedSteps = previousPlan.steps.filter((s) => s.status === 'done');
  const freshPlan = buildExecutionPlan({
    prompt: updatedPrompt,
    mode,
    projectType,
    existingFiles,
    lastError,
    isBlankStarter: false,
  });

  const lastCompletedId = completedSteps.length > 0 ? completedSteps[completedSteps.length - 1].id : null;
  const completedTitles = new Set(completedSteps.map((s) => s.title.toLowerCase().trim()));
  const newPendingSteps: StructuredPlanStep[] = [];
  let nextIdx = completedSteps.length + 1;

  for (const step of freshPlan.steps) {
    if (completedTitles.has(step.title.toLowerCase().trim())) continue;
    const prevId = newPendingSteps.length > 0 ? newPendingSteps[newPendingSteps.length - 1].id : lastCompletedId;
    newPendingSteps.push({
      ...step,
      id: `step_${nextIdx}`,
      dependsOn: prevId ? [prevId] : [],
    });
    nextIdx += 1;
  }

  return {
    ...freshPlan,
    requirements: Array.from(new Set([...previousPlan.requirements, ...freshPlan.requirements])).slice(0, 12),
    mandatoryRequirements: Array.from(
      new Set([...(previousPlan.mandatoryRequirements || []), ...(freshPlan.mandatoryRequirements || [])])
    ).slice(0, 10),
    optionalRequirements: Array.from(
      new Set([...(previousPlan.optionalRequirements || []), ...(freshPlan.optionalRequirements || [])])
    ).slice(0, 6),
    relevantFiles: Array.from(new Set([...previousPlan.relevantFiles, ...freshPlan.relevantFiles])).slice(0, 12),
    steps: [...completedSteps, ...newPendingSteps],
    verificationCriteria: Array.from(
      new Set([...previousPlan.verificationCriteria, ...freshPlan.verificationCriteria])
    ),
  };
}

export function formatPlanMarkdown(plan: AgentExecutionPlan): string {
  const lines: string[] = [];
  lines.push(`Tujuan: ${plan.objective}`);
  lines.push(`Klasifikasi: ${plan.intent} (kompleksitas: ${plan.complexity})`);
  if (plan.activeSkills && plan.activeSkills.length > 0) {
    lines.push(`Skill Opsional: ${plan.activeSkills.join(', ')}`);
  }
  if (plan.ambiguities && plan.ambiguities.length > 0) {
    lines.push(`Catatan Ambiguitas: ${plan.ambiguities.join(' | ')}`);
  }
  if (plan.architecturalRisks && plan.architecturalRisks.length > 0) {
    lines.push(
      `Risiko Arsitektur: ${plan.architecturalRisks.map((r) => `[${r.area}/${r.severity}] ${r.detail}`).join(' ; ')}`
    );
  }
  if (plan.steps.length > 0) {
    lines.push('Langkah:');
    plan.steps.forEach((step, idx) => {
      const icon = step.status === 'done' ? '[x]' : step.status === 'failed' ? '[!]' : '[ ]';
      const verifyHint =
        step.verificationCommands && step.verificationCommands.length > 0
          ? ` (verifikasi: ${step.verificationCommands.join(', ')})`
          : '';
      lines.push(`${idx + 1}. ${icon} ${step.title}${verifyHint}`);
    });
  }
  return lines.join('\n');
}

export function advancePlanForTool(
  plan: AgentExecutionPlan,
  toolName: string,
  status: 'running' | 'success' | 'error'
): AgentExecutionPlan {
  if (toolName === 'update_project_memory') return plan;
  const phaseMap: Record<string, StructuredPlanStep['phase']> = {
    list_files: 'inspect',
    read_file: 'inspect',
    search_files: 'inspect',
    inspect_dependencies: 'inspect',
    workspace_diff: 'inspect',
    write_file: 'implement',
    edit_file: 'implement',
    delete_file: 'implement',
    create_directory: 'implement',
    install_dependencies: 'implement',
    validate_project: 'verify',
    run_tests: 'verify',
    build_project: 'verify',
    run_command: 'verify',
    read_logs: 'inspect',
    query_code_index: 'inspect',
    web_search: 'inspect',
    web_fetch: 'inspect',
    inspect_runtime: 'verify',
    verify_browser: 'verify',
    check_migrations: 'verify',
    rollback_checkpoint: 'repair',
  };

  const targetPhase = phaseMap[toolName] || 'implement';
  let matched = false;
  const nextSteps = plan.steps.map((step) => {
    if (!matched && (step.phase === targetPhase || (targetPhase === 'implement' && step.phase === 'repair'))) {
      matched = true;
      return {
        ...step,
        status: status === 'running' ? ('running' as const) : status === 'success' ? ('done' as const) : ('failed' as const),
      };
    }
    // Mark earlier design/inspect steps done once implementation begins
    if (targetPhase === 'implement' && (step.phase === 'design' || step.phase === 'inspect') && step.status === 'pending') {
      return { ...step, status: 'done' as const };
    }
    if (targetPhase === 'verify' && (step.phase === 'design' || step.phase === 'inspect' || step.phase === 'implement') && step.status === 'running') {
      return { ...step, status: 'done' as const };
    }
    return step;
  });

  return { ...plan, steps: nextSteps };
}
