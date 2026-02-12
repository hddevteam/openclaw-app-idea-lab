import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import 'dotenv/config';
import { appendManifest } from './core/modules/manifest_update.mjs';
import { markImplemented, unpickIdea } from './core/modules/idea_mark_implemented.mjs';
import { generateTheme, guessPreset } from './core/theme.mjs';
import { writeJsonAtomic, readJsonSafe } from '../shared/atomic_fs.mjs';
import { normalizeIdeaQueue, normalizeBuildStatus } from '../shared/json_contract.mjs';
import { createEventLogger, generateRunId } from '../shared/event_logger.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.env.DAILY_APP_LAB_ROOT || HERE);
const RUNTIME = path.join(ROOT, 'runtime');
const DATA = path.join(RUNTIME, 'data');
const OUTPUTS = path.join(ROOT, 'outputs');
const LOGS = path.join(RUNTIME, 'logs');

// --- Azure Config Logic ---
async function getAzureConfig() {
  if (process.env.AZURE_OPENAI_API_KEY && process.env.AZURE_OPENAI_ENDPOINT) {
    return {
      baseUrl: process.env.AZURE_OPENAI_ENDPOINT,
      apiKey: process.env.AZURE_OPENAI_API_KEY,
      version: process.env.AZURE_OPENAI_API_VERSION || '2024-08-01-preview'
    };
  }

  try {
    const configPath = process.env.CLAWDBOT_CONFIG || path.join(os.homedir(), '.openclaw', 'clawdbot.json');
    const raw = await fs.readFile(configPath, 'utf8');
    const j = JSON.parse(raw);
    const az = j?.models?.providers?.['azure-openai'];
    if (!az) return null;
    return {
      baseUrl: az.baseUrl,
      apiKey: az.apiKey,
      version: '2024-08-01-preview' // default version
    };
  } catch (_e) {
    return null;
  }
}
// --------------------------

const MODEL = process.env.AZURE_OPENAI_MODEL || 'gpt-5.2';
const AIDER = process.env.DAILY_APP_LAB_AIDER_BIN || 'aider';
const LANG = process.env.DAILY_APP_LAB_LANG || 'zh-CN';

