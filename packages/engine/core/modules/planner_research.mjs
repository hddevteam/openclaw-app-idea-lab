/**
 * Research V2 (trend-driven) – multi-agent pipeline.
 *
 * Refactored to use research_pipeline.mjs shared skeleton + research_providers.mjs.
 * Run: node planner_research.mjs
 *
 * V2-specific behaviour:
 *   - Plan: diversity-aware query generation (random-domain exploration)
 *   - Ideate: broad micro-app ideas with domain/interaction quotas
 *   - Summarize: trend report in Markdown (runs in parallel with ideation)
 *   - Persist: trends report, sources, research log, dedupe & backlog merge
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isTooSimilar } from './rag_dedupe.mjs';
import { callWithRetry, extractJson, extractJsonArray } from '../../../shared/extract_json.mjs';
import {
  normalizeIdea,
  normalizeIdeaList,
  normalizeDiversityPlan,
  normalizeScoreCard,
  computeTotalScore,
} from '../../../shared/json_contract.mjs';
import { createEventLogger, generateRunId } from '../../../shared/event_logger.mjs';
import { createProviders } from './research_providers.mjs';
import { runResearchPipeline } from './research_pipeline.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.env.DAILY_APP_LAB_ROOT || path.resolve(HERE, '..', '..'));
const DATA = path.join(ROOT, 'runtime', 'data');
const LOGS_DIR = path.join(ROOT, 'runtime', 'logs');
const BACKLOG = path.join(DATA, 'idea_backlog.json');
const TRENDS_REPORT = path.join(DATA, 'trends_report.md');
const SOURCES_DATA = path.join(DATA, 'idea_sources.json');
const RAG_INDEX = path.join(DATA, 'rag_projects_index.json');
const JOBS_TAXONOMY = path.join(DATA, 'jobs_taxonomy.json');

const LANG = process.env.DAILY_APP_LAB_LANG || 'zh-CN';
// Strategy switch:
// - work (default): digital transformation / workflow-first micro tools
// - fun: visual toys / games / shareable effects
const STRATEGY = String(process.env.DAILY_APP_LAB_STRATEGY || 'work').toLowerCase();
const IS_FUN_STRATEGY = STRATEGY === 'fun';

// Target count per run
const TARGET_COUNT = Math.max(
  5,
  Number(
    process.env.DAILY_APP_LAB_TARGET_COUNT ||
      (IS_FUN_STRATEGY ? process.env.DAILY_APP_LAB_FUN_TARGET_COUNT : 8) ||
      (IS_FUN_STRATEGY ? 5 : 8)
  )
);

// Fun strategy threshold (unused in work strategy)
const VIRAL_THRESHOLD = Number(process.env.DAILY_APP_LAB_VIRAL_THRESHOLD || 7.5);

const normalizeInteractionLabel = (s = '') => String(s).split(/[：:]/)[0].trim().toLowerCase();

function classifyIdeaType(idea) {
  const text = `${idea?.title || ''} ${idea?.hudScenario || ''} ${(idea?.keywords || []).join(' ')}`.toLowerCase();
  const gameHints = ['game', '游戏', 'score', 'boss', 'puzzle', 'arcade', '闯关'];
  const fxHints = ['vfx', 'shader', '粒子', '特效', 'visual', 'canvas', 'webgl', 'svg', 'glow'];

  if (gameHints.some(k => text.includes(k))) return 'game';
  if (fxHints.some(k => text.includes(k))) return 'effect';
  return 'wildcard';
}

function buildStructureFingerprint(idea) {
  const interactions = (idea?.coreInteractions || []).map(normalizeInteractionLabel).filter(Boolean).slice(0, 3).sort();
  if (!IS_FUN_STRATEGY) {
    const domains = (idea?.keywords || []).map((k) => String(k).toLowerCase()).filter(Boolean).slice(0, 2).sort();
    return `work|${domains.join('+')}|${interactions.join('+')}`;
  }
  const type = classifyIdeaType(idea);
  return `${type}|${interactions.join('+')}`;
}

function pickMotif(idea) {
  const text = `${idea?.title || ''} ${idea?.hudScenario || ''}`.toLowerCase();
  if (/粒子|particle|shader|glow|霓虹/.test(text)) return 'neon-particle';
  if (/audio|sound|asmr|节拍|音乐/.test(text)) return 'audio-rhythm';
  if (/physics|重力|bounce|弹|碰撞/.test(text)) return 'physics-toy';
  if (/meme|整蛊|梗/.test(text)) return 'social-prank';
  if (/draw|画|paint|brush/.test(text)) return 'creative-draw';
  return 'generic-fun';
}

function hasExternalDependencyRisk(idea) {
  const text = `${idea?.title || ''} ${idea?.hudScenario || ''} ${idea?.mockDataStrategy || ''}`.toLowerCase();
  return /backend|server|oauth|login|支付|数据库|remote api|external api/.test(text);
}

function passFeasibilityGate(idea) {
  const minutes = Number(idea?.complexityBudget?.minutes || 60);
  const interactions = Array.isArray(idea?.coreInteractions) ? idea.coreInteractions.length : 0;
  if (minutes > 60) return { ok: false, reason: 'minutes>60' };
  if (interactions < 2) return { ok: false, reason: 'interactions<2' };
  if (hasExternalDependencyRisk(idea)) return { ok: false, reason: 'external-dependency-risk' };
  return { ok: true, reason: 'pass' };
}

function buildShortVideoPack(idea) {
  const rawTitle = String(idea?.title || '趣味互动原型').replace(/[“”"'`]/g, '').trim();
  const boundedTitle = rawTitle.length > 16 ? `${rawTitle.slice(0, 15)}…` : rawTitle;
  const hook = `3秒钩子：${boundedTitle}，一上手就停不下来。`;
  const demoScript = [
    '镜头1（0-3s）：直接展示最炸裂的视觉效果/反馈瞬间。',
    '镜头2（3-8s）：手指快速操作（拖拽/滑动/捏合）触发连锁反馈。',
    '镜头3（8-14s）：展示“上瘾点”（连击、变形、音画同步、排行榜）。',
    '镜头4（14-20s）：给出结果卡片并引导“你也来试试”。',
  ];
  const hashtags = ['#有趣App', '#特效交互', '#小游戏原型', '#AI创意', '#今天做点好玩的'];

  return {
    shortTitle: boundedTitle,
    hook3s: hook,
    demoScript20s: demoScript,
    hashtags,
  };
}

function attachIdeaEnhancements(idea, scoreCard) {
  const type = classifyIdeaType(idea);
  const fingerprint = buildStructureFingerprint(idea);
  const motif = pickMotif(idea);
  const feasibility = passFeasibilityGate(idea);

  if (IS_FUN_STRATEGY) {
    return {
      ...idea,
      generationMode: 'fun',
      ideaType: type,
      structureFingerprint: fingerprint,
      motif,
      viralScore: scoreCard?.viralScore ?? 0,
      viralBreakdown: scoreCard?.viralBreakdown ?? null,
      feasibilityGate: feasibility,
      shortVideoPack: buildShortVideoPack(idea),
    };
  }

  // Work strategy: keep the idea lean and explicitly mark it as non-fun.
  // IMPORTANT: Remove any fun-related fields that could trigger downstream fun detection.
  const next = {
    ...idea,
    generationMode: 'work',
    feasibilityGate: feasibility,
  };
  delete next.shortVideoPack;
  delete next.viralScore;
  delete next.viralBreakdown;
  delete next.motif;
  delete next.structureFingerprint;
  delete next.ideaType;
  return next;
}

function getRecentAntiRepeatSignals(ideas = []) {
  const nowMs = Date.now();
  const threeDaysMs = 3 * 24 * 60 * 60 * 1000;
  const recent = ideas.filter(i => {
    const t = Date.parse(i?.createdAt || i?.implementedAt || 0);
    return Number.isFinite(t) && (nowMs - t) <= threeDaysMs;
  });

  const fingerprintSet = new Set(recent.map(buildStructureFingerprint));
  const motifCount = {};
  for (const idea of recent) {
    const m = pickMotif(idea);
    motifCount[m] = (motifCount[m] || 0) + 1;
  }
  return { fingerprintSet, motifCount };
}

function summarizeWeeklyFun(backlogIdeas = []) {
  const now = Date.now();
  const weekMs = 7 * 24 * 60 * 60 * 1000;
  const weekly = backlogIdeas.filter(i => {
    const t = Date.parse(i?.createdAt || i?.implementedAt || 0);
    return Number.isFinite(t) && (now - t) <= weekMs;
  });

  const byType = { effect: 0, game: 0, wildcard: 0 };
  const interactionCounter = new Map();
  const top = [];

  for (const idea of weekly) {
    const type = classifyIdeaType(idea);
    byType[type] = (byType[type] || 0) + 1;
    const interactions = (idea.coreInteractions || []).map(normalizeInteractionLabel);
    for (const it of interactions) {
      if (!it) continue;
      interactionCounter.set(it, (interactionCounter.get(it) || 0) + 1);
    }
    top.push({ title: idea.title, viralScore: Number(idea.viralScore || 0) });
  }

  const topInteractions = [...interactionCounter.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8);

  top.sort((a, b) => b.viralScore - a.viralScore);

  return {
    total: weekly.length,
    byType,
    topInteractions,
    topIdeas: top.slice(0, 10),
    generatedAt: new Date().toISOString(),
  };
}

// =====================================================================
//  V2-specific Pipeline Phases
// =====================================================================

async function v2PlanPhase(providers, ctx) {
  const { llm, search, store } = providers;
  const { eventLog, runId, logDir } = ctx;

  console.log('[V2:Planner] Creating diversity-aware research plan...');

  let previousTrends = '';
  try {
    previousTrends = await store.readText(TRENDS_REPORT);
    previousTrends = 'RECENT TRENDS ANALYZED YESTERDAY:\n' + previousTrends.slice(0, 1000);
  } catch { /* no previous trends */ }

  let existingKeywords = [];
  try {
    const backlog = await store.readJson(BACKLOG, { ideas: [] });
    const ideas = backlog.ideas || backlog.items || [];
    existingKeywords = ideas.flatMap(i => i.keywords || []);
  } catch { /* ignore */ }

  let taxonomyContext = '';
  try {
    const tax = await store.readJson(JOBS_TAXONOMY, { domains: [] });
    taxonomyContext = tax.domains.map(d => `- ${d.name} (${d.nameEn}): ${d.jobs.map(j => j.title).join(', ')}`).join('\n');
  } catch { /* ignore */ }

  const prompt = IS_FUN_STRATEGY
    ? `
  ${previousTrends}

  Current Live Job Taxonomy:
  ${taxonomyContext}

  Current backlog keyword distribution: [${[...new Set(existingKeywords)].slice(0, 30).join(', ')}]

  Task: Create A DIVERSITY PLAN and search queries for discovering FUN, INTERACTIVE, and VISUAL-HEAVY app ideas.

  STEP 1 – Diversity Assessment:
  - Focus on "FOR FUN" categories: [Indie Games, Visual Effects, Creative Tools, Digital Toys, Satisfying UI, Interactive Art].
  - Identify missing interaction primitives from [drag-drop, swipe, pinch-zoom, long-press, slider, toggle, canvas-draw, timeline, card-stack, sort-filter, scroll-reveal, gesture-ring, shake, acceleration, camera-vfx].
  - CRITICAL: Prioritize "Wow Factor" and "Tactile Satisfaction" over business utility.

  STEP 2 – Generate 8 search queries:
  - 4 queries in English (targeting: CodePen trends, ShaderToy, itch.io small games, mobile visual effects, "useless" but fun websites)
  - 4 queries in ${LANG} (targeting: 趣味小工具, 解压神器, 创意交互, 视觉特效)
  - Ensure queries do NOT repeat themes from "RECENT TRENDS ANALYZED YESTERDAY"

  STEP 3 – Output a diversity plan.

  Output JSON ONLY:
  {
    "diversityPlan": {
      "targetCount": 8,
      "minDomains": 5,
      "minInteractions": 4,
      "underrepresentedDomains": ["domain1", "domain2", ...],
      "underrepresentedInteractions": ["interaction1", ...]
    },
    "queries": ["query1", "query2", ...]
  }
  `
    : `
  ${previousTrends}

  Current Live Job Taxonomy:
  ${taxonomyContext}

  Current backlog keyword distribution: [${[...new Set(existingKeywords)].slice(0, 30).join(', ')}]

  Task: Create A DIVERSITY PLAN and search queries for discovering WORKFLOW-FIRST, DIGITAL TRANSFORMATION micro-app ideas.

  STEP 1 – Diversity Assessment (Work Mode):
  - Focus on practical scenarios: frontline operations, on-site checklists, light CRM, SOP cards, inventory/dispatch, compliance logs, finance mini-flows, training/coaching, customer follow-ups.
  - Identify missing interaction primitives from [drag-drop, swipe, pinch-zoom, long-press, slider, toggle, canvas-draw, timeline, card-stack, sort-filter, scroll-reveal, gesture-ring, voice-input, camera-feed].
  - CRITICAL: Prioritize ROI, adoption friction, and clear output/export over entertainment.

  STEP 2 – Generate 8 search queries:
  - 4 queries in English (targeting: internal tools, frontline productivity, SOP/checklist apps, micro workflow tools, ops dashboards)
  - 4 queries in ${LANG} (targeting: 数字化转型 一线工具, 业务流程 提效 微应用, 现场巡检 轻量化, 运营SOP 工具)
  - Ensure queries do NOT repeat themes from "RECENT TRENDS ANALYZED YESTERDAY"

  STEP 3 – Output a diversity plan.

  Output JSON ONLY:
  {
    "diversityPlan": {
      "targetCount": 8,
      "minDomains": 5,
      "minInteractions": 4,
      "underrepresentedDomains": ["domain1", "domain2", ...],
      "underrepresentedInteractions": ["interaction1", ...]
    },
    "queries": ["query1", "query2", ...]
  }
  `;

  const result = await callWithRetry(
    () => llm.complete(prompt),
    (text) => {
      const obj = extractJson(text);
      if (obj.ok && !Array.isArray(obj.value) && obj.value && Array.isArray(obj.value.queries)) {
        return { ok: true, value: obj.value };
      }
      return extractJsonArray(text);
    },
    { maxAttempts: 2, delayMs: 2000, logDir, runId, operationName: 'planner' },
  );

  let queries = [];
  let diversityPlan = {};
  if (result.ok) {
    const val = result.value;
    if (Array.isArray(val)) {
      queries = val;
    } else if (val?.queries) {
      queries = val.queries;
      diversityPlan = val.diversityPlan || {};
    }
  }

  // Dynamic fallback: use Brave Search to discover real-time trends for gap domains
  if (queries.length === 0) {
    console.warn('[V2:Planner] LLM planner failed, building search-driven fallback queries');
    const ALL_DOMAINS = [
      'food-bev', 'construction', 'agriculture', 'beauty', 'logistics', 'retail',
      'parenting', 'education', 'fitness', 'music', 'content-creation', 'finance',
      'health', 'crafts', 'pet-care', 'real-estate', 'game', 'productivity', 'design', 'dev-tools',
    ];
    const covered = new Set(existingKeywords.map(k => k.toLowerCase()));
    const gaps = ALL_DOMAINS.filter(d => !covered.has(d));
    const targets = gaps.length >= 4
      ? gaps.slice(0, 4)
      : ALL_DOMAINS.sort(() => Math.random() - 0.5).slice(0, 4);

    const seedResults = await Promise.all(
      targets.map(d => search.web(`${d} micro-app trending tool 2026`)),
    );

    for (let i = 0; i < targets.length; i++) {
      const domain = targets[i];
      const results = seedResults[i].results || [];
      if (results.length > 0) {
        const topTitles = results.slice(0, 3).map(r => r.title).join(' | ');
        queries.push(`${domain} app like: ${topTitles}`);
        const snippets = results.slice(0, 2).map(r => (r.description || '').slice(0, 40)).filter(Boolean).join(' ');
        if (snippets) queries.push(`${domain}领域 类似 ${snippets} 的创新微应用`);
      } else {
        queries.push(`innovative ${domain} micro-app indie developer tools 2026`);
        queries.push(`${domain}领域 创新微应用 移动端痛点 2026`);
      }
    }
    queries = queries.slice(0, 8);
    console.log(`[V2:Planner] Fallback generated ${queries.length} queries from ${targets.length} gap domains`);
  }

  diversityPlan = normalizeDiversityPlan(diversityPlan);
  diversityPlan.targetCount = TARGET_COUNT;
  if (IS_FUN_STRATEGY) {
    diversityPlan.funQuota = { effect: 2, game: 2, wildcard: 1 };
  }

  try {
    const backlog = await store.readJson(BACKLOG, { ideas: [] });
    const items = normalizeIdeaList(backlog).ideas || [];
    const antiRepeat = getRecentAntiRepeatSignals(items);
    diversityPlan.recentFingerprints = [...antiRepeat.fingerprintSet];
    diversityPlan.recentMotifCount = antiRepeat.motifCount;
  } catch {
    diversityPlan.recentFingerprints = [];
    diversityPlan.recentMotifCount = {};
  }

  if (eventLog) await eventLog.emit('planner.complete', { runId, queryCount: queries.length, diversityPlan });
  console.log(`[V2:Planner] ${queries.length} queries planned, targeting ${diversityPlan.minDomains} domains`);

  return { queries, planMeta: diversityPlan };
}

