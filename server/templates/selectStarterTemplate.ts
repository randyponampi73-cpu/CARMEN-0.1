import { findProjectTemplateById, type ProjectTemplate } from './projectTemplates';

export interface StarterTemplateSelection {
  templateId: string | null;
  reason: 'explicit' | 'explicit_blank' | 'keyword_match' | 'unsupported_framework' | 'info_request' | 'no_match';
}

const INFO_ONLY_REQUEST_RE =
  /^\s*(?:(?:tolong|mohon|bisa|please|can you|could you)\s+)*(?:apa\s+itu|jelaskan|terangkan|bagaimana|mengapa|kenapa|cari|carikan|find|search|look up|research|explain|tell me|what\s+is|what\s+are|where|when|why|how\s+does|how\s+do|which|who)\b/i;

const BUILD_ACTION_RE =
  /\b(?:buat(?:kan)?|bangun(?:kan)?|bikin(?:kan)?|rancang|ciptakan|kembangkan|implementasi(?:kan)?|build|create|make|implement|develop|scaffold|generate|init(?:ialize)?|starter)\b/i;

/**
 * Frameworks not supported by Carmen's local preview bundler/sandbox.
 * When a user explicitly asks for one of these, do not silently coerce to an unrelated starter.
 */
const UNSUPPORTED_FRAMEWORK_RE =
  /\b(?:next\.?js|nuxt(?:\.?js)?|vue(?:\.?js)?|svelte(?:kit)?|astro|angular|solid(?:js)?|qwik|remix|expo|react\s+native|flutter|django|laravel|rails|flask|fastapi|spring\s+boot)\b/i;

const KEYWORD_RULES: ReadonlyArray<{ pattern: RegExp; templateId: string }> = [
  // Express backend explicitly requested
  {
    pattern: /\bexpress(?:\.?js)?\b/i,
    templateId: 'web-express-api-postgres',
  },
  // Node / REST backend API (id & en)
  {
    pattern: /\b(?:rest\s*api|backend\s*api|node\s*(?:rest\s*)?api|api\s*server|server\s*api|layanan\s*api|microservice)\b/i,
    templateId: 'web-node-api-postgres',
  },
  // Todo / task list starter (id & en)
  {
    pattern: /\b(?:todo(?:\s*list)?|to-?do|daftar\s+tugas|task\s+manager|manajemen\s+tugas)\b/i,
    templateId: 'web-todo-postgres',
  },
  // Inventory / POS UMKM starter (id & en)
  {
    pattern: /\b(?:kasir|point\s+of\s+sale|\bpos\b|inventaris|inventory|stok\s+(?:barang|produk)|gudang\s+umkm|umkm)\b/i,
    templateId: 'web-umkm-inventory',
  },
  // React + Vite / React + TypeScript / Tailwind (id & en)
  {
    pattern: /\b(?:react(?:\.?js)?|vite\s+react|tsx|jsx)\b/i,
    templateId: 'web-react-vite-ts',
  },
  // Vanilla TypeScript + Vite explicitly requested (no React)
  {
    pattern: /\b(?:vanilla\s+(?:ts|typescript)|vite\s+(?:ts|typescript)|typescript\s+vite|vite\s+vanilla)\b/i,
    templateId: 'web-vanilla-vite-ts',
  },
  // Static HTML / CSS / JS explicitly requested (id & en)
  {
    pattern:
      /\b(?:html\s*statis|static\s*html|website\s*statis|web\s*statis|halaman\s*statis|landing\s*(?:page\s*)?statis|static\s+(?:site|website|page|landing)|html\s*[/,&+]\s*css(?:\s*[/,&+]\s*(?:js|javascript))?|tanpa\s+framework|without\s+(?:a\s+)?framework|vanilla\s+html)\b/i,
    templateId: 'web-static-html',
  },
];

/**
 * Selects an appropriate local starter template based on bilingual (`id` / `en`) prompt keywords.
 * Adapted from bolt.diy `selectStarterTemplate.ts` (MIT License) with Carmen's fail-safe contract:
 * - Explicit user choice (`explicitTemplateId`) ALWAYS wins (including `'blank'`).
 * - Information-only requests, unsupported frameworks, and unmatched prompts return `null`
 *   so Carmen preserves its existing blank-project default behavior.
 */
export function selectStarterTemplate(options: {
  prompt?: string;
  explicitTemplateId?: string;
}): StarterTemplateSelection {
  const explicit = typeof options.explicitTemplateId === 'string' ? options.explicitTemplateId.trim() : '';

  if (explicit) {
    if (explicit.toLowerCase() === 'blank') {
      return { templateId: null, reason: 'explicit_blank' };
    }
    const matched = findProjectTemplateById(explicit);
    if (matched) {
      return { templateId: matched.id, reason: 'explicit' };
    }
    // Unknown explicit templateId keeps existing fallback-to-blank behavior without guessing
    return { templateId: null, reason: 'explicit_blank' };
  }

  const prompt = typeof options.prompt === 'string' ? options.prompt.trim() : '';
  if (!prompt) {
    return { templateId: null, reason: 'no_match' };
  }

  if (INFO_ONLY_REQUEST_RE.test(prompt) && !BUILD_ACTION_RE.test(prompt)) {
    return { templateId: null, reason: 'info_request' };
  }

  if (UNSUPPORTED_FRAMEWORK_RE.test(prompt)) {
    return { templateId: null, reason: 'unsupported_framework' };
  }

  for (const rule of KEYWORD_RULES) {
    if (rule.pattern.test(prompt)) {
      const tpl = findProjectTemplateById(rule.templateId);
      if (tpl) {
        return { templateId: tpl.id, reason: 'keyword_match' };
      }
    }
  }

  return { templateId: null, reason: 'no_match' };
}

/**
 * Resolves the concrete `ProjectTemplate` (or `undefined` for blank project) during `POST /api/projects`.
 */
export function resolveProjectTemplateForCreation(params: {
  templateId?: string;
  initialPrompt?: string;
}): ProjectTemplate | undefined {
  const selection = selectStarterTemplate({
    explicitTemplateId: params.templateId,
    prompt: params.initialPrompt,
  });
  return selection.templateId ? findProjectTemplateById(selection.templateId) : undefined;
}
