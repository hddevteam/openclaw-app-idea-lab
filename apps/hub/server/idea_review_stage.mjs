import { callAzureOpenAI, extractTextFromResponse } from './azure_openai_client.mjs';
import { callWithRetry, extractJsonObject } from '../../../packages/shared/extract_json.mjs';

function toBigrams(text){
  const clean = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');
  const set = new Set();
  if (!clean) return set;
  if (clean.length < 2) {
    set.add(clean);
    return set;
  }
  for (let i = 0; i < clean.length - 1; i += 1) {
    set.add(clean.slice(i, i + 2));
  }
  return set;
}

function jaccardSet(a, b){
  if (!a.size && !b.size) return 0;
  let inter = 0;
  for (const x of a) {
    if (b.has(x)) inter += 1;
  }
  const union = a.size + b.size - inter;
  return union > 0 ? inter / union : 0;
}

export async function runIdeaReviewStage({
  ideas,
  lang,
  strictness,
  generationMode = 'practical',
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
}) {
  const isFunMode = ['fun', 'effect', 'wildcard'].includes(String(generationMode || '').toLowerCase());
  const occupationGuard = /(店主|老板|店员|工人|教师|老师|骑手|医生|护士|摄影师|厨师|工程师|运营|销售|客服|会计|律师|主播|博主|师傅|助理|分拣工|铺贴|幼儿园老师|美容师)/;

  const auditPrompt = `You are a strict product strategy auditor.

IMPORTANT: Output MUST be written in ${lang}, except URLs.

Task:
1) For each candidate idea, check market duplication risk using the provided research sources.
2) ${isFunMode
  ? 'For fun/effect ideas, check visual novelty + shareability + decompression clarity.'
  : 'Check overlap risk with existing industry software patterns/workflows.'}
3) Analyze audience clarity (${isFunMode
  ? 'is decompression moment clear and understandable?'
  : 'persona specificity + pain-point sharpness + willingness to adopt'}).
4) Return a decision for each idea: pass or reject.

Reject guidance:
- reject if marketOverlapScore >= ${strictness}
${isFunMode
  ? '- reject if visualNoveltyScore < 0.35\n- reject if shareabilityScore < 0.40\n- reject if audienceClarityScore < 0.30'
  : `- reject if industrySoftwareOverlapScore >= ${strictness}\n- reject if audienceClarityScore < 0.45`}

Past projects summary:
${manifestSummary}

Research sources:
${sourcesRaw}

Idea candidates:
${JSON.stringify(ideas.map((idea) => ({
  id: idea.id,
  title: idea.title,
  hudScenario: idea.hudScenario,
  targetPersona: idea.targetPersona,
  marketGap: idea.marketGap,
  audienceInsight: idea.audienceInsight,
  keywords: idea.keywords,
  coreInteractions: idea.coreInteractions,
  output: idea.output,
})))}

Return ONLY valid JSON:
{
  "items": [
    {
      "id": "idea id",
      "marketOverlapScore": 0.0,
      "industrySoftwareOverlapScore": 0.0,
      "visualNoveltyScore": 0.0,
      "shareabilityScore": 0.0,
      "audienceClarityScore": 0.0,
      "audienceSegments": ["..."],
      "decision": "pass or reject",
      "reason": "short reason"
    }
  ]
}`;

  let auditMap = new Map();
  try {
    const auditTimeoutMs = Math.max(90000, 90000 + Math.max(0, ideas.length - 6) * 5000);
    const auditResult = await callWithRetry(
      async () => {
        const resp = await callAzureOpenAI({ baseUrl, apiKey, model, input: auditPrompt, timeoutMs: auditTimeoutMs });
        return extractTextFromResponse(resp);
      },
      (text) => extractJsonObject(text),
      {
        maxAttempts: 2,
        delayMs: 2000,
        logDir: diagLogDir,
        runId,
        operationName: 'idea_market_audience_audit',
        requestMeta: { model, count: ideas.length, strictness },
      }
    );

    if (auditResult.ok) {
      const items = Array.isArray(auditResult.value?.items) ? auditResult.value.items : [];
      auditMap = new Map(items.map((it) => [String(it?.id || ''), it]).filter(([id]) => Boolean(id)));
    } else {
      await eventLog.emit('idea_generate.audit_failed', { runId, error: auditResult.error, attempts: auditResult.attempts });
    }
  } catch (err) {
    await eventLog.emit('idea_generate.audit_failed', { runId, error: err?.message || String(err) });
  }

  const accepted = [];
  const rejected = [];
  const seen = new Set();
  let auditRejected = 0;
  let batchSimilarityRejected = 0;
  let audienceOverlapRejected = 0;
  let funOccupationRejected = 0;
  const acceptedVectors = [];
  const acceptedAudienceProfiles = [];
  const usedDomains = new Set();
  const usedInteractions = new Set();
  const batchSimilarityThreshold = Math.max(0.72, strictness - 0.04);
  const audienceOverlapThreshold = 0.72;

  for (const idea of ideas) {
    const id = String(idea?.id || '');
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const txt = `${idea.title || ''}\n${idea.hudScenario || ''}\n${(idea.keywords || []).join(' ')}`.trim();
    const v = embed(txt);

    let best = { score: -1, match: null };
    for (const h of histEmb) {
      const s = cosine(v, h.v);
      if (s > best.score) best = { score: s, match: h };
    }

    idea.similarity = {
      score: Number(best.score.toFixed(3)),
      match: best.match ? { id: best.match.id, date: best.match.date, title: best.match.title } : null,
    };

    const audit = auditMap.get(id);
    if (audit) {
      const marketOverlapScore = Number(audit.marketOverlapScore || 0);
      const industrySoftwareOverlapScore = Number(audit.industrySoftwareOverlapScore || 0);
      const visualNoveltyScore = Number(audit.visualNoveltyScore || 0);
      const shareabilityScore = Number(audit.shareabilityScore || 0);
      const audienceClarityScore = Number(audit.audienceClarityScore || 0);
      idea.marketAudit = {
        marketOverlapScore,
        industrySoftwareOverlapScore,
        visualNoveltyScore,
        shareabilityScore,
        audienceClarityScore,
        audienceSegments: Array.isArray(audit.audienceSegments) ? audit.audienceSegments : [],
        decision: String(audit.decision || '').toLowerCase() === 'reject' ? 'reject' : 'pass',
        reason: String(audit.reason || ''),
      };

      const auditRejectedByScore = isFunMode
        ? (marketOverlapScore >= strictness || visualNoveltyScore < 0.35 || shareabilityScore < 0.40 || audienceClarityScore < 0.30)
        : (marketOverlapScore >= strictness || industrySoftwareOverlapScore >= strictness || audienceClarityScore < 0.45);

      if (idea.marketAudit.decision === 'reject' || auditRejectedByScore) {
        rejected.push(idea);
        auditRejected += 1;
        continue;
      }
    }

    const audienceProfile = toBigrams(`${idea.targetPersona || ''} ${idea.hudScenario || ''}`);
    let maxBatchSimilarity = -1;
    for (const prev of acceptedVectors) {
      const s = cosine(v, prev.v);
      if (s > maxBatchSimilarity) maxBatchSimilarity = s;
    }

    let maxAudienceOverlap = 0;
    for (const prev of acceptedAudienceProfiles) {
      const overlap = jaccardSet(audienceProfile, prev.profile);
      if (overlap > maxAudienceOverlap) maxAudienceOverlap = overlap;
    }

    if (best.score >= strictness) {
      idea.filterReason = 'history_similarity';
      rejected.push(idea);
    } else if (isFunMode && occupationGuard.test(`${idea.targetPersona || ''} ${idea.hudScenario || ''}`)) {
      idea.filterReason = 'fun_occupation_guard';
      rejected.push(idea);
      funOccupationRejected += 1;
    } else if (maxBatchSimilarity >= batchSimilarityThreshold) {
      idea.filterReason = 'batch_similarity';
      idea.batchSimilarity = Number(maxBatchSimilarity.toFixed(3));
      rejected.push(idea);
      batchSimilarityRejected += 1;
    } else if (maxAudienceOverlap >= audienceOverlapThreshold) {
      idea.filterReason = 'audience_overlap';
      idea.audienceOverlap = Number(maxAudienceOverlap.toFixed(3));
      rejected.push(idea);
      audienceOverlapRejected += 1;
    } else {
      accepted.push(idea);
      acceptedVectors.push({ id, v });
      acceptedAudienceProfiles.push({ id, profile: audienceProfile });
      for (const kw of (idea.keywords || [])) usedDomains.add(kw);
      for (const ci of (idea.coreInteractions || [])) usedInteractions.add(ci.split(' ')[0]?.toLowerCase());
    }
  }

  return {
    accepted,
    rejected,
    stats: {
      auditRejected,
      batchSimilarityRejected,
      audienceOverlapRejected,
      funOccupationRejected,
      usedDomains: [...usedDomains],
      usedInteractions: [...usedInteractions],
    },
  };
}
