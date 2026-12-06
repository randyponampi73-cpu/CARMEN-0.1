import { classifyAgentIntent } from '../agent/planner';
import type { SkillDiscoveryContext, SkillDiscoveryMatch, SkillMetadata } from './types';

export const AUTO_DISCOVERY_THRESHOLD = 0.36;
export const MAX_AUTO_SKILLS_PER_TURN = 3;

const SLASH_COMMAND_RE = /(?:^|\s)\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=$|[\s,.;:!?])/g;

export function parseSkillSlashCommands(prompt: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const text = prompt || '';
  let match: RegExpExecArray | null;
  SLASH_COMMAND_RE.lastIndex = 0;
  while ((match = SLASH_COMMAND_RE.exec(text)) !== null) {
    const slug = match[1].toLowerCase();
    if (!seen.has(slug)) {
      seen.add(slug);
      found.push(slug);
    }
  }
  return found;
}

function tokenizePrompt(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 2)
  );
}

export function detectWorkspaceFrameworks(existingFiles: string[], stack: string): string[] {
  const detected = new Set<string>();
  const stackLower = (stack || '').toLowerCase();
  const filesLower = existingFiles.map((f) => f.toLowerCase());
  const joined = `${stackLower} ${filesLower.join(' ')}`;

  if (/\breact\b/.test(stackLower) || filesLower.some((f) => f.endsWith('.tsx') || f.endsWith('.jsx'))) {
    detected.add('react');
  }
  if (filesLower.some((f) => f.includes('next.config')) || /\bnext(\.?js)?\b/.test(stackLower)) {
    detected.add('nextjs');
  }
  if (filesLower.some((f) => f.includes('vite.config')) || /\bvite\b/.test(stackLower)) {
    detected.add('vite');
  }
  if (filesLower.some((f) => f.includes('tsconfig') || f.endsWith('.ts') || f.endsWith('.tsx')) || /\btypescript\b/.test(stackLower)) {
    detected.add('typescript');
  }
  if (filesLower.some((f) => f.includes('tailwind')) || /\btailwind\b/.test(stackLower)) {
    detected.add('tailwind');
  }
  if (filesLower.some((f) => f.endsWith('.vue')) || /\bvue\b/.test(stackLower)) {
    detected.add('vue');
  }
  if (filesLower.some((f) => f.endsWith('.svelte')) || /\bsvelte\b/.test(stackLower)) {
    detected.add('svelte');
  }
  if (/\bexpress\b/.test(joined) || filesLower.some((f) => f === 'server.ts' || f === 'server.js')) {
    detected.add('express');
    detected.add('nodejs');
  }
  if (/\bfastify\b/.test(joined)) {
    detected.add('fastify');
    detected.add('nodejs');
  }
  if (filesLower.some((f) => f === 'package.json')) {
    detected.add('nodejs');
  }
  if (filesLower.some((f) => f.endsWith('.py') || f === 'requirements.txt' || f === 'pyproject.toml') || /\b(python|fastapi|django)\b/.test(stackLower)) {
    detected.add('python');
    if (/\bfastapi\b/.test(joined)) detected.add('fastapi');
    if (/\bdjango\b/.test(joined)) detected.add('django');
  }
  if (filesLower.some((f) => f === 'go.mod' || f.endsWith('.go')) || /\bgolang\b/.test(stackLower)) {
    detected.add('go');
  }
  if (filesLower.some((f) => f === 'cargo.toml' || f.endsWith('.rs')) || /\brust\b/.test(stackLower)) {
    detected.add('rust');
  }
  if (filesLower.some((f) => f.includes('prisma')) || /\bprisma\b/.test(stackLower)) {
    detected.add('prisma');
  }
  if (filesLower.some((f) => f.includes('drizzle')) || /\bdrizzle\b/.test(stackLower)) {
    detected.add('drizzle');
  }
  if (filesLower.some((f) => f.endsWith('.sql')) || /\b(postgres|postgresql|sqlite|sql)\b/.test(stackLower)) {
    detected.add('sql');
    if (/\bpostgres/.test(joined)) detected.add('postgresql');
    if (/\bsqlite/.test(joined)) detected.add('sqlite');
  }
  if (/\bredis\b/.test(joined)) detected.add('redis');
  if (/\bmongo/.test(joined)) detected.add('mongodb');
  if (/\bgraphql\b/.test(joined)) detected.add('graphql');
  if (filesLower.some((f) => f.includes('playwright')) || /\bplaywright\b/.test(stackLower)) {
    detected.add('playwright');
  }
  if (filesLower.some((f) => f.includes('vitest')) || /\bvitest\b/.test(stackLower)) {
    detected.add('vitest');
  }
  if (filesLower.some((f) => f.includes('dockerfile') || f.includes('docker-compose'))) {
    detected.add('docker');
  }
  if (filesLower.some((f) => f.includes('capacitor.config')) || /\bcapacitor\b/.test(stackLower)) {
    detected.add('capacitor');
  }
  if (filesLower.some((f) => f.includes('manifest.json') || f.includes('manifest.webmanifest') || f.includes('sw.js'))) {
    detected.add('pwa');
  }

  return Array.from(detected);
}

