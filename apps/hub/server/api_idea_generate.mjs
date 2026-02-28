import path from 'node:path';
import fs from 'node:fs/promises';

import { readClawdbotAzureConfig } from './clawdbot_config_read.mjs';
import { callAzureOpenAI, extractTextFromResponse } from './azure_openai_client.mjs';
import { runPlannerResearch } from './research_runner.mjs';
import { listOutputsAsManifest } from './manifest_dynamic.mjs';
import { LAB_OUTPUTS } from './config.mjs';
import { runIdeaReviewStage } from './idea_review_stage.mjs';

import { extractJsonObject } from '../../../packages/shared/extract_json.mjs';
import { callWithRetry } from '../../../packages/shared/extract_json.mjs';
import { normalizeIdea, normalizeIdeaList } from '../../../packages/shared/json_contract.mjs';
import { writeJsonAtomic, readJsonSafe, withFileLock } from '../../../packages/shared/atomic_fs.mjs';
import { createEventLogger, generateRunId } from '../../../packages/shared/event_logger.mjs';

function splitTokens(input){
  return String(input || '')
    .split(/[、,，;；|/\n]+/g)
    .map(s => s.trim())
    .filter(Boolean);
}

function buildAudienceExplorationGuidance({ sourcesRaw, categories }){
  const personas = new Set();
  const industries = new Set();
  const workflowNeeds = new Set();

  try {
    const parsed = JSON.parse(String(sourcesRaw || '{"sources":[]}'));
    const sources = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.sources)
        ? parsed.sources
        : [];

    for (const src of sources) {
      if (!src || typeof src !== 'object') continue;
      const personaFields = [src.audience, src.targetAudience, src.persona, src.userGroup, src.forWho];
      for (const val of personaFields) {
        for (const token of splitTokens(val)) personas.add(token);
      }

      const industryFields = [src.industry, src.domain, src.category, src.categories, src.vertical];
      for (const val of industryFields) {
        for (const token of splitTokens(Array.isArray(val) ? val.join(',') : val)) industries.add(token);
      }

      const workflowFields = [src.workflow, src.jobToBeDone, src.painPoint, src.problem, src.keyNeed];
      for (const val of workflowFields) {
        for (const token of splitTokens(val)) workflowNeeds.add(token);
      }

      if (Array.isArray(src.tags)) {
        for (const tag of src.tags.map(String)) {
          const t = tag.trim();
          if (!t) continue;
          if (/(用户|人群|从业|店主|师|员|工|长|生|教练|骑手|博主|创作者)/.test(t)) personas.add(t);
          else industries.add(t);
        }
      }
    }
  } catch {
    // keep fallback path below
  }

  for (const c of splitTokens(categories)) industries.add(c);

  const personaList = [...personas].slice(0, 12);
  const industryList = [...industries].slice(0, 12);
  const workflowList = [...workflowNeeds].slice(0, 10);

  const personaText = personaList.length
    ? personaList.map(p => `   - ${p}`).join('\n')
    : '   - 从探索阶段提炼到的非技术一线角色（优先）';

  const industryText = industryList.length
    ? industryList.map(i => `   - ${i}`).join('\n')
    : '   - 与当前分类强相关的垂直行业';

  const workflowText = workflowList.length
    ? workflowList.map(w => `   - ${w}`).join('\n')
    : [
      '   - 行业专用估算/计算',
      '   - SOP/清单/卡片化输出',
      '   - 日常任务节奏与计时',
      '   - 采集-整理-导出闭环',
    ].join('\n');

  return { personaText, industryText, workflowText };
}