async function v2IdeatePhase(researchContext, planMeta, providers, ctx) {
  const { llm } = providers;
  const { eventLog, runId, logDir } = ctx;

  console.log('[V2:Ideator] Generating diverse candidate ideas...');

  const targetCount = Math.ceil((planMeta.targetCount || 8) * 1.6); // generate 1.6x for selection (keep output manageable for LLM)

  const prompt = IS_FUN_STRATEGY
    ? `
  Context from Global & Local App Research:
  ${researchContext.slice(0, 10000)}

  Diversity Requirements:
  - Generate ${targetCount} "Fun Micro-App" ideas (we'll select the best half later)
  - Themes: Casual Games, Visual Effects (Canvas/WebGL/SVG), Creative Audio/Video, "Useless" but satisfying toys.
  - MUST use at least ${planMeta.minInteractions || 4} DIFFERENT interaction primitives.
  
  IMPORTANT: All fields in the resulting JSON MUST be written in ${LANG}. 
  
  Philosophy: "Fun, Tactile, Viral, Visually Stunning".
  
  Hard Constraints:
  1. NO Login, NO Backend, NO Paid Keys.
  2. Must be buildable in React+Tailwind in < 60 mins.
  3. Use local mock data or browser APIs (localStorage, Canvas, Web Audio, WebRTC, Framer Motion).
  4. BANNED TITLE WORDS: Do NOT use "模拟器", "模拟", "演练", "离线", "助手", "管理器".
  5. BANNED PATTERNS: No "XX参数调节器", "XX手感实验室", "办公工具".
  6. TARGET PERSONAS (Focus on "The Bored User" or "The Creative"):
     - 🎮 Casual Gamer: simple physics mechanics, high-score chasers, puzzles.
     - 🎨 Digital Artist: brush effects, pattern generators, color experiments.
     - 🧘 Zen Seeker: satisfying sounds, particle systems, breath guides.
     - 🃏 Prankster/Social: fun generators, meme makers, interaction tricks.
  7. Also consider: physics-based draggable toys, generative art, soundboards, SVG filters, 3D CSS effects.
  8. Each idea must feel like a "Wow" experience.
  9. The hudScenario must describe the "Fun Moment" or "Satisfying Interaction".
  10. DO NOT add leading labels or prefixes inside hudScenario (e.g. "详细描述：", "Scenario:", "场景：").

  Return JSON ONLY:
  [
    {
      "title": "...",
      "hudScenario": "[谁] 使用它来 [做什么] 并得到 [什么结果]",
      "output": "Copyable/Exportable result",
      "coreInteractions": ["描述性步骤1", "描述性步骤2", "描述性步骤3"],
      "selfHealing": ["增强鲁棒性方案1", "方案2", "方案3"],
      "keywords": ["domain1", "domain2"],
      "mockDataStrategy": "详细的本地 Mock 逻辑方案",
      "complexityBudget": {"minutes": 60, "screens": 2, "interactions": 3},
      "sources": [{"title": "source", "url": "..."}],
      "ideaType": "effect|game|wildcard",
      "shortVideoPack": {
        "shortTitle": "10-16字标题",
        "hook3s": "3秒钩子文案",
        "demoScript20s": ["分镜1", "分镜2", "分镜3", "分镜4"],
        "hashtags": ["#标签1", "#标签2", "#标签3"]
      }
    }
  ]
  `
    : `
  Context from Global & Local App Research:
  ${researchContext.slice(0, 10000)}

  Diversity Requirements:
  - Generate ${targetCount} "Work Micro-App" ideas (we'll select the best half later)
  - Focus: digital transformation, frontline workflow, ops enablement, compliance, reporting, training.
  - MUST use at least ${planMeta.minInteractions || 4} DIFFERENT interaction primitives.

  IMPORTANT: All fields in the resulting JSON MUST be written in ${LANG}.

  Philosophy: "Workflow-First, Low Friction, Clear Output".

  Hard Constraints:
  1. NO Login, NO Backend, NO Paid Keys.
  2. Must be buildable in React+Tailwind in < 60 mins.
  3. Use local mock data or browser APIs (localStorage, IndexedDB, File export, camera capture, voice input).
  4. Each idea MUST have a concrete output users can export/copy (CSV/JSON/PDF-like text/Checklist/Label).
  5. Avoid entertainment framing. DO NOT propose games, visual effects toys, decompression apps.
  6. The hudScenario MUST be a real work moment with a specific persona (not generic "用户").
  7. DO NOT add leading labels or prefixes inside hudScenario (e.g. "详细描述：", "Scenario:", "场景：").

  Return JSON ONLY:
  [
    {
      "title": "...",
      "hudScenario": "[具体角色] 在 [具体场景] 用它来 [完成任务] 并得到 [可复制/可导出的结果]",
      "targetPersona": "具体角色，如'门店店长'/'仓配调度'/'现场巡检员'/'客服班长'",
      "output": "可复制/可导出结果（示例：一段可粘贴的清单/一个可下载的CSV）",
      "coreInteractions": ["描述性步骤1", "描述性步骤2", "描述性步骤3"],
      "selfHealing": ["异常输入兜底方案1", "离线/断网兜底方案2", "错误提示与重试方案3"],
      "keywords": ["domain1", "domain2"],
      "mockDataStrategy": "详细的本地 Mock/示例数据方案",
      "complexityBudget": {"minutes": 60, "screens": 2, "interactions": 3},
      "sources": [{"title": "source", "url": "..."}]
    }
  ]
  `;

  const result = await callWithRetry(
    () => llm.complete(prompt, { timeout: 300_000 }),
    (text) => extractJsonArray(text),
    { maxAttempts: 3, delayMs: 5000, logDir, runId, operationName: 'ideator' },
  );

  let ideas = [];
  if (result.ok) {
    ideas = (Array.isArray(result.value) ? result.value : []).map(normalizeIdea).filter(Boolean);
  }

  if (eventLog) await eventLog.emit('ideator.complete', { runId, candidateCount: ideas.length });
  console.log(`[V2:Ideator] Generated ${ideas.length} candidate ideas`);
  return ideas;
}

