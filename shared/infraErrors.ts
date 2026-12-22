export type InfraErrorCode =
  | 'docker_image_pull'
  | 'sandbox_unavailable'
  | 'sandbox_timeout_or_killed'
  | 'npm_network_or_disk'
  | 'browser_unavailable';

export interface InfrastructureErrorClassification {
  isInfrastructure: boolean;
  code: InfraErrorCode | null;
  userMessageId: string;
  userMessageEn: string;
}

const NON_INFRA_RESULT: InfrastructureErrorClassification = {
  isInfrastructure: false,
  code: null,
  userMessageId: '',
  userMessageEn: '',
};

const FIX_WITH_AI_PREFIXES = [
  'perbaiki error berikut pada proyek:',
  'fix the following error in the project:',
];

export function isFixWithAiPrompt(prompt: string): boolean {
  const lower = String(prompt || '').trimStart().toLowerCase();
  return FIX_WITH_AI_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

export function stripFixWithAiPrefix(prompt: string): string {
  const trimmed = String(prompt || '').trimStart();
  const lower = trimmed.toLowerCase();
  for (const prefix of FIX_WITH_AI_PREFIXES) {
    if (lower.startsWith(prefix)) {
      return trimmed.slice(prefix.length).trim();
    }
  }
  return trimmed;
}

/**
 * Classifies whether a runtime/build/install error originates from platform/sandbox
 * infrastructure (Docker pull, daemon unavailable, sandbox OOM/timeout, disk ENOSPC,
 * or npm registry network outage) rather than application source code.
 *
 * Infrastructure errors MUST NOT be dispatched to the AI agent as code-repair tasks.
 */
export function classifyInfrastructureError(rawText: string): InfrastructureErrorClassification {
  const text = String(rawText || '').trim();
  if (!text) return NON_INFRA_RESULT;

  // 1. Docker / Podman image pull failures or leaked pull-progress stderr
  if (
    /SANDBOX_IMAGE_PULL_FAILED/i.test(text) ||
    /Unable to find image ['"][^'"]+['"] locally/i.test(text) ||
    /(?:^|\n)\s*[0-9a-f]{6,}:\s*(?:Pulling fs layer|Waiting|Downloading|Verifying Checksum|Download complete|Extracting|Pull complete)\b/i.test(
      text
    ) ||
    /(?:^|\n)\s*(?:Pulling from |Digest:\s*sha256:|Status:\s*Downloaded newer image)/i.test(text) ||
    /\b(?:manifest unknown|pull access denied|toomanyrequests:.*pull rate limit)\b/i.test(text)
  ) {
    return {
      isInfrastructure: true,
      code: 'docker_image_pull',
      userMessageId:
        'Error berasal dari penyiapan image sandbox Docker/Podman, bukan bug pada kode proyek. Tunggu unduhan image selesai atau periksa koneksi registry Docker lalu klik Coba Lagi.',
      userMessageEn:
        'This error comes from Docker/Podman sandbox image preparation, not a bug in your project code. Wait for the image pull to finish or check Docker registry connectivity, then retry.',
    };
  }

  // 2. Sandbox isolation / Docker daemon unavailable
  if (
    /SANDBOX_ISOLATION_UNAVAILABLE/i.test(text) ||
    /Cannot connect to the Docker daemon|Is the docker daemon running|permission denied while trying to connect to the Docker daemon/i.test(
      text
    ) ||
    /\b(?:docker|podman):\s*(?:command not found|not found)\b/i.test(text)
  ) {
    return {
      isInfrastructure: true,
      code: 'sandbox_unavailable',
      userMessageId:
        'Sandbox isolasi OS (Docker/Podman/Linux namespace) sedang tidak tersedia di host. Ini adalah kendala infrastruktur, bukan bug kode proyek — periksa layanan Docker/sandbox lalu coba lagi.',
      userMessageEn:
        'OS sandbox isolation (Docker/Podman/Linux namespace) is unavailable on the host. This is an infrastructure issue, not a project code bug — check the Docker/sandbox service and retry.',
    };
  }

  // 3. Headless browser verification unavailable (Chromium / playwright-core missing or launch failure)
  if (
    /Browser Verification Status:\s*BLOCKED\b/i.test(text) ||
    /Headless Chromium\s+(?:binary tidak tersedia|gagal diluncurkan|executable tidak ditemukan)/i.test(text) ||
    /Paket playwright-core tidak tersedia/i.test(text)
  ) {
    return {
      isInfrastructure: true,
      code: 'browser_unavailable',
      userMessageId:
        'Verifikasi browser (verify_browser) tidak dapat dijalankan karena Headless Chromium atau playwright-core tidak tersedia/gagal diinisialisasi di lingkungan server. Ini kendala infrastruktur, bukan bug kode proyek.',
      userMessageEn:
        'Browser verification (verify_browser) could not run because Headless Chromium or playwright-core is unavailable or failed to launch on the server. This is an infrastructure issue, not a project code bug.',
    };
  }

  // 4. Disk full (ENOSPC) or transient registry network/proxy failures during npm/bun install
  if (
    /\bENOSPC\b|no space left on device|npm error nospc/i.test(text) ||
    /\bEGRESS_PROXY\b|network timeout at:\s*https?:\/\/registry/i.test(text) ||
    (/(?:\bnpm\b|\bbun\b|registry\.npmjs\.org|Instalasi dependensi|DEP_INSTALL_FAILED)/i.test(text) &&
      /\b(?:ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNRESET|ESOCKETTIMEDOUT|E502|E503|E504|ECONNREFUSED)\b/i.test(text))
  ) {
    return {
      isInfrastructure: true,
      code: 'npm_network_or_disk',
      userMessageId:
        'Instalasi paket gagal karena kendala ruang disk/tmpfs atau jaringan ke registry npm, bukan kesalahan kode proyek. Periksa ruang disk/koneksi lalu jalankan ulang instalasi di tab Terminal.',
      userMessageEn:
        'Package installation failed due to disk/tmpfs space or npm registry network issues, not a project code bug. Check disk/network availability and retry installation from the Terminal tab.',
    };
  }

  // 5. Sandbox watchdog timeout or cgroup OOM/process kill
  if (
    /\[Timeout:\s*proses dihentikan/i.test(text) ||
    /\[Kuota (?:proses|memori)\s*\([^)]+\)\s*terlampaui/i.test(text) ||
    /\b(?:SANDBOX_TIMEOUT|OOMKilled)\b/i.test(text) ||
    (/\b(?:exit\s+137|SIGKILL)\b/i.test(text) && /\b(?:docker|podman|linux-namespace|sandbox|npm\s+install|npm\s+ci)\b/i.test(text))
  ) {
    return {
      isInfrastructure: true,
      code: 'sandbox_timeout_or_killed',
      userMessageId:
        'Proses sandbox dihentikan karena melewati batas waktu atau kuota memori/proses host, bukan kesalahan sintaks kode proyek. Coba ulangi perintah atau periksa batas sumber daya sandbox.',
      userMessageEn:
        'The sandbox process was terminated due to a host timeout or memory/process quota limit, not a project code syntax error. Retry the command or review sandbox resource limits.',
    };
  }

  return NON_INFRA_RESULT;
}
