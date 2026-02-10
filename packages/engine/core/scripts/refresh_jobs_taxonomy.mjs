import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProviders } from '../modules/research_providers.mjs';
import { defaultResearchPhase } from '../modules/research_pipeline.mjs';
import { callWithRetry, extractJsonObject } from '../../../shared/extract_json.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENGINE_ROOT = path.resolve(HERE, '..', '..');
const DATA_DIR = path.join(ENGINE_ROOT, 'runtime', 'data');
const JOBS_PATH = path.join(DATA_DIR, 'jobs_taxonomy.json');
const LOGS_DIR = path.join(ENGINE_ROOT, 'runtime', 'logs');

// Ensure the environment is set up
process.env.DAILY_APP_LAB_ROOT = ENGINE_ROOT;

async function refreshTaxonomy() {
  console.log(`[TaxonomyRefresh] Starting crawl using Brave Search...`);
  const providers = await createProviders();
  const { llm } = providers;

  const runId = `tax_${Date.now()}`;
  const ctx = { runId, logDir: path.join(LOGS_DIR, 'diagnostics') };

  // 1. Plan queries
  const planPrompt = `
  我们需要构建一个覆盖全球不同国情、中英文并重的各类“基础工种/职业”分类库。
  请生成 6 个搜索查询（3个中文，3个英文），目标是发现：
  1. 中国市场的细分服务业、基础工种、以及蓝领数字化转型的重点岗位。
  2. 欧美市场（US/UK/Europe）中目前数字化程度较低、依赖传统操作、但有提效空间的具体工种。
  3. 2025/2026年新兴的、细分的、基于本地社区的服务类职位。

  Return JSON ONLY (array of strings):
  ["query1", "query2", ...]
  `;

  const planResult = await callWithRetry(
    () => llm.complete(planPrompt),
    (text) => JSON.parse(text.match(/\[.*\]/s)?.[0] || '[]'),
    { maxAttempts: 2, operationName: 'taxonomy-planner' }
  );

  const queries = planResult.ok && planResult.value.length > 0 
    ? planResult.value 
    : [
      "中国 数字化转型 基础工种 列表 2026",
      "服务业 细分岗位 蓝领 数字化",
      "现代服务业 职业分类清单",
      "list of job titles low digital maturity US UK",
      "blue collar service jobs categories for apps",
      "specialized labor work job titles list 2026"
    ];

  // 2. Research (Search & Fetch)
  const { researchContext } = await defaultResearchPhase(queries, providers, ctx);

  // 3. Synthesize into JSON
  const synthPrompt = `
  以下是关于各类工种和职业调研的背景资料：
  ${researchContext.slice(0, 10000)}

  任务：根据调研内容和你的常识，构建一个高度结构化的“工种/职位”库。
  要求：
  1. 必须体现不同国情：
     - 中文部分应反映中国特色工种（如：月嫂、外卖跑腿、五金店主、社区网格员等）。
     - 英文部分应反映西方市场特色或全球通用英文职衔。
  2. 结构应为 Domain -> Category -> list of { title, titleEn }。
  3. 优先选择那些“数字化程度低、流程繁琐、目前多凭经验、但可以被简单的 Micro-App 提效”的岗位。
  4. 包含至少 8 个 Domain，每个 Domain 包含 5-10 个精选工种。

  Return JSON ONLY (the data for jobs_taxonomy.json):
  {
    "updatedAt": "...",
    "domains": [
      {
        "name": "...",
        "nameEn": "...",
        "jobs": [ { "title": "...", "titleEn": "..." }, ... ]
      },
      ...
    ]
  }
  `;

  console.log(`[TaxonomyRefresh] Synthesizing taxonomy with LLM...`);
  const synthResult = await callWithRetry(
    () => llm.complete(synthPrompt),
    (text) => extractJsonObject(text),
    { maxAttempts: 3, operationName: 'taxonomy-synthesizer', logDir: ctx.logDir }
  );

  if (synthResult.ok && synthResult.value.domains) {
    const finalData = synthResult.value;
    finalData.updatedAt = new Date().toISOString();
    
    await fs.writeFile(JOBS_PATH, JSON.stringify(finalData, null, 2), 'utf8');
    console.log(`\n✓ [TaxonomyRefresh] Success! Updated ${JOBS_PATH}`);
    console.log(`[TaxonomyRefresh] Total Domains: ${finalData.domains.length}`);
    finalData.domains.forEach(d => {
      console.log(`  - ${d.name} (${d.jobs.length} jobs)`);
    });
  } else {
    console.error(`[TaxonomyRefresh] Synthesis failed or returned invalid data.`);
  }
}

refreshTaxonomy().catch(console.error);