async function v2CritiquePhase(candidateIdeas, providers, ctx) {
  const { llm } = providers;
  const { eventLog, runId, logDir, lang = 'zh-CN' } = ctx;

  console.log(`[V2:Critique] Evaluating ${candidateIdeas.length} ${IS_FUN_STRATEGY ? 'fun' : 'work'} candidates...`);

  const ideasForReview = candidateIdeas.map((idea, i) => ({
    idx: i,
    title: idea.title,
    hudScenario: idea.hudScenario,
    targetPersona: idea.targetPersona,
    keywords: idea.keywords,
    coreInteractions: idea.coreInteractions,
    ideaType: IS_FUN_STRATEGY ? classifyIdeaType(idea) : undefined,
  }));

  const prompt = IS_FUN_STRATEGY
    ? `
  Review these ${candidateIdeas.length} fun app idea candidates:
  ${JSON.stringify(ideasForReview, null, 1)}

  For each idea, output:
  1) Base scores (0-10): novelty, feasibility, coverage, risk
  2) Viral scores (0-10): hook3s, playability20s, shareability, recordability
  3) feasibilityGate: pass/fail based on these rules:
     - minutes <= 60
     - has >=2 core interactions
     - no required backend/login/external paid API

  Output in ${lang}. JSON ONLY:
  [
    {
      "ideaIdx": 0,
      "novelty": 8,
      "feasibility": 9,
      "coverage": 7,
      "risk": 2,
      "hook3s": 9,
      "playability20s": 8,
      "shareability": 7,
      "recordability": 8,
      "feasibilityGate": "pass",
      "reason": "..."
    }
  ]
  `
    : `
  Review these ${candidateIdeas.length} work micro-app idea candidates (digital transformation / workflow-first):
  ${JSON.stringify(ideasForReview, null, 1)}

  For each idea, output:
  1) Scores (0-10): novelty, feasibility, businessValue, adoptionClarity, risk
  2) feasibilityGate: pass/fail based on these rules:
     - minutes <= 60
     - has >=2 core interactions
     - no required backend/login/external paid API

  Notes:
  - businessValue: expected ROI/time saved, correctness, compliance value, or throughput gains.
  - adoptionClarity: persona specificity, clear output/export, and realistic workflow moment.

  Output in ${lang}. JSON ONLY:
  [
    {
      "ideaIdx": 0,
      "novelty": 7,
      "feasibility": 9,
      "businessValue": 8,
      "adoptionClarity": 8,
      "risk": 2,
      "feasibilityGate": "pass",
      "reason": "..."
    }
  ]
  `;

  const result = await callWithRetry(
    () => llm.complete(prompt),
    (text) => extractJsonArray(text),
    { maxAttempts: 2, delayMs: 2000, logDir, runId, operationName: 'critic-fun' },
  );

  const scoreCards = [];
  if (result.ok && Array.isArray(result.value)) {
    for (const raw of result.value) {
      const idx = Number(raw.ideaIdx ?? raw.idx ?? -1);
      if (idx < 0 || idx >= candidateIdeas.length) continue;

      const card = normalizeScoreCard({
        ideaId: candidateIdeas[idx].id,
        novelty: raw.novelty,
        feasibility: raw.feasibility,
        coverage: IS_FUN_STRATEGY ? raw.coverage : (raw.businessValue ?? raw.value ?? raw.coverage),
        risk: raw.risk,
        reason: raw.reason,
      });
      computeTotalScore(card);

      if (IS_FUN_STRATEGY) {
        const hook3s = Math.max(0, Math.min(10, Number(raw.hook3s) || 0));
        const playability20s = Math.max(0, Math.min(10, Number(raw.playability20s) || 0));
        const shareability = Math.max(0, Math.min(10, Number(raw.shareability) || 0));
        const recordability = Math.max(0, Math.min(10, Number(raw.recordability) || 0));
        const viralScore = Number(((hook3s + playability20s + shareability + recordability) / 4).toFixed(2));

        scoreCards.push({
          ...card,
          feasibilityGate: String(raw.feasibilityGate || '').toLowerCase() === 'pass' ? 'pass' : 'fail',
          viralScore,
          viralBreakdown: { hook3s, playability20s, shareability, recordability },
        });
      } else {
        // Work strategy doesn't use viral scores.
        scoreCards.push({
          ...card,
          feasibilityGate: String(raw.feasibilityGate || '').toLowerCase() === 'pass' ? 'pass' : 'fail',
        });
      }
    }
  }

  if (scoreCards.length === 0) {
    for (const idea of candidateIdeas) {
      const base = normalizeScoreCard({ ideaId: idea.id, novelty: 6, feasibility: 7, coverage: 6, risk: 3, reason: 'fallback' });
      computeTotalScore(base);
      scoreCards.push({
        ...base,
        feasibilityGate: passFeasibilityGate(idea).ok ? 'pass' : 'fail',
        ...(IS_FUN_STRATEGY
          ? { viralScore: 7, viralBreakdown: { hook3s: 7, playability20s: 7, shareability: 7, recordability: 7 } }
          : {}),
      });
    }
  }

  scoreCards.sort((a, b) => {
    if (!IS_FUN_STRATEGY) return b.totalScore - a.totalScore;
    const aMix = (a.totalScore * 0.6) + ((a.viralScore || 0) * 0.4);
    const bMix = (b.totalScore * 0.6) + ((b.viralScore || 0) * 0.4);
    return bMix - aMix;
  });

  if (eventLog) {
    await eventLog.emit('critic.complete', {
      runId,
      evaluatedCount: scoreCards.length,
      topScore: scoreCards[0]?.totalScore,
      topViral: IS_FUN_STRATEGY ? scoreCards[0]?.viralScore : null,
    });
  }

  return scoreCards;
}

