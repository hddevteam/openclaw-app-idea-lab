import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTargetedResearch } from '../modules/targeted_research/runner.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// packages/engine/core/scripts -> packages/engine
const ENGINE_ROOT = path.resolve(HERE, '..', '..');
const DATA_DIR = path.join(ENGINE_ROOT, 'runtime', 'data');
const JOBS_PATH = path.join(DATA_DIR, 'jobs_taxonomy.json');

// Ensure runner.mjs knows where to find its data/logs
process.env.DAILY_APP_LAB_ROOT = ENGINE_ROOT;

/**
 * Process Job Inspiration:
 * 1. Randomly picks a job from the taxonomy.
 * 2. Triggers a targeted research campaign for that job.
 * 3. Results are automatically merged into idea_backlog.json by the runner.
 */
async function main() {
  console.log(`[JobInspiration] Starting at ${new Date().toISOString()}`);

  try {
    const rawData = await fs.readFile(JOBS_PATH, 'utf8');
    const taxonomy = JSON.parse(rawData);

    // Flatten all jobs
    const allJobs = taxonomy.domains.flatMap(domain => 
      domain.jobs.map(job => ({ ...job, domain: domain.name }))
    );

    if (allJobs.length === 0) {
      console.error('[JobInspiration] No jobs found in taxonomy');
      return;
    }

    // Pick a random job
    const selected = allJobs[Math.floor(Math.random() * allJobs.length)];
    // Topic anchor for research
    const topic = `${selected.title} (${selected.titleEn}) 的数字化转型与效率工具`;

    console.log(`[JobInspiration] Selected Job: ${selected.title} / ${selected.titleEn} (Domain: ${selected.domain})`);
    console.log(`[JobInspiration] Research Topic: ${topic}`);

    // Call the research pipeline
    // This will: Plan queries -> Search & Research -> Ideate -> Critique -> Persist
    const result = await runTargetedResearch({
      topic,
      creative: 0.75, // Moderate creativity for practical yet innovative ideas
      count: 4,       // Aim for 4 high-quality ideas per session
      searchLangs: ['zh-CN', 'en']
    });

    console.log(`\n✓ [JobInspiration] Flow complete.`);
    console.log(`[JobInspiration] Campaign: ${result.planMeta.campaignId}`);
    console.log(`[JobInspiration] Added ${result.selectedIdeas.length} ideas to backlog.`);
    
    // Print summary of generated ideas
    result.selectedIdeas.forEach((idea, i) => {
      console.log(`  ${i+1}. ${idea.title}`);
    });

  } catch (err) {
    console.error(`[JobInspiration] Fatal: ${err.message}`);
    if (err.stack) console.error(err.stack);
    process.exit(1);
  }
}

main();