function scoreAutoSkill(
  skill: SkillMetadata,
  ctx: SkillDiscoveryContext,
  intent: ReturnType<typeof classifyAgentIntent>['intent'],
  promptLower: string,
  tokens: Set<string>,
  workspaceFrameworks: Set<string>
): { confidence: number; matchedTriggers: string[]; reasons: string[] } {
  let score = 0;
  const matchedTriggers: string[] = [];
  const reasons: string[] = [];

  for (const trigger of skill.manifest.triggers) {
    const trigLower = trigger.trim().toLowerCase();
    if (!trigLower) continue;
    let hit: boolean;
    if (trigLower.includes(' ')) {
      const escaped = trigLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      hit = new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9])`, 'i').test(promptLower);
    } else if (trigLower.includes('-') || trigLower.includes('/')) {
      const escaped = trigLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      hit = tokens.has(trigLower) || new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9])`, 'i').test(promptLower);
    } else {
      // Exact word token only — prevents short triggers ('ui', 'orm', 'ttl', 'rag', 'ci', 'sse', 'api')
      // from matching inside unrelated words ('build', 'form', 'title', 'storage', 'social', 'class', 'rapid').
      hit = tokens.has(trigLower);
    }
    if (hit) {
      matchedTriggers.push(trigger);
      score += 0.36;
    }
  }
  if (matchedTriggers.length > 0) {
    score = Math.min(0.68, score);
    reasons.push(`Cocok pemicu: ${matchedTriggers.slice(0, 3).join(', ')}`);
  }

  let tagHits = 0;
  for (const tag of skill.manifest.tags) {
    const t = tag.toLowerCase();
    if (tokens.has(t) || (t.includes('-') && promptLower.includes(t))) {
      tagHits += 1;
    }
  }
  if (tagHits > 0) {
    score += Math.min(0.24, tagHits * 0.12);
    reasons.push(`${tagHits} tag relevan`);
  }

  const skillFrameworks = skill.manifest.frameworks || [];
  let frameworkHits = 0;
  for (const fw of skillFrameworks) {
    const f = fw.toLowerCase();
    const isMultiToken = f.includes('-') || f.includes('.') || f.includes(' ');
    if (tokens.has(f) || (isMultiToken && promptLower.includes(f))) {
      frameworkHits += 1;
    } else if (workspaceFrameworks.has(f) && score > 0.15) {
      score += 0.08;
    }
  }
  if (frameworkHits > 0) {
    score += Math.min(0.28, frameworkHits * 0.14);
    reasons.push(`Cocok framework (${frameworkHits})`);
  }

  const slugParts = skill.slug.split('-').filter((w) => w.length >= 3);
  const slugHits = slugParts.filter((w) => tokens.has(w)).length;
  if (slugHits >= 2 || (slugParts.length === 1 && slugHits === 1)) {
    score += 0.22;
  }

  // Domain & intent contextual boosts
  const filesLower = ctx.existingFiles.map((f) => f.toLowerCase());
  const hasSchema = filesLower.some((f) => f === 'schema.sql' || f.endsWith('.sql'));
  const hasDockerfile = filesLower.some((f) => f.includes('dockerfile') || f.includes('docker-compose'));
  const hasTests = filesLower.some((f) => /test|spec/.test(f));

  if (skill.category === 'agents') {
    const asksSkillWork = /\b(skill|skill\.md|buat skill|validasi skill|create skill)\b/i.test(promptLower);
    if (!asksSkillWork) {
      score = Math.min(score, 0.2);
    } else {
      score += 0.4;
      reasons.push('Permintaan terkait authoring/validasi Skill');
    }
  } else if (skill.category === 'ai-engineering') {
    if (/\b(llm|rag|embedding|vector|prompt|agent|tool calling|function calling|streaming|openai|anthropic|gemini|context memory)\b/i.test(promptLower)) {
      score += 0.38;
      reasons.push('Konteks AI/LLM engineering');
    }
  } else if (skill.category === 'frontend') {
    if (/\b(react|next\.?js|vue|svelte|tailwind|css|ui|ux|component|accessibility|wcag|a11y|responsive|hydration|vite)\b/i.test(promptLower)) {
      score += 0.34;
      reasons.push('Konteks frontend engineering');
    }
  } else if (skill.category === 'backend') {
    if (/\b(express|fastify|fastapi|django|golang|rust|java|spring|queue|worker|bullmq|cron|cache|background job|middleware|server)\b/i.test(promptLower)) {
      score += 0.34;
      reasons.push('Konteks backend engineering');
    }
  } else if (skill.category === 'api') {
    if (/\b(rest|openapi|swagger|graphql|websocket|sse|webhook|idempotency|rate limit|versioning|sdk|integration)\b/i.test(promptLower)) {
      score += 0.36;
      reasons.push('Konteks API & integrasi');
    }
  } else if (skill.category === 'cloud') {
    if (/\b(aws|gcp|azure|cloudflare|serverless|edge|s3|r2|gcs|cloud run|lambda|workers|object storage)\b/i.test(promptLower)) {
      score += 0.36;
      reasons.push('Konteks cloud & edge infrastructure');
    }
  } else if (skill.category === 'mobile') {
    if (/\b(pwa|service worker|offline|mobile|responsive|touch|capacitor|webview|manifest|ios|android)\b/i.test(promptLower)) {
      score += 0.36;
      reasons.push('Konteks mobile web / PWA / Capacitor');
    }
  } else if (skill.category === 'release') {
    if (/\b(vercel|netlify|cloudflare pages|release|rollback|zero-downtime|production readiness|smoke test|go-live)\b/i.test(promptLower)) {
      score += 0.36;
      reasons.push('Konteks release & deployment');
    }
  } else if (skill.category === 'debugging') {
    if (intent === 'bug_repair' || Boolean(ctx.lastError)) {
      score += ctx.lastError ? 0.42 : 0.34;
      reasons.push(ctx.lastError ? 'Error runtime/build terdeteksi' : 'Intent perbaikan bug');
    }
  } else if (skill.category === 'database') {
    if (/\b(sql|database|tabel|table|schema|migrasi|migration|sqlite|postgres|postgresql|redis|prisma|drizzle|mongo|mongodb|indeks|index|query)\b/i.test(promptLower)) {
      score += 0.36;
      reasons.push('Konteks skema/database');
    } else if (hasSchema && intent === 'fullstack_feature') {
      score += 0.2;
    }
  } else if (skill.category === 'security') {
    if (
      /\b(security|keamanan|audit|vulnerab|kerentanan|xss|sqli|sql injection|ssrf|csrf|secret|api key|auth|oauth|oidc|jwt|rbac|owasp|token|encrypt|threat model|upload)\b/i.test(
        promptLower
      )
    ) {
      score += 0.42;
      reasons.push('Permintaan keamanan/audit');
    }
  } else if (skill.category === 'testing') {
    if (/\b(test|uji|pengujian|playwright|e2e|unit test|integration test|vitest|jest|tdd|mock|spec|coverage)\b/i.test(promptLower)) {
      score += 0.38;
      reasons.push('Permintaan pengujian otomatis');
    } else if (hasTests && intent === 'bug_repair') {
      score += 0.16;
    }
  } else if (skill.category === 'devops') {
    if (
      /\b(docker|container|kubernetes|k8s|terraform|iac|observability|telemetry|deploy|deployment|ci|cd|github actions|env|environment|cloud run|caddy|nginx|linux)\b/i.test(
        promptLower
      ) ||
      (hasDockerfile && /\b(build|run|deploy|container)\b/i.test(promptLower))
    ) {
      score += 0.38;
      reasons.push('Konteks DevOps/container/deployment');
    }
  } else if (skill.category === 'architecture') {
    if (
      ctx.mode === 'discuss' ||
      /\b(arsitektur|architecture|system design|desain sistem|monolith|microservices|event-driven|ddd|multi-tenant|saas|api design|openapi|rest api|dokumentasi|readme)\b/i.test(
        promptLower
      )
    ) {
      score += 0.35;
      reasons.push(ctx.mode === 'discuss' ? 'Mode Diskusi arsitektur' : 'Konteks desain/arsitektur');
    }
  } else if (skill.category === 'development') {
    if (intent === 'new_app' || intent === 'fullstack_feature') {
      if (skill.slug === 'fullstack-development' && /\b(fullstack|full-stack|api|schema|database|backend)\b/i.test(promptLower)) {
        score += 0.4;
        reasons.push('Pengembangan fullstack');
      } else if (skill.slug === 'frontend-design' && /\b(ui|ux|desain|tampilan|landing|dashboard|responsif|css|tailwind|halaman)\b/i.test(promptLower)) {
        score += 0.38;
        reasons.push('Desain antarmuka frontend');
      } else if (skill.slug === 'backend-development' && /\b(backend|express|endpoint|route|middleware|server|rest|api)\b/i.test(promptLower)) {
        score += 0.38;
        reasons.push('Pengembangan backend API');
      } else if (skill.slug === 'code-generation' && intent === 'new_app') {
        score += 0.36;
        reasons.push('Pembuatan aplikasi baru');
      } else if (skill.slug === 'refactoring' && /\b(refactor|rapikan|bersihkan|modular|struktur ulang)\b/i.test(promptLower)) {
        score += 0.4;
        reasons.push('Permintaan refactoring');
      } else if (skill.slug === 'code-review' && /\b(review|tinjau|periksa kode)\b/i.test(promptLower)) {
        score += 0.4;
        reasons.push('Permintaan code review');
      }
    } else if (intent === 'simple_edit' && skill.slug === 'frontend-design' && /\b(ui|warna|layout|css|tampilan)\b/i.test(promptLower)) {
      score += 0.3;
    }
  }

  return {
    confidence: Number(Math.min(0.99, Math.max(0, score)).toFixed(2)),
    matchedTriggers,
    reasons,
  };
}