function v2SelectionPhase(candidateIdeas, scoreCards, planMeta, _ctx) {
  // ------------------------------------------------------------
  // Work strategy selection: score-first with diversity minima.
  // ------------------------------------------------------------
  if (!IS_FUN_STRATEGY) {
    const selectedIdeas = [];
    const scoreMap = new Map(scoreCards.map(c => [c.ideaId, c]));
    const usedDomains = new Set();
    const usedInteractions = new Set();
    const recentFingerprints = new Set(planMeta.recentFingerprints || []);

    const targetCount = planMeta.targetCount || TARGET_COUNT;
    const minDomains = planMeta.minDomains || 4;
    const minInteractions = planMeta.minInteractions || 3;

    const primaryDomain = (idea) => String((idea?.keywords || [])[0] || 'general').toLowerCase();
    const primaryInteraction = (idea) => normalizeInteractionLabel((idea?.coreInteractions || [])[0] || '');

    const sorted = [...candidateIdeas].sort((a, b) => {
      const as = scoreMap.get(a.id);
      const bs = scoreMap.get(b.id);
      return (bs?.totalScore || 0) - (as?.totalScore || 0);
    });

    const trySelect = (idea, enforceDiversity = true) => {
      if (selectedIdeas.length >= targetCount) return false;
      const score = scoreMap.get(idea.id);
      if (!score) return false;

      const gate = passFeasibilityGate(idea);
      if (!gate.ok) return false;
      if ((score.feasibilityGate || 'fail') !== 'pass') return false;

      const fingerprint = buildStructureFingerprint(idea);
      if (recentFingerprints.has(fingerprint)) return false;

      const dom = primaryDomain(idea);
      const it = primaryInteraction(idea);

      if (enforceDiversity) {
        const needDomain = usedDomains.size < minDomains && !usedDomains.has(dom);
        const needInteraction = usedInteractions.size < minInteractions && it && !usedInteractions.has(it);
        const diversityOk = needDomain || needInteraction || (usedDomains.size >= minDomains && usedInteractions.size >= minInteractions);
        if (!diversityOk) return false;
      }

      const enhanced = attachIdeaEnhancements(idea, score);
      selectedIdeas.push({ ...enhanced, _score: score });
      if (dom) usedDomains.add(dom);
      if (it) usedInteractions.add(it);
      recentFingerprints.add(fingerprint);
      return true;
    };

    // Pass 1: fill while respecting diversity minima
    for (const idea of sorted) {
      if (selectedIdeas.length >= targetCount) break;
      trySelect(idea, true);
    }

    // Pass 2: fill remaining slots without diversity constraint (but keep gates)
    if (selectedIdeas.length < targetCount) {
      for (const idea of sorted) {
        if (selectedIdeas.length >= targetCount) break;
        if (selectedIdeas.find(x => x.id === idea.id)) continue;
        trySelect(idea, false);
      }
    }

    console.log(`[V2:Select] ${selectedIdeas.length}/${candidateIdeas.length} selected (work strategy)`);
    return {
      selectedIdeas,
      usedDomains: [...usedDomains],
      usedInteractions: [...usedInteractions],
    };
  }

  // ------------------------------------------------------------
  // Fun strategy selection: original quota + viral gates.
  // ------------------------------------------------------------
  const selectedIdeas = [];
  const scoreMap = new Map(scoreCards.map(c => [c.ideaId, c]));
  const usedDomains = new Set();
  const usedInteractions = new Set();

  const quotas = { ...(planMeta.funQuota || { effect: 2, game: 2, wildcard: 1 }) };
  const recentFingerprints = new Set(planMeta.recentFingerprints || []);
  const motifCount = { ...(planMeta.recentMotifCount || {}) };

  const sorted = [...candidateIdeas].sort((a, b) => {
    const as = scoreMap.get(a.id);
    const bs = scoreMap.get(b.id);
    const amix = (as?.totalScore || 0) * 0.6 + (as?.viralScore || 0) * 0.4;
    const bmix = (bs?.totalScore || 0) * 0.6 + (bs?.viralScore || 0) * 0.4;
    return bmix - amix;
  });

  const targetCount = planMeta.targetCount || TARGET_COUNT;

  const trySelect = (idea, strictQuota = true) => {
    if (selectedIdeas.length >= targetCount) return false;
    const score = scoreMap.get(idea.id);
    if (!score) return false;

    const type = classifyIdeaType(idea);
    const fingerprint = buildStructureFingerprint(idea);
    const motif = pickMotif(idea);
    const gate = passFeasibilityGate(idea);

    // feasibility gate + viral threshold
    if (!gate.ok) return false;
    if ((score.feasibilityGate || 'fail') !== 'pass') return false;
    if ((score.viralScore || 0) < VIRAL_THRESHOLD) return false;

    // structural anti-repeat
    if (recentFingerprints.has(fingerprint)) return false;
    if ((motifCount[motif] || 0) >= 1) return false;

    // quota phase
    if (strictQuota && (quotas[type] || 0) <= 0) return false;

    const enhanced = attachIdeaEnhancements(idea, score);
    selectedIdeas.push({ ...enhanced, _score: score });
    for (const kw of (idea.keywords || [])) usedDomains.add(kw);
    for (const i of (idea.coreInteractions || []).map(normalizeInteractionLabel)) {
      if (i) usedInteractions.add(i);
    }

    recentFingerprints.add(fingerprint);
    motifCount[motif] = (motifCount[motif] || 0) + 1;
    quotas[type] = Math.max(0, (quotas[type] || 0) - 1);
    return true;
  };

  // Pass 1: strict quota fill (2 effect + 2 game + 1 wildcard)
  for (const idea of sorted) {
    if (selectedIdeas.length >= targetCount) break;
    trySelect(idea, true);
  }

  // Pass 2: relax quota, keep quality gates
  if (selectedIdeas.length < targetCount) {
    for (const idea of sorted) {
      if (selectedIdeas.length >= targetCount) break;
      if (selectedIdeas.find(x => x.id === idea.id)) continue;
      trySelect(idea, false);
    }
  }

  // ---- Cold Start Protection (Pass 3) ----
  // If strict thresholds yield too few results (common on first runs or
  // after a strategy pivot), progressively lower the viral bar and relax
  // motif limits so we still guarantee output.
  if (selectedIdeas.length < targetCount) {
    const coldThreshold = Math.max(5, VIRAL_THRESHOLD - 0.5); // e.g. 7.5 → 7.0
    console.warn(`[V2:Select] Cold-start: only ${selectedIdeas.length}/${targetCount} — lowering viral threshold to ${coldThreshold}`);

    for (const idea of sorted) {
      if (selectedIdeas.length >= targetCount) break;
      if (selectedIdeas.find(x => x.id === idea.id)) continue;

      const score = scoreMap.get(idea.id);
      if (!score) continue;
      const gate = passFeasibilityGate(idea);
      if (!gate.ok) continue;
      if ((score.feasibilityGate || 'fail') !== 'pass') continue;
      if ((score.viralScore || 0) < coldThreshold) continue;

      const fingerprint = buildStructureFingerprint(idea);
      if (recentFingerprints.has(fingerprint)) continue;
      // relax motif limit: allow up to 2 in cold-start
      const motif = pickMotif(idea);
      if ((motifCount[motif] || 0) >= 2) continue;

      const enhanced = attachIdeaEnhancements(idea, score);
      enhanced.coldStart = true;
      selectedIdeas.push({ ...enhanced, _score: score });
      recentFingerprints.add(fingerprint);
      motifCount[motif] = (motifCount[motif] || 0) + 1;
    }

    // Pass 4: last resort — fill with any feasible idea regardless of viral score
    if (selectedIdeas.length < targetCount) {
      console.warn(`[V2:Select] Cold-start still short (${selectedIdeas.length}/${targetCount}) — filling with top-scoring remaining`);
      for (const idea of sorted) {
        if (selectedIdeas.length >= targetCount) break;
        if (selectedIdeas.find(x => x.id === idea.id)) continue;
        const score = scoreMap.get(idea.id);
        if (!score) continue;
        const gate = passFeasibilityGate(idea);
        if (!gate.ok) continue;

        const enhanced = attachIdeaEnhancements(idea, score);
        enhanced.coldStart = true;
        selectedIdeas.push({ ...enhanced, _score: score });
      }
    }
  }

  const coldCount = selectedIdeas.filter(i => i.coldStart).length;
  console.log(`[V2:Select] ${selectedIdeas.length}/${candidateIdeas.length} selected with quota ${JSON.stringify(planMeta.funQuota || {})}${coldCount ? ` (${coldCount} cold-start)` : ''}`);

  return {
    selectedIdeas,
    usedDomains: [...usedDomains],
    usedInteractions: [...usedInteractions],
  };
}