export async function handleIdeaGenerate(req, res, { labRuntime, labRoot }){
  const LANG = process.env.DAILY_APP_LAB_LANG || 'zh-CN';
  const runId = generateRunId();
  const eventLog = createEventLogger({ logDir: path.join(labRuntime, 'logs') });
  const diagLogDir = path.join(labRuntime, 'logs', 'diagnostics');

  let body='';
  req.on('data', c => body += c);
  await new Promise(r => req.on('end', r));
  const input = JSON.parse(body || '{}');

  const count = Math.max(3, Math.min(12, Number(input.count || 8)));
  const strictness = Number(input.strictness || 0.78);
  const want = Math.max(3, Math.min(12, Number(input.want || count)));

  const categories = Array.isArray(input.categories) ? input.categories.join(', ') : 'General';
  const styles = Array.isArray(input.styles) ? input.styles.join(', ') : 'Tactile';
  const form = input.form || 'ui-template';
  const categoryList = Array.isArray(input.categories) ? input.categories.map(c => String(c).toLowerCase()) : [];
  // Fun mode must be explicit to avoid accidental drift into game/vfx ideas.
  // - Explicit: input.funMode === true
  // - Or: user intentionally selected Games category
  // NOTE: styles/tags are NOT trusted as fun-mode toggles.
  const isFunMode = input.funMode === true || categoryList.includes('games');

  await eventLog.emit('idea_generate.start', { runId, count, want, strictness, categories, styles, form, isFunMode });

  // Optional: refresh research
  const refreshResearch = input.refreshResearch === true;
  if (refreshResearch) {
    try {
      await runPlannerResearch({ labRoot, timeoutMs: 600000 });
    } catch (err) {
      console.warn('Failed to refresh research data:', err.message);
    }
  }

  // *** SINGLE TRUTH SOURCE: use dynamic manifest (outputs/ scan) ***
  const { entries: manifestEntries } = await listOutputsAsManifest({ labOutputs: LAB_OUTPUTS });
  const manifestSummary = JSON.stringify(manifestEntries.slice(0, 60).map(e => ({
    id: e.id, title: e.title, desc: (e.desc || '').slice(0, 100),
  })));

  const sourcesRaw = await fs.readFile(path.join(labRuntime,'data','idea_sources.json'), 'utf8').catch(() => '{"sources":[]}');
  const audienceGuidance = buildAudienceExplorationGuidance({ sourcesRaw, categories });

  const model = process.env.AZURE_OPENAI_MODEL || 'gpt-5.2';
  const { baseUrl, apiKey } = await readClawdbotAzureConfig();

  // Generate 2x candidates for diversity selection
  const generateCount = Math.min(24, count * 2);
  // Dynamic timeout: 60s base + 15s per extra idea beyond 6
  const llmTimeoutMs = Math.max(60000, 60000 + Math.max(0, generateCount - 6) * 15000);

  const audienceRuleBlock = isFunMode
    ? `3. FUN MODE AUDIENCE RULE:
  - Do NOT use职业/岗位/工种 as primary audience.
  - Audience must be broad playful groups such as: 朋友聚会、通勤碎片时间、情侣互动、家庭亲子、社交分享玩家。
  - Keep ideas fun-first, replayable, and socially shareable.`
    : `3. USE AUDIENCE EXPLORATION STAGE OUTPUT (avoid hardcoded jobs):
  - At least HALF of ideas must target NON-tech frontline personas discovered by research.
  - Prioritized persona candidates from exploration:
${audienceGuidance.personaText}`;

  const workflowRuleBlock = isFunMode
    ? `4. Use trend/gameplay patterns from exploration (NOT job workflow cloning):
  - Prefer novelty in interaction loop, emotional payoff, and remix/share mechanics.
  - Prioritized themes:
${audienceGuidance.industryText}`
    : `4. Use exploration-derived industries/workflows first:
  - Prioritized industries:
${audienceGuidance.industryText}
  - Workflow/need patterns to transform into products:
${audienceGuidance.workflowText}`;

  const scenarioRule = isFunMode
    ? '6. The "hudScenario" must describe a mass-user playful scene (e.g. "朋友聚会前5分钟", "等车时", "睡前放松"), not a job workflow.'
    : '6. The "hudScenario" must name a SPECIFIC persona (e.g. "街边奶茶店老板", "装修工人", "考研学生"), not generic "用户".';

  const targetPersonaHint = isFunMode
    ? '大众化娱乐受众，如"朋友聚会玩家"、"通勤碎片时间用户"、"情侣互动用户"、"亲子共玩家庭"（禁止职业标签）'
    : "具体行业+角色，如'街边早餐店老板'、'外卖骑手'、'幼儿园老师'";

  const hudScenarioHint = isFunMode
    ? '[大众娱乐场景如:朋友聚会/等车无聊/睡前放松] 用它来 [玩什么] 获得 [即时乐趣或分享结果]'
    : '[具体人物如:奶茶店店员/工地监工/宝妈] 用它来 [做什么] 得到 [什么具体产出]';

  const visualThemeHint = isFunMode
    ? 'Choose ONE preset: vibrant (bright, energetic), creative (deep purple, magic), tech (slate, cyber, data)'
    : 'Choose ONE preset: professional (clean, biz), tech (slate, cyber, data), nature (sage, organic), vibrant (bright, energetic), creative (deep purple, magic), minimal (monochrome, zen)';

  const diversityDomainsHint = isFunMode
    ? 'food-bev, construction, agriculture, beauty, logistics, retail, parenting, education, fitness, music, content-creation, finance, health, crafts, pet-care, real-estate, game, productivity, design, dev-tools, social'
    : 'retail, logistics, field-ops, customer-service, sales-ops, procurement, finance-ops, hr-training, compliance, quality, facilities, education, healthcare-ops, content-ops, productivity, analytics, dev-tools';

  const prompt = `You are a product planner for Daily App Lab.

IMPORTANT: Output MUST be written in ${LANG}, except URLs.

Context:
- Category focus: ${categories}
- Visual/Interaction Style: ${styles}
- Form: ${form} (Priority: minimal interaction logic that works)

Goal:
- Generate ${generateCount} NEW micro-app/web tool ideas (we will select top ${want} later).
- Before finalizing each idea, you MUST execute these internal checks:
  Step A) Market duplicate check: compare with known products and tools in research sources; avoid cloning existing tools.
  Step B) Industry software overlap check: identify overlaps with mainstream vertical software workflows and remove near-duplicates.
  Step C) Audience analysis: define clear primary audience, their specific pain point, and why this idea is better/faster for them.
- FOCUS: "Simple, Fast, Tactile".
- CONSTRAINT: Each idea must be buildable in 60 mins (React+Tailwind).
- CONSTRAINT: MUST support an "Auto-Demo" mode where the app showcases its core function autonomously on first load (without using full-screen masks or dimming overlays). Include a "Replay" button to re-trigger this.
- CONSTRAINT: Works offline — use local mock data or browser APIs (localStorage, Canvas, Web Audio, WebRTC, etc.).

CRITICAL — ANTI-REPETITION RULES (your output will be REJECTED if violated):
1. BANNED TITLE WORDS: Do NOT use "模拟器", "模拟", "演练", "离线" in titles.
2. BANNED PATTERNS: No "XX参数调节器", "XX手感实验室", "XX模拟器（离线）".
${audienceRuleBlock}
${workflowRuleBlock}
5. Each idea must feel like a COMPLETE tiny product for a REAL person.
${scenarioRule}

- DIVERSITY REQUIREMENT:
  - Cover at least 5 DIFFERENT domains from: ${diversityDomainsHint}.
  - Use at least 4 DIFFERENT interaction primitives from: drag-drop, swipe, pinch-zoom, long-press, slider, toggle, canvas-draw, timeline, card-stack, sort-filter, scroll-reveal, gesture-ring, shake, voice-input, camera-feed, tap-counter.
  - NO TWO ideas should share the same primary interaction AND domain.
- MOBILE USABILITY CRITICAL:
  - DO NOT capture gestures on document/body.
  - Interaction areas MUST be contained (e.g. within a center card).
  - Use "centered layout" to leave space for page scrolling at edges.
  - Provide button fallbacks for complex gestures (e.g., +/- for pinch).
  - Use 'touch-action: pan-y' for lists to preserve vertical scroll.
- STYLE: Apply "${styles}" aesthetics and logic.
- Must be semantically different from ALL past projects.
- Each idea must cite 1-2 research sources (title+url) from the provided sources.
- Strictness: treat similarity >= ${strictness} as duplicate.

Note: some ideas may still be similar; the server will run a local similarity filter afterwards.

Past projects (recent ${manifestEntries.length}):
${manifestSummary}

Research sources (idea_sources.json):
${sourcesRaw}

Return ONLY valid JSON with schema (all string fields must be in ${LANG}):
{
  "generatedAt": "...",
  "ideas": [
    {
      "id": "kebab-case-unique",
      "title": "简洁有趣的产品名（禁止用'模拟器/演练/离线'）",
      "hudScenario": "${hudScenarioHint}",
      "targetPersona": "${targetPersonaHint}",
      "marketGap": "Compared with existing market/industry software, what unique gap does this idea fill?",
      "audienceInsight": {
        "primaryAudience": "具体受众",
        "painPoint": "该受众的具体痛点",
        "whyNow": "为什么现在值得做，为什么他们会优先用"
      },
      "visualTheme": "${visualThemeHint}",
      "output": "Concrete output users can copy/export/share",
      "coreInteractions": ["Swipe to...", "Drag to...", "Pinch to..."],
      "mockDataStrategy": "How to fake the data? (e.g. 'Generate 10 random items', 'Pre-load JSON')",
      "demoStartState": "What users see immediately (No empty states!)",
      "selfHealing": ["..."],
      "keywords": ["..."],
      "complexityBudget": {"minutes": 60, "screens": 2, "interactions": 3},
      "sources": [{"title":"...","url":"..."}]
    }
  ]
}
`; 

  // *** LLM call with auto-retry + robust JSON extraction ***
  const llmResult = await callWithRetry(
    async () => {
      const resp = await callAzureOpenAI({ baseUrl, apiKey, model, input: prompt, timeoutMs: llmTimeoutMs });
      return extractTextFromResponse(resp);
    },
    (text) => extractJsonObject(text),
    {
      maxAttempts: 3,
      delayMs: 3000,
      logDir: diagLogDir,
      runId,
      operationName: 'idea_generate',
      requestMeta: { model, count: generateCount, categories, styles },
    }
  );

  if (!llmResult.ok) {
    await eventLog.emit('idea_generate.failed', { runId, error: llmResult.error, attempts: llmResult.attempts });
    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Model did not return valid JSON after retries', runId, attempts: llmResult.attempts }));
    return;
  }

  const json = llmResult.value;

  // *** Normalize each idea through JSON contract ***
  // Handle multiple LLM response shapes:
  // 1. { ideas: [...] }           — expected format
  // 2. { ideas: [...], ... }      — expected format with extra fields
  // 3. [...]                      — direct array of ideas
  // 4. { id, title, ... }         — single idea object
  let rawIdeas;
  if (Array.isArray(json)) {
    rawIdeas = json;
  } else if (Array.isArray(json?.ideas)) {
    rawIdeas = json.ideas;
  } else if (json?.id && json?.title) {
    rawIdeas = [json]; // single idea returned as object
  } else {
    // Try to find any array property that looks like ideas
    const arrKey = Object.keys(json || {}).find(k => Array.isArray(json[k]) && json[k].length > 0 && json[k][0]?.title);
    rawIdeas = arrKey ? json[arrKey] : [];
  }
  const normalizedIdeas = rawIdeas.map(normalizeIdea).filter(Boolean);

  // Local similarity hard filter vs history (dynamic manifest)
  const { embed, cosine } = await import('./similarity.mjs');
  const histEmb = manifestEntries.map(e => {
    const txt = `${e.title||''}\n${e.desc||''}`.trim();
    return { id: e.id, date: e.date, title: e.title, v: embed(txt) };
  });

  const review = await runIdeaReviewStage({
    ideas: normalizedIdeas,
    lang: LANG,
    strictness,
    generationMode: isFunMode ? 'fun' : 'practical',
    model,
    baseUrl,
    apiKey,
    manifestSummary,
    sourcesRaw,
    histEmb,
    embed,
    cosine,
    diagLogDir,
    runId,
    eventLog,
  });

  const accepted = review.accepted;
  const rejected = review.rejected;

  // Mark the generation mode explicitly for downstream pipeline decisions.
  for (const idea of accepted) {
    idea.generationMode = isFunMode ? 'fun' : 'work';
  }
  for (const idea of rejected) {
    idea.generationMode = isFunMode ? 'fun' : 'work';
  }

  // *** Diversity-aware selection: pick top `want` ensuring coverage ***
  const finalAccepted = accepted.slice(0, want);
  const extraAccepted = accepted.slice(want);
  for (const idea of extraAccepted) rejected.push(idea);

  await eventLog.emit('idea_generate.result', {
    runId,
    candidateCount: normalizedIdeas.length,
    acceptedCount: finalAccepted.length,
    rejectedCount: rejected.length,
    auditRejected: review.stats.auditRejected,
    batchSimilarityRejected: review.stats.batchSimilarityRejected,
    audienceOverlapRejected: review.stats.audienceOverlapRejected,
    funOccupationRejected: review.stats.funOccupationRejected,
    domainsUsed: review.stats.usedDomains,
    attempts: llmResult.attempts,
    model,
  });

  // *** Persist rejected ideas atomically ***
  try{
    const p = path.join(labRuntime, 'data', 'idea_filtered.json');
    await withFileLock(p, async () => {
      const cur = normalizeIdeaList(await readJsonSafe(p, { ideas: [] }));
      const byId = new Map(cur.ideas.map(x=>[String(x.id), x]));
      for(const idea of rejected){
        const id = String(idea.id||'');
        if(!id) continue;
        if(!byId.has(id)) byId.set(id, { ...idea, createdAt: new Date().toISOString(), status: 'filtered' });
      }
      const out = { updatedAt: new Date().toISOString(), ideas: Array.from(byId.values()) };
      await writeJsonAtomic(p, out);
    });
  } catch (err) {
    console.error('Failed to save filtered ideas:', err.message);
  }

  // *** Persist accepted ideas to backlog atomically ***
  try {
    const p = path.join(labRuntime, 'data', 'idea_backlog.json');
    await withFileLock(p, async () => {
      const cur = normalizeIdeaList(await readJsonSafe(p, { ideas: [] }));
      const byId = new Map(cur.ideas.map(x=>[String(x.id), x]));
      for (const idea of finalAccepted) {
        const id = String(idea.id||'');
        if (!id) continue;
        if (!byId.has(id)) byId.set(id, { ...idea, createdAt: new Date().toISOString(), status: 'new' });
      }
      const out = { updatedAt: new Date().toISOString(), ideas: Array.from(byId.values()) };
      await writeJsonAtomic(p, out);
    });
  } catch (err) {
    console.error('Failed to save backlog ideas:', err.message);
  }

  // --- Research Archiving & Indexing ---
  try {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const logDir = path.join(labRuntime, 'data', 'research_logs');
    const reportPath = path.join(labRuntime, 'data', 'trends_report.md');
    const indexPath = path.join(labRuntime, 'data', 'research_index.md');

    let reportContent = '';
    try {
      reportContent = await fs.readFile(reportPath, 'utf8');
    } catch {
      reportContent = '> No research report available for this session.';
    }

    const snapshotName = `research_${timestamp}.md`;
    const snapshotPath = path.join(logDir, snapshotName);
    
    const snapshotHeader = `# Research Snapshot: ${new Date().toLocaleString()}\n\n` +
      `**RunId**: ${runId}\n` +
      `**Categories**: ${categories}\n` +
      `**Styles**: ${styles}\n` +
      `**Form**: ${form}\n` +
      `**Generated Ideas**: ${finalAccepted.length}\n\n` +
      `--- \n\n`;
    
    await fs.mkdir(logDir, { recursive: true });
    await fs.writeFile(snapshotPath, snapshotHeader + reportContent);

    const indexEntry = `| ${new Date().toLocaleString()} | [${snapshotName}](./research_logs/${snapshotName}) | ${categories} | ${styles} | ${finalAccepted.length} |\n`;
    let indexContent = '';
    try {
      indexContent = await fs.readFile(indexPath, 'utf8');
    } catch {
      indexContent = `# Research & Generation Index\n\n| Date | Report Link | Categories | Styles | Ideas |\n| :--- | :--- | :--- | :--- | :--- |\n`;
    }
    
    await fs.writeFile(indexPath, indexContent + indexEntry);
    console.log(`[Archive] Saved research snapshot to ${snapshotName}`);
  } catch (err) {
    console.warn('[Archive] Failed to archive research:', err.message);
  }

  const outJson = {
    generatedAt: json?.generatedAt || new Date().toISOString(),
    ideas: finalAccepted,
    filtered: rejected.length,
    runId,
  };

  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(outJson));
}