export interface DiscoveryOutcome {
  matches: SkillDiscoveryMatch[];
  discoveredCount: number;
  warnings: string[];
}

export function discoverRelevantSkills(
  ctx: SkillDiscoveryContext,
  availableSkills: SkillMetadata[]
): DiscoveryOutcome {
  const warnings: string[] = [];
  const discoveredCount = availableSkills.length;

  if (ctx.disableAllSkills) {
    return { matches: [], discoveredCount, warnings };
  }

  const enabledSkills = availableSkills.filter((s) => s.enabled);
  const slashSlugs = parseSkillSlashCommands(ctx.prompt);
  const explicitSlugs = Array.from(
    new Set([
      ...slashSlugs,
      ...(ctx.requestedSkillNames || []).map((s) => s.trim().toLowerCase()).filter(Boolean),
    ])
  );

  const bySlug = new Map<string, SkillMetadata>();
  for (const s of enabledSkills) {
    bySlug.set(s.slug.toLowerCase(), s);
  }
  const allBySlug = new Map<string, SkillMetadata>();
  for (const s of availableSkills) {
    allBySlug.set(s.slug.toLowerCase(), s);
  }

  const selected = new Map<string, SkillDiscoveryMatch>();

  for (const reqSlug of explicitSlugs) {
    const active = bySlug.get(reqSlug);
    if (active) {
      selected.set(active.slug, {
        skill: active,
        confidence: 1,
        reason: `Dipilih eksplisit oleh pengguna (/${active.slug}).`,
        explicit: true,
        matchedTriggers: [`/${active.slug}`],
      });
    } else {
      const disabledMatch = allBySlug.get(reqSlug);
      warnings.push(
        disabledMatch
          ? `Skill "/${reqSlug}" sedang dinonaktifkan; melanjutkan dengan kemampuan agent bawaan.`
          : `Skill "/${reqSlug}" tidak ditemukan; melanjutkan dengan kemampuan agent bawaan.`
      );
    }
  }

  const skillMode = ctx.skillMode || 'auto';
  if (skillMode === 'manual') {
    return {
      matches: Array.from(selected.values()),
      discoveredCount,
      warnings,
    };
  }

  // Auto / Advanced discovery scoring
  const promptLower = ctx.prompt.toLowerCase();
  const tokens = tokenizePrompt(ctx.prompt);
  const workspaceFrameworks = new Set(detectWorkspaceFrameworks(ctx.existingFiles, ctx.stack));
  const { intent } = classifyAgentIntent({
    prompt: ctx.prompt,
    mode: ctx.mode,
    existingFiles: ctx.existingFiles,
    hasRuntimeError: Boolean(ctx.lastError),
    isBlankStarter: ctx.existingFiles.length <= 1,
  });

  const minScore = intent === 'simple_edit' ? 0.42 : AUTO_DISCOVERY_THRESHOLD;
  const autoCandidates: SkillDiscoveryMatch[] = [];
  for (const skill of enabledSkills) {
    if (selected.has(skill.slug)) continue;
    // Never auto-activate untrusted, draft, or revoked skills unless explicitly requested by slash command
    if (skill.trustLevel === 'UNTRUSTED' || skill.trustLevel === 'DRAFT' || skill.trustLevel === 'REVOKED') {
      continue;
    }
    const { confidence, matchedTriggers, reasons } = scoreAutoSkill(
      skill,
      ctx,
      intent,
      promptLower,
      tokens,
      workspaceFrameworks
    );
    if (confidence >= minScore) {
      autoCandidates.push({
        skill,
        confidence,
        reason: reasons.join('; ') || `Relevan untuk intent ${intent}`,
        explicit: false,
        matchedTriggers,
      });
    }
  }

  autoCandidates.sort((a, b) => b.confidence - a.confidence || a.skill.slug.localeCompare(b.skill.slug));

  const remainingSlots = Math.max(0, MAX_AUTO_SKILLS_PER_TURN - selected.size);
  for (const cand of autoCandidates.slice(0, remainingSlots)) {
    selected.set(cand.skill.slug, cand);
  }

  return {
    matches: Array.from(selected.values()),
    discoveredCount,
    warnings,
  };
}