async function v2SummarizePhase(researchContext, providers, _ctx) {
  console.log('[V2:Summarizer] Creating trends report...');
  const prompt = IS_FUN_STRATEGY
    ? `
  Based on the following research context, generate a high-quality Markdown report highlighting the most interesting digital tool trends and opportunities for innovation.
  
  Research Context:
  ${researchContext.slice(0, 5000)}
  
  Requirements:
  1. Title should be "AI-Native Trends & Opportunities".
  2. Language MUST be ${LANG}.
  3. Focus on "Micro-Apps" and "Combinatorial Innovation".
  4. Include 3-4 key trend pillars with brief descriptions.
  5. Suggest 2-3 "Wildcard" ideas that bridge unexpected categories.
  6. **CRITICAL: Include a "References & Sources" section at the end with [Title](URL) links for all major facts mentioned.**
  
  Output ONLY the Markdown content.
  `
    : `
  Based on the following research context, generate a high-quality Markdown report highlighting DIGITAL TRANSFORMATION trends and workflow opportunities.

  Research Context:
  ${researchContext.slice(0, 5000)}

  Requirements:
  1. Title should be "数字化转型趋势与机会".
  2. Language MUST be ${LANG}.
  3. Focus on "Work Micro-Apps" (frontline tools, ops enablement, compliance, reporting) and "Combinatorial Innovation".
  4. Include 3-4 key trend pillars (e.g. field ops capture, SOP automation, lightweight analytics, training/quality loops).
  5. Suggest 2-3 "Wildcard" ideas that bridge unexpected workflows but remain practical.
  6. **CRITICAL: Include a "References & Sources" section at the end with [Title](URL) links for all major facts mentioned.**

  Output ONLY the Markdown content.
  `;
  return providers.llm.complete(prompt);
}