const nowTag = () => {
  const d = new Date();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}-extra-${hh}${min}`;
};

async function exists(p) {
  try { await fs.access(p); return true; } catch { return false; }
}

function run(cmd, args, { cwd, logFile, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Important: run without inheriting the monorepo root, otherwise npm may
      // treat this as a workspace command and run in @openclaw/engine instead of
      // the generated project directory.
      env: { ...process.env, ...env, INIT_CWD: cwd }
    });
    const append = (buf) => { if (logFile) fs.appendFile(logFile, buf).catch(()=>{}); };
    let out = '';
    let err = '';
    child.stdout.on('data', (b) => { out += b.toString('utf8'); append(b); });
    child.stderr.on('data', (b) => { err += b.toString('utf8'); append(b); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve({ out, err, code });
      else reject(Object.assign(new Error(`${cmd} ${args.join(' ')} exited ${code}`), { code, out, err }));
    });
  });
}

async function ensureViteProject(dir, logFile) {
  const pkg = path.join(dir, 'package.json');
  if (!(await exists(pkg))) {
    // Scaffold a minimal Vite project only when nothing exists.
    // (We intentionally do NOT use this as a fallback for Aider failures.)
    await run('npm', ['create', 'vite@latest', '.', '--', '--template', 'react'], { cwd: dir, logFile });
  }
  await run('npm', ['install'], { cwd: dir, logFile });
}

// --- RunId & Event Logger ---
const RUN_ID = generateRunId();
const eventLog = createEventLogger({ logDir: LOGS });

async function writeBuildStatus(status, details = {}) {
  try {
    const p = path.join(DATA, 'build_status.json');
    const normalized = normalizeBuildStatus({
      status,
      ...details,
      runId: RUN_ID,
      updatedAt: new Date().toISOString()
    });
    await writeJsonAtomic(p, normalized);
  } catch (_e) {
    // Silently ignore status update errors
  }
}

async function main() {
  await fs.mkdir(DATA, { recursive: true });
  await fs.mkdir(OUTPUTS, { recursive: true });
  await fs.mkdir(LOGS, { recursive: true });

  const outId = nowTag();
  const outDir = path.join(OUTPUTS, outId);
  await fs.mkdir(outDir, { recursive: true });

  const queuePath = path.join(DATA, 'idea_queue.json');
  const qRaw = await readJsonSafe(queuePath, {});
  const q = normalizeIdeaQueue(qRaw);
  const idea = q?.idea || null;

  await eventLog.emit('build.start', { runId: RUN_ID, ideaId: idea?.id, title: idea?.title });

  const title = idea?.title || idea?.name || 'Extra interactive app project';
  const scenario = idea?.scenario || idea?.hudScenario || idea?.desc || idea?.description || '';
  const ideaId = idea?.id;

  // Generate and save theme based on agent preference or semantics
  const presetId = idea?.visualTheme || guessPreset(title, scenario);
  const theme = generateTheme(outId, presetId);
  await fs.writeFile(path.join(outDir, 'theme.json'), JSON.stringify(theme, null, 2));

  const logFile = path.join(LOGS, `${outId}-generate.log`);
  await fs.appendFile(logFile, `Selected Theme Preset: ${presetId} (from ${idea?.visualTheme ? 'Agent' : 'Heuristic'})\n`).catch(()=>{});

  if (idea) {
    await fs.appendFile(logFile, `Auto-loaded idea from queue: ${title}\n`).catch(()=>{});
  }

  // Stability logic: Fixed tech stack to reduce build failures and ensure reliable output
  const chosenStyling = 'Tailwind CSS (standard v3 via PostCSS)';
  const chosenUI = 'React 18';

  try {
    await writeBuildStatus('running', { title, outId, progress: 10, stage: 'coding' });

    const specPath = path.join(ROOT, 'DAILY_SPEC.md');
    const msg = [
    `Act as an expert app developer. Your task is to build a high-quality, interactive React app for the following project:`,
    `- Project Name: ${title}`,
    `- Scenario: ${scenario}`,
    `\nMandatory Technical Standards:`,
    `- Read and strictly follow ALL standards in DAILY_SPEC.md.`,
    `- Tech stack: ${chosenUI} + ${chosenStyling}.`,
    `- CRITICAL THEME: Use the palette defined in 'theme.json'. Map these to CSS variables in your index.css:`,
    ...Object.entries(theme.palette.colors).map(([k, v]) => `  ${k}: ${v};`),
    `- CRITICAL AUTO-DEMO: On first load, the app MUST automatically start a high-impact "Auto-Demo" or "Hero Walkthrough" (using framer-motion for smooth transitions). This should showcase the core workflow autonomously to give the user an immediate "Wow" effect. 
    - REPLAY BUTTON: You MUST include a distinct "Replay Demo" or "Watch Showcase" button in the UI to allow triggering this sequence manually.
    - VISUAL STYLE: Use local pulsating highlights and element scaling/glow effects to guide the user's eye. Do NOT use full-screen dimming masks or overlays that block the UI; the interface must remain crystal clear and visible throughout the demo.`,
    `- CRITICAL STYLE: You MUST provide 'tailwind.config.js' and 'postcss.config.js'. Use refined, modern UI styling (Subtle shadows, purposeful spacing, and clean typography). Avoid overused generic "AI-style" neon gradients or heavy glassmorphism unless it strictly fits the persona. All primary UI elements (buttons, highlights, focus rings) must use the generated theme variables.`,
    `- CRITICAL INTERACTION: Follow "Drag & Drop Safety" in DAILY_SPEC.md. Use 'framer-motion' for physics and animations.`,
    `- Language: Use ${LANG} for ALL UI and content.`,
    `- No external APIs. Use a "SimulationEngine" for all data.`,
    `- Ensure 'npm run build -- --base ./' works.` + (scenario ? `\n- CRITICAL: Your README.md MUST include a section '## Scenario' containing exactly the scenario text provided above.` : ''),
    `\nOutput instructions:`,
    `- Just output the code. No explanations.`,
    `- Include all necessary files (~5-7 files maximum).`,
    `- MUST include a README.md file (does not count towards the file limit).`,
    `- Make sure the app is immediately usable with demo data.`,
    `CRITICAL: Do NOT include HUGE external assets, but 50-100 lines of mock JSON/Simulation logic is REQUIRED.`,
    `CRITICAL: If you need more space, prefer minimal working features over completeness.`,
  ].filter(Boolean).join('\n');

  // Load Azure config
  const az = await getAzureConfig();
  const aiderEnv = {};
  if (az) {
    let cleanEndpoint = az.baseUrl;
    if (cleanEndpoint.endsWith('/openai/v1/')) cleanEndpoint = cleanEndpoint.replace('/openai/v1/', '');
    if (cleanEndpoint.endsWith('/openai/v1')) cleanEndpoint = cleanEndpoint.replace('/openai/v1', '');

    aiderEnv.OPENAI_API_BASE = az.baseUrl; // Keep for openai-compatible calls
    aiderEnv.OPENAI_API_KEY = az.apiKey;
    aiderEnv.OPENAI_API_TYPE = 'azure'; // Explicitly set for aider/litellm
    
    aiderEnv.AZURE_API_BASE = cleanEndpoint;
    aiderEnv.AZURE_API_KEY = az.apiKey;
    aiderEnv.AZURE_API_VERSION = az.version;
    aiderEnv.AZURE_OPENAI_API_KEY = az.apiKey;
    aiderEnv.AZURE_OPENAI_ENDPOINT = cleanEndpoint;
    aiderEnv.AZURE_OPENAI_API_VERSION = az.version;
    
    await fs.appendFile(logFile, `Using Azure AI config for Aider. Endpoint: ${cleanEndpoint}\n`).catch(()=>{});
  }

  const modelArg = MODEL.includes('/') ? MODEL : `azure/${MODEL}`;

  // Run aider
  try {
    await run(AIDER, [
      '--model', modelArg,
      '--no-git',
      '--read', specPath, // Ensure SPEC is visible to Aider!
      '--yes-always',
      '--no-auto-commits',
      '--no-suggest-shell-commands',
      '--no-attribute-author',
      '--no-attribute-committer',
      '--message', msg,
    ], { cwd: outDir, logFile, env: aiderEnv });
  } catch (e) {
    // Detect common "bad output" causes (token limit, content filter, missing key)
    const msg = String(e?.message || e);
    await fs.appendFile(logFile, `\nAIDER_FAILED: ${msg}\n`).catch(()=>{});

    // If Aider failed, do NOT silently scaffold a template (would create "empty project")
    // Instead, fail this generation so backlog can move on.
    throw e;
  }

  await writeBuildStatus('running', { title, outId, progress: 40, stage: 'installing' });
  // Only scaffold if there is no package.json (rare). This avoids masking Aider failures.
  await ensureViteProject(outDir, logFile);

  // Build inside outDir
  await writeBuildStatus('running', { title, outId, progress: 70, stage: 'building' });
  await run('npm', ['run', 'build', '--', '--base', './'], { cwd: outDir, logFile });

  await writeBuildStatus('running', { title, outId, progress: 90, stage: 'finalizing' });
  const rel = `/${outId}/dist/index.html`;
  await appendManifest({ id: outId, title, relPath: rel });
  await markImplemented({ ideaId, title, relPath: rel });

  await writeBuildStatus('idle', { lastProject: title, lastId: outId });
  await eventLog.emit('build.success', { runId: RUN_ID, ideaId, outId, title });
  console.log(`Extra project done: ${outDir}`);
} catch (e) {
  await fs.appendFile(logFile, `\nGENERATION_FAILED: ${e?.message || e}\n`).catch(()=>{});

  // *** Structured failure logging ***
  const failureRecord = {
    runId: RUN_ID,
    ideaId,
    title,
    outId,
    failedStage: e?.stage || 'unknown',
    errorMessage: e?.message || String(e),
    logPath: logFile,
    timestamp: new Date().toISOString(),
  };
  await eventLog.emit('build.failed', failureRecord);

  // Write failure details back to backlog for learning
  if (ideaId) {
    try {
      const backlogPath = path.join(DATA, 'idea_backlog.json');
      const backlog = await readJsonSafe(backlogPath, { ideas: [] });
      const items = backlog.ideas || backlog.items || [];
      const item = items.find(x => x.id === ideaId);
      if (item) {
        item.failures = (item.failures || 0) + 1;
        item.lastFailureReason = failureRecord.errorMessage.slice(0, 200);
        item.lastFailureStage = failureRecord.failedStage;
        item.lastFailureRunId = RUN_ID;
        item.lastFailureAt = new Date().toISOString();
        // Block after 3 consecutive failures
        if (item.failures >= 3) item.status = 'blocked';
      }
      await writeJsonAtomic(backlogPath, backlog);
    } catch (bErr) {
      console.error('Failed to write failure to backlog:', bErr.message);
    }
    await unpickIdea(ideaId);
    await fs.appendFile(logFile, `Reset backlog status for idea: ${ideaId}\n`).catch(()=>{});
  }
  // Delete the failed output directory
  try {
    if (await exists(outDir)) {
      await fs.rm(outDir, { recursive: true, force: true });
    }
  } catch (_rmErr) {
    // Ignore cleanup errors
  }
  throw e;
}
}

main().catch(async (e) => {
  await writeBuildStatus('error', { error: e?.message || String(e) });
  console.error(e);
  process.exit(1);
});