async function v2PersistPhase(result, providers, ctx) {
  const { selectedIdeas, sources, scoreCards, summaryReport, queries, planMeta, usedDomains, usedInteractions } = result;
  const { store, clock, rng } = providers;
  const { runId, eventLog } = ctx;

  // Save trends report
  if (summaryReport) {
    await store.writeText(TRENDS_REPORT, summaryReport);
    console.log('[V2:Persist] Trends report updated');
  }

  // Save sources
  await store.writeJson(SOURCES_DATA, { updated: clock.now(), sources });
  console.log('[V2:Persist] Sources data updated');

  // Research log
  try {
    const researchLogsDir = path.join(DATA, 'research_logs');
    await store.mkdir(researchLogsDir);
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const snapshotName = `research_${ts}.md`;
    const logPath = path.join(researchLogsDir, snapshotName);
    const logMd = [
      `# Multi-Agent Research Run ${new Date().toISOString()}`,
      `**RunId**: ${runId}`,
      '',
      '## Diversity Plan',
      '```json',
      JSON.stringify(planMeta, null, 2),
      '```',
      '',
      '## Selected Queries',
      '```json',
      JSON.stringify(queries, null, 2),
      '```',
      '',
      `## Sources (${sources.length})`,
      ...(sources || []).map(s => `- [${s.title}](${s.url})`),
      '',
      '## Candidate Scores',
      '```json',
      JSON.stringify(scoreCards.slice(0, 20), null, 2),
      '```',
      '',
      '## Trends Report',
      summaryReport || '(none)',
      '',
    ].join('\n');
    await store.writeText(logPath, logMd);
    console.log(`[V2:Persist] Research log → ${logPath}`);

    const indexPath = path.join(DATA, 'research_index.md');
    const indexEntry = `| ${new Date().toLocaleString()} | [${snapshotName}](./research_logs/${snapshotName}) | ${queries.slice(0, 3).join(', ')} | Multi-Agent | ${selectedIdeas.length} |\n`;
    let indexContent = '';
    try { indexContent = await store.readText(indexPath); } catch {
      indexContent = `# Research & Generation Index\n\n| Date | Report Link | Categories | Styles | Ideas |\n| :--- | :--- | :--- | :--- | :--- |\n`;
    }
    await store.writeText(indexPath, indexContent + indexEntry);
  } catch (e) {
    console.warn(`[V2:Persist] Failed to write research log: ${e.message}`);
  }

  // Dedupe & Save to backlog (atomic + locked)
  let backlogIdeasAfterSave = [];
  await store.withLock(BACKLOG, async () => {
    const backlog = normalizeIdeaList(await store.readJson(BACKLOG, { ideas: [] }));

    let added = 0;
    let skipped = 0;
    const byId = new Map(backlog.ideas.map(x => [String(x.id), x]));

    for (const idea of selectedIdeas) {
      const query = `${idea.title} ${idea.hudScenario}`;
      const sim = await isTooSimilar({ query, indexPath: RAG_INDEX, threshold: 0.72 });

      if (sim.tooSimilar) {
        console.log(`[Dedupe] Skipping: ${idea.title} (${sim.method} score=${sim.best?.score?.toFixed?.(3)})`);
        skipped++;
      } else {
        idea.id = idea.id || `idea_${rng.id()}`;
        idea.createdAt = clock.now();
        idea.runId = runId;
        delete idea._score;
        if (!byId.has(idea.id)) {
          byId.set(idea.id, idea);
          added++;
          console.log(`[Backlog] + ${idea.title}`);
        }
      }
    }

    backlog.ideas = Array.from(byId.values());
    backlog.updatedAt = clock.now();
    backlogIdeasAfterSave = backlog.ideas;
    await store.writeJson(BACKLOG, backlog);

    if (eventLog) {
      await eventLog.emit('research_pipeline.saved', {
        runId,
        queriesCount: queries.length,
        sourcesCount: sources.length,
        candidatesGenerated: result.candidateIdeas?.length || 0,
        evaluated: scoreCards.length,
        selected: selectedIdeas.length,
        added,
        skippedDedupe: skipped,
        domainsUsed: usedDomains,
        interactionsUsed: usedInteractions,
      });
    }

    console.log(`[V2:Persist] Pipeline complete: +${added} ideas, ${skipped} deduped, ${usedDomains?.length || 0} domains covered`);
  });

  // Weekly report (fun strategy only)
  if (IS_FUN_STRATEGY) {
    try {
      const weekly = summarizeWeeklyFun(backlogIdeasAfterSave);
      const weeklyMd = [
        '# Weekly Fun Generation Report',
        '',
        `- Generated At: ${weekly.generatedAt}`,
        `- Last 7 Days Ideas: ${weekly.total}`,
        '',
        '## Type Mix',
        `- Effect: ${weekly.byType.effect || 0}`,
        `- Game: ${weekly.byType.game || 0}`,
        `- Wildcard: ${weekly.byType.wildcard || 0}`,
        '',
        '## Top Interactions',
        ...(weekly.topInteractions.length
          ? weekly.topInteractions.map(([name, count]) => `- ${name}: ${count}`)
          : ['- (none)']),
        '',
        '## Top Viral Ideas',
        ...(weekly.topIdeas.length
          ? weekly.topIdeas.map((x, idx) => `${idx + 1}. ${x.title} (viral=${x.viralScore})`)
          : ['- (none)']),
        '',
        '## Next Week Suggestion',
        '- Keep baseline ratio: 2 Effects + 2 Games + 1 Wildcard.',
        '- If game count underperforms by viral score, shift to 3 Effects + 1 Game + 1 Wildcard.',
      ].join('\n');

      await store.writeText(path.join(DATA, 'fun_weekly_report.md'), weeklyMd);
    } catch (e) {
      console.warn(`[V2:Persist] Failed to write weekly report: ${e.message}`);
    }
  }
}

// =====================================================================
//  V2 Pipeline Phase Assembly
// =====================================================================

export const v2Phases = {
  plan: v2PlanPhase,
  // research: uses default from pipeline (defaultResearchPhase)
  ideate: v2IdeatePhase,
  critique: v2CritiquePhase,
  select: v2SelectionPhase,
  summarize: v2SummarizePhase,
  persist: v2PersistPhase,
};

// =====================================================================
//  CLI Entrypoint
// =====================================================================

async function main() {
  const isDryRun = ['1', 'true', 'yes'].includes(String(process.env.DRY_RUN || '').toLowerCase());
  const providers = await createProviders();
  const runId = generateRunId();
  const eventLog = createEventLogger({ logDir: LOGS_DIR });

  if (isDryRun) {
    console.log('\n========== DRY-RUN MODE ==========');
    console.log('Pipeline will run normally but will NOT write to backlog or short-video-generate.');
    console.log('Results will be printed to stdout for review.\n');
  }

  // In dry-run mode, replace persist with a read-only version
  const phases = isDryRun
    ? {
        ...v2Phases,
        persist: async (result, _providers, _ctx) => {
          const { selectedIdeas, scoreCards, planMeta } = result;
          console.log('\n========== DRY-RUN RESULTS ==========\n');
          console.log(`Candidates generated: ${result.candidateIdeas?.length || 0}`);
          console.log(`Score cards: ${scoreCards.length}`);
          console.log(`Selected: ${selectedIdeas.length} / target ${planMeta.targetCount || TARGET_COUNT}`);
          console.log(`Strategy: ${IS_FUN_STRATEGY ? 'fun' : 'work'}`);
          if (IS_FUN_STRATEGY) {
            console.log(`Quota plan: ${JSON.stringify(planMeta.funQuota || {})}`);
            console.log(`Viral threshold: ${VIRAL_THRESHOLD}`);
          }
          console.log('');

          for (const idea of selectedIdeas) {
            const type = idea.ideaType || classifyIdeaType(idea);
            const viral = idea.viralScore ?? idea._score?.viralScore ?? '?';
            const total = idea._score?.totalScore ?? '?';
            const cold = idea.coldStart ? ' [cold-start]' : '';
            console.log(`  [${type.padEnd(8)}] ${idea.title}`);
            console.log(`           viral=${viral}  total=${total}  motif=${idea.motif || pickMotif(idea)}${cold}`);
            if (idea.shortVideoPack) {
              console.log(`           hook: ${idea.shortVideoPack.hook3s}`);
            }
            console.log(`           gate=${idea.feasibilityGate?.reason || 'unknown'}`);
            console.log('');
          }

          if (selectedIdeas.length === 0) {
            console.warn(
              IS_FUN_STRATEGY
                ? 'WARNING: No ideas passed all gates — consider lowering DAILY_APP_LAB_VIRAL_THRESHOLD.'
                : 'WARNING: No ideas passed all gates — consider relaxing feasibility constraints or adjusting prompts.'
            );
          }

          console.log('========== END DRY-RUN (nothing written) ==========\n');
        },
      }
    : v2Phases;

  await runResearchPipeline({
    providers,
    phases,
    runId,
    eventLog,
    logDir: path.join(LOGS_DIR, 'diagnostics'),
    lang: LANG,
  });
}

main().catch(console.error);
