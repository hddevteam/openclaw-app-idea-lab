import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import 'dotenv/config';
import { appendManifest } from './core/modules/manifest_update.mjs';
import { markImplemented, unpickIdea } from './core/modules/idea_mark_implemented.mjs';
import { buildStageArtifactDoc } from './core/modules/stage_artifacts_contract.mjs';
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
const REVIEW_PORT = Number(process.env.DAILY_APP_LAB_PLAYWRIGHT_PORT || 4173);
const PLAYWRIGHT_REVIEW_ENABLED = String(process.env.DAILY_APP_LAB_PLAYWRIGHT_REVIEW || '').toLowerCase() === '1';
const PLAYWRIGHT_REVIEW_VIDEO_ENABLED = String(process.env.DAILY_APP_LAB_PLAYWRIGHT_VIDEO || '').toLowerCase() === '1';
const BUILD_PROMPT_MODE = String(process.env.DAILY_APP_LAB_BUILD_PROMPT_MODE || 'lite').toLowerCase();
const BUILD_STAGE_TIMEOUT_MS = Math.max(60_000, Number(process.env.DAILY_APP_LAB_BUILD_STAGE_TIMEOUT_MS || 60 * 60 * 1000));

const STAGE_VALUES = /** @type {const} */ (['spec', 'build', 'review']);

// Snapshot of the engine's own package.json, captured at startup.
// Used to detect and restore when Aider accidentally writes to ../../package.json
// from within an output subdirectory.
let _enginePkgSnapshot = null;
async function restoreEnginePackageJson(logFile) {
  if (!_enginePkgSnapshot) return;
  const pkgPath = path.join(ROOT, 'package.json');
  try {
    const current = await fs.readFile(pkgPath, 'utf8');
    if (current !== _enginePkgSnapshot) {
      await fs.writeFile(pkgPath, _enginePkgSnapshot);
      await fs.appendFile(logFile,
        'PATH_SAFETY: engine package.json was overwritten by aider — restored from startup snapshot.\n'
      ).catch(() => {});
    }
  } catch {
    // If the file is missing entirely, restore it
    await fs.writeFile(pkgPath, _enginePkgSnapshot);
    await fs.appendFile(logFile,
      'PATH_SAFETY: engine package.json was missing — restored from startup snapshot.\n'
    ).catch(() => {});
  }
}
const STAGE_ARTIFACT_DIR = 'stage-artifacts';
function parseStages(raw) {
  const defaultStages = ['spec', 'build', 'review'];
  if (!raw || !String(raw).trim()) return defaultStages;
  const wanted = String(raw)
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const valid = [];
  for (const s of wanted) {
    if (STAGE_VALUES.includes(s) && !valid.includes(s)) valid.push(s);
  }
  return valid.length ? valid : defaultStages;
}

const ENABLED_STAGES = parseStages(process.env.DAILY_APP_LAB_GENERATION_STAGES);

// --- Idea Type Classification (mirrors planner_research.mjs logic) ---
function classifyIdeaTypeFromText(title, scenario, keywords) {
  const text = `${title || ''} ${scenario || ''} ${(keywords || []).join(' ')}`.toLowerCase();
  const gameHints = ['game', '游戏', 'score', 'boss', 'puzzle', 'arcade', '闯关', '拼图', '棋', '对战'];
  const fxHints = ['vfx', 'shader', '粒子', '特效', 'visual', 'canvas', 'webgl', 'svg', 'glow',
    '陀螺仪', 'particle', '万花筒', '星尘', '纹章', '故障', 'glitch', '哈哈镜', '果冻',
    '流体', 'fluid', '烟花', 'firework', '光影', 'aurora', '极光'];
  if (gameHints.some(k => text.includes(k))) return 'game';
  if (fxHints.some(k => text.includes(k))) return 'effect';
  return 'wildcard';
}

function isFunIdea(idea, ideaType, scenario = '') {
  if (!idea) return false;
  if (String(idea.generationMode || '').toLowerCase() === 'fun') return true;
  if (idea.shortVideoPack && typeof idea.shortVideoPack === 'object') return true;

  const tags = [
    ...(Array.isArray(idea.keywords) ? idea.keywords : []),
    ...(Array.isArray(idea.tags) ? idea.tags : []),
    ...(Array.isArray(idea.categories) ? idea.categories : []),
    String(idea.style || ''),
    String(idea.mode || ''),
    String(ideaType || ''),
    String(scenario || ''),
    String(idea.title || ''),
  ].join(' ').toLowerCase();

  return /(fun|趣味|好玩|娱乐|游戏|特效|解压|创意|viral|meme|toy|visual)/.test(tags);
}

function pickFunPreset({ preferred, ideaType, title = '', scenario = '' }) {
  const p = String(preferred || '').toLowerCase();
  // Keep explicitly fun-friendly presets as-is
  if (['vibrant', 'creative', 'tech'].includes(p)) return p;

  const text = `${title} ${scenario}`.toLowerCase();
  if (ideaType === 'game') return 'vibrant';
  if (ideaType === 'effect') return /音乐|audio|rhythm|beat|声|节拍/.test(text) ? 'vibrant' : 'creative';
  return 'creative';
}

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

async function collectFilesRecursively(dir) {
  const files = [];
  if (!(await exists(dir))) return files;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    const entries = await fs.readdir(cur, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) files.push(full);
    }
  }
  return files;
}

async function removeEmptyDirsRecursively(dir) {
  if (!(await exists(dir))) return;
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const sub = path.join(dir, entry.name);
    await removeEmptyDirsRecursively(sub);
  }
  const remaining = await fs.readdir(dir, { withFileTypes: true });
  if (remaining.length === 0) {
    await fs.rmdir(dir).catch(() => {});
  }
}

async function cleanupLeakedRootFiles({ rootDir, outDir, logFile }) {
  const removed = [];
  const root = path.resolve(rootDir);
  const out = path.resolve(outDir);

  // Always restore engine's own package.json if Aider modified it
  await restoreEnginePackageJson(logFile);

  const tryRemoveIfZeroByte = async (target) => {
    const abs = path.resolve(target);
    if (!abs.startsWith(root + path.sep)) return;
    if (abs.startsWith(out + path.sep) || abs === out) return;
    if (!(await exists(abs))) return;
    try {
      const st = await fs.stat(abs);
      if (!st.isFile() || st.size !== 0) return;
      await fs.unlink(abs);
      removed.push(path.relative(root, abs));
    } catch {
      // ignore cleanup errors
    }
  };

  for (const rel of ['index.html', 'vite.config.ts', 'manifest.json', 'theme.json', path.join('outputs', 'package.json')]) {
    await tryRemoveIfZeroByte(path.join(root, rel));
  }

  const leakedSrcRoot = path.join(root, 'src');
  if (await exists(leakedSrcRoot)) {
    const files = await collectFilesRecursively(leakedSrcRoot);
    for (const f of files) {
      await tryRemoveIfZeroByte(f);
    }
    await removeEmptyDirsRecursively(leakedSrcRoot);
  }

  if (removed.length > 0) {
    await fs.appendFile(
      logFile,
      `PATH_SAFETY_CLEANUP: removed ${removed.length} leaked zero-byte file(s) outside output dir:\n${removed.join('\n')}\n`
    ).catch(() => {});
  }

  return removed;
}

function run(cmd, args, { cwd, logFile, env = {}, timeoutMs = 0 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const childEnv = { ...process.env, ...env, INIT_CWD: cwd };
    // Avoid npm workspace env leakage from parent process, otherwise npm may
    // execute commands in monorepo workspace (@openclaw/engine) instead of cwd.
    const workspaceEnvKeys = [
      'npm_config_workspace',
      'npm_config_workspaces',
      'npm_config_prefix',
      'NPM_CONFIG_WORKSPACE',
      'NPM_CONFIG_WORKSPACES',
      'NPM_CONFIG_PREFIX',
      'NPM_WORKSPACE',
    ];
    for (const key of workspaceEnvKeys) {
      delete childEnv[key];
    }

    const child = spawn(cmd, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Important: run without inheriting the monorepo root, otherwise npm may
      // treat this as a workspace command and run in @openclaw/engine instead of
      // the generated project directory.
      env: childEnv
    });
    let timer = null;
    if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
      timer = setTimeout(() => {
        if (settled) return;
        const timeoutErr = Object.assign(
          new Error(`${cmd} ${args.join(' ')} timed out after ${timeoutMs}ms`),
          { code: 'ETIMEDOUT', out: '', err: '' }
        );
        settled = true;
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }, 1200);
        reject(timeoutErr);
      }, timeoutMs);
    }
    const append = (buf) => { if (logFile) fs.appendFile(logFile, buf).catch(()=>{}); };
    let out = '';
    let err = '';
    child.stdout.on('data', (b) => { out += b.toString('utf8'); append(b); });
    child.stderr.on('data', (b) => { err += b.toString('utf8'); append(b); });
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (code === 0) resolve({ out, err, code });
      else reject(Object.assign(new Error(`${cmd} ${args.join(' ')} exited ${code}`), { code, out, err }));
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256(input) {
  return createHash('sha256').update(String(input || ''), 'utf8').digest('hex');
}

function stageArtifactPath(outDir, stage, sequence) {
  const n = String(sequence).padStart(2, '0');
  return path.join(outDir, STAGE_ARTIFACT_DIR, `${n}-${stage}.json`);
}

async function writeStageArtifact({ outDir, stage, sequence, payload }) {
  const dir = path.join(outDir, STAGE_ARTIFACT_DIR);
  await fs.mkdir(dir, { recursive: true });
  const doc = buildStageArtifactDoc({ stage, sequence, payload });

  const p = stageArtifactPath(outDir, stage, sequence);
  await writeJsonAtomic(p, doc);
  return p;
}

async function waitForHttpReady(url, { timeoutMs = 20_000, intervalMs = 500 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { method: 'GET' });
      if (res.ok) return true;
    } catch (e) {
      lastErr = e;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Preview server not ready in ${timeoutMs}ms: ${url}. LastError=${lastErr?.message || lastErr || 'N/A'}`);
}

async function runCanvasRightCoverageCheck(page) {
  return page.evaluate(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    const canvases = Array.from(document.querySelectorAll('canvas')).filter((c) => {
      const r = c.getBoundingClientRect();
      return r.width >= 120 && r.height >= 120;
    });

    if (canvases.length === 0) {
      return {
        checkedCanvasCount: 0,
        baselineDelta: 0,
        interactionDelta: 0,
        pass: false,
        reason: 'no-visible-canvas'
      };
    }

    function captureSignature() {
      return canvases.map((canvas, idx) => {
        const rect = canvas.getBoundingClientRect();
        const x0 = Math.max(0, Math.floor(canvas.width * 0.65)); // right region only
        const y0 = Math.max(0, Math.floor(canvas.height * 0.08));
        const x1 = Math.min(canvas.width, Math.floor(canvas.width * 0.98));
        const y1 = Math.min(canvas.height, Math.floor(canvas.height * 0.92));

        const w = Math.max(0, x1 - x0);
        const h = Math.max(0, y1 - y0);
        if (w < 8 || h < 8) {
          return { key: `${idx}`, values: [] };
        }

        const ctx = canvas.getContext('2d');
        if (!ctx) {
          return { key: `${idx}`, values: [] };
        }

        let img;
        try {
          img = ctx.getImageData(x0, y0, w, h).data;
        } catch {
          return { key: `${idx}`, values: [] };
        }

        const values = [];
        const stepX = Math.max(2, Math.floor(w / 48));
        const stepY = Math.max(2, Math.floor(h / 32));
        for (let yy = 0; yy < h; yy += stepY) {
          for (let xx = 0; xx < w; xx += stepX) {
            const i = (yy * w + xx) * 4;
            const r = img[i] ?? 0;
            const g = img[i + 1] ?? 0;
            const b = img[i + 2] ?? 0;
            values.push((r + g + b) / 3);
          }
        }

        return {
          key: `${idx}:${Math.round(rect.width)}x${Math.round(rect.height)}`,
          values,
        };
      });
    }

    function averageDelta(a, b) {
      const m = new Map((b || []).map((x) => [x.key, x.values]));
      let total = 0;
      let count = 0;
      for (const item of a || []) {
        const next = m.get(item.key);
        if (!next || !item.values?.length || !next.length) continue;
        const n = Math.min(item.values.length, next.length);
        if (n <= 0) continue;
        let sum = 0;
        for (let i = 0; i < n; i += 1) {
          sum += Math.abs((item.values[i] ?? 0) - (next[i] ?? 0));
        }
        total += sum / (n * 255);
        count += 1;
      }
      if (count === 0) return 0;
      return total / count;
    }

    const dispatchPointer = (type, x, y, buttons = 0) => {
      const el = document.elementFromPoint(x, y) || document.body;
      const ev = new PointerEvent(type, {
        pointerId: 91,
        pointerType: 'mouse',
        isPrimary: true,
        bubbles: true,
        cancelable: true,
        composed: true,
        clientX: x,
        clientY: y,
        buttons,
        pressure: buttons ? 0.5 : 0,
      });
      el.dispatchEvent(ev);
    };

    const beforeA = captureSignature();
    await sleep(180);
    const beforeB = captureSignature();

    const vw = Math.max(320, window.innerWidth || 0);
    const vh = Math.max(320, window.innerHeight || 0);
    const path = [
      { x: vw * 0.78, y: vh * 0.46 },
      { x: vw * 0.90, y: vh * 0.52 },
      { x: vw * 0.84, y: vh * 0.66 },
    ];

    dispatchPointer('pointerdown', path[0].x, path[0].y, 1);
    for (let seg = 0; seg < path.length - 1; seg += 1) {
      const a = path[seg];
      const b = path[seg + 1];
      const steps = 10;
      for (let i = 1; i <= steps; i += 1) {
        const t = i / steps;
        const x = a.x + (b.x - a.x) * t;
        const y = a.y + (b.y - a.y) * t;
        dispatchPointer('pointermove', x, y, 1);
        await sleep(16);
      }
    }
    dispatchPointer('pointerup', path[path.length - 1].x, path[path.length - 1].y, 0);

    await sleep(260);
    const after = captureSignature();

    const baselineDelta = averageDelta(beforeA, beforeB);
    const interactionDelta = averageDelta(beforeB, after);
    const threshold = Math.max(0.008, baselineDelta * 1.35 + 0.003);
    const pass = interactionDelta > threshold;

    return {
      checkedCanvasCount: canvases.length,
      baselineDelta,
      interactionDelta,
      threshold,
      pass,
      reason: pass ? 'ok' : 'right-region-not-responsive-enough',
    };
  });
}

async function runPlaywrightReview({ outDir, outId, logFile, eventLog, runId, ideaId, title }) {
  if (!PLAYWRIGHT_REVIEW_ENABLED) {
    await fs.appendFile(logFile, 'Playwright review skipped: DAILY_APP_LAB_PLAYWRIGHT_REVIEW is not enabled.\n').catch(() => {});
    return null;
  }

  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch (e) {
    await fs.appendFile(logFile, `Playwright review skipped: playwright not installed (${e?.message || e}).\n`).catch(() => {});
    await eventLog.emit('build.review.skipped', {
      runId,
      ideaId,
      outId,
      reason: 'playwright-not-installed',
      detail: e?.message || String(e)
    });
    return null;
  }

  const reviewDir = path.join(outDir, 'runtime-review');
  await fs.mkdir(reviewDir, { recursive: true });
  const previewUrl = `http://127.0.0.1:${REVIEW_PORT}`;

  const previewEnv = { ...process.env, INIT_CWD: outDir };
  for (const key of [
    'npm_config_workspace',
    'npm_config_workspaces',
    'npm_config_prefix',
    'NPM_CONFIG_WORKSPACE',
    'NPM_CONFIG_WORKSPACES',
    'NPM_CONFIG_PREFIX',
    'NPM_WORKSPACE',
  ]) {
    delete previewEnv[key];
  }

  const preview = spawn('npm', ['--no-workspaces', 'run', 'preview', '--', '--host', '127.0.0.1', '--port', String(REVIEW_PORT)], {
    cwd: outDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: previewEnv
  });

  const append = (buf) => { if (logFile) fs.appendFile(logFile, buf).catch(() => {}); };
  preview.stdout.on('data', (b) => append(b));
  preview.stderr.on('data', (b) => append(b));

  let browser;
  let context;
  let page;
  let videoPath = null;
  try {
    await waitForHttpReady(previewUrl, { timeoutMs: 25_000, intervalMs: 400 });

    browser = await chromium.launch({ headless: true });
    context = await browser.newContext(
      PLAYWRIGHT_REVIEW_VIDEO_ENABLED
        ? {
            viewport: { width: 1440, height: 900 },
            recordVideo: {
              dir: reviewDir,
              size: { width: 1280, height: 720 }
            }
          }
        : { viewport: { width: 1440, height: 900 } }
    );

    page = await context.newPage();
    await page.goto(previewUrl, { waitUntil: 'networkidle', timeout: 35_000 });

    // simulate a short human-like interaction to trigger visual/audio reveal paths
    await page.mouse.move(300, 280);
    await page.mouse.down();
    await page.mouse.move(600, 360, { steps: 16 });
    await page.mouse.move(1220, 430, { steps: 20 });
    await page.mouse.up();
    await page.waitForTimeout(1200);

    const canvasCoverage = await runCanvasRightCoverageCheck(page);

    const screenshotPath = path.join(reviewDir, `${outId}-review.png`);
    await page.screenshot({ path: screenshotPath, fullPage: true });

    const video = page.video();
    await context.close();
    if (PLAYWRIGHT_REVIEW_VIDEO_ENABLED && video) {
      videoPath = await video.path();
    }
    await browser.close();

    const reviewPassed = !!canvasCoverage?.pass;
    const reviewPayload = {
      runId,
      ideaId,
      outId,
      title,
      screenshotPath,
      videoPath,
      reviewUrl: previewUrl,
      canvasCoverage,
      reviewPassed,
    };

    if (reviewPassed) {
      await eventLog.emit('build.review.success', reviewPayload);
    } else {
      await eventLog.emit('build.review.failed', {
        ...reviewPayload,
        error: `Canvas right-side responsiveness check failed: ${canvasCoverage?.reason || 'unknown'}`
      });
    }

    await fs.appendFile(
      logFile,
      `Playwright review complete. pass=${reviewPassed} screenshot=${screenshotPath}${videoPath ? `, video=${videoPath}` : ''}, canvasCoverage=${JSON.stringify(canvasCoverage)}\n`
    ).catch(() => {});

    return { screenshotPath, videoPath, reviewUrl: previewUrl, canvasCoverage, reviewPassed };
  } catch (e) {
    await eventLog.emit('build.review.failed', {
      runId,
      ideaId,
      outId,
      title,
      error: e?.message || String(e)
    });
    await fs.appendFile(logFile, `Playwright review failed: ${e?.message || e}\n`).catch(() => {});
    return null;
  } finally {
    if (context) {
      try { await context.close(); } catch (_e) { /* ignore cleanup errors */ }
    }
    if (browser) {
      try { await browser.close(); } catch (_e) { /* ignore cleanup errors */ }
    }
    if (preview && !preview.killed) {
      preview.kill('SIGTERM');
      await Promise.race([once(preview, 'close'), sleep(1_000)]).catch(() => {});
      if (!preview.killed) preview.kill('SIGKILL');
    }
  }
}

async function ensureViteProject(dir, logFile) {
  const pkg = path.join(dir, 'package.json');
  if (!(await exists(pkg))) {
    // Scaffold a minimal Vite project only when nothing exists.
    // (We intentionally do NOT use this as a fallback for Aider failures.)
    await run('npm', ['--no-workspaces', 'create', 'vite@latest', '.', '--', '--template', 'react'], { cwd: dir, logFile });
  }

  // Self-heal incomplete package scripts produced by model output
  try {
    const raw = await fs.readFile(pkg, 'utf8');
    const parsed = JSON.parse(raw);
    parsed.scripts = parsed.scripts || {};

    let changed = false;
    if (!parsed.scripts.dev) {
      parsed.scripts.dev = 'vite';
      changed = true;
    }
    if (!parsed.scripts.build) {
      parsed.scripts.build = 'vite build';
      changed = true;
    }
    if (!parsed.scripts.preview) {
      parsed.scripts.preview = 'vite preview';
      changed = true;
    }

    if (changed) {
      await fs.writeFile(pkg, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
      await fs.appendFile(logFile, 'Self-heal: patched package.json scripts (dev/build/preview).\n').catch(()=>{});
    }
  } catch (e) {
    await fs.appendFile(logFile, `Self-heal skipped: unable to patch package.json scripts (${e?.message || e}).\n`).catch(()=>{});
  }

  await run('npm', ['--no-workspaces', 'install'], { cwd: dir, logFile });
}

async function buildWithSelfHealOnce({
  outDir,
  logFile,
  modelArg,
  aiderEnv,
  specPath,
  stageSpecPath,
  title,
  scenario,
}) {
  try {
    await run('npm', ['--no-workspaces', 'run', 'build', '--', '--base', './'], { cwd: outDir, logFile });
    return { repaired: false };
  } catch (firstErr) {
    const firstErrMsg = [
      firstErr?.message || String(firstErr),
      firstErr?.err || '',
      firstErr?.out || '',
    ].filter(Boolean).join('\n');

    await fs.appendFile(logFile, `\nBUILD_FIRST_ATTEMPT_FAILED:\n${firstErrMsg}\n`).catch(()=>{});

    const fixPrompt = [
      `ROLE: Build Fix Engineer. Fix the current project so that 'npm run build -- --base ./' passes.`,
      `Project: ${title}`,
      scenario ? `Scenario: ${scenario}` : null,
      `Build error (verbatim):`,
      firstErrMsg,
      `Rules:`,
      `- Apply minimal, targeted code fixes only.`,
      `- Do NOT rewrite whole architecture.`,
      `- Ensure imports/files and package scripts are consistent.`,
      `- Output only code changes.`,
    ].filter(Boolean).join('\n');

    const readArgs = [specPath];
    if (stageSpecPath && await exists(stageSpecPath)) readArgs.push(stageSpecPath);

    await run(AIDER, [
      '--model', modelArg,
      '--no-git',
      ...readArgs.flatMap((p) => ['--read', p]),
      '--yes-always',
      '--no-auto-commits',
      '--no-suggest-shell-commands',
      '--no-attribute-author',
      '--no-attribute-committer',
      '--message', fixPrompt,
    ], { cwd: outDir, logFile, env: aiderEnv });

    // Restore engine package.json in case Aider repair wrote to it
    await restoreEnginePackageJson(logFile);
    // Reinstall in case repair introduced/changed dependencies
    await run('npm', ['--no-workspaces', 'install'], { cwd: outDir, logFile });
    await run('npm', ['--no-workspaces', 'run', 'build', '--', '--base', './'], { cwd: outDir, logFile });
    await fs.appendFile(logFile, '\nBUILD_SELF_HEAL_SUCCESS: build passed after one repair round.\n').catch(()=>{});
    return { repaired: true };
  }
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
  // Snapshot engine's package.json before any Aider calls, for later restoration
  _enginePkgSnapshot = await fs.readFile(path.join(ROOT, 'package.json'), 'utf8').catch(() => null);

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

  // --- Idea Type Detection ---
  // Detect idea type for prompt customization (effect / game / wildcard).
  // IMPORTANT: Only infer effect/game for explicit fun ideas; work ideas should not be
  // auto-routed into visual-toy scaffolding just because they mention "visual"/"canvas".
  const explicitIdeaType = String(idea?.ideaType || '').toLowerCase().trim();
  const funSignal =
    String(idea?.generationMode || '').toLowerCase() === 'fun' ||
    (idea?.shortVideoPack && typeof idea.shortVideoPack === 'object');

  const ideaType = explicitIdeaType || (funSignal
    ? classifyIdeaTypeFromText(title, scenario, idea?.keywords)
    : 'wildcard');

  const isFunMode = isFunIdea(idea, ideaType, scenario);
  const isVisualApp = isFunMode && (ideaType === 'effect' || ideaType === 'game');

  // Generate and save theme based on agent preference or semantics
  const requestedPreset = idea?.visualTheme || guessPreset(title, scenario);
  const presetId = isFunMode
    ? pickFunPreset({ preferred: requestedPreset, ideaType, title, scenario })
    : requestedPreset;
  const theme = generateTheme(outId, presetId);
  await fs.writeFile(path.join(outDir, 'theme.json'), JSON.stringify(theme, null, 2));

  const logFile = path.join(LOGS, `${outId}-generate.log`);
  await fs.appendFile(
    logFile,
    `Selected Theme Preset: ${presetId} (requested: ${requestedPreset}, source: ${idea?.visualTheme ? 'Agent' : 'Heuristic'})\n`
  ).catch(()=>{});

  if (idea) {
    await fs.appendFile(logFile, `Auto-loaded idea from queue: ${title}\n`).catch(()=>{});
  }

  await fs.appendFile(logFile, `Idea Type: ${ideaType} (isVisualApp: ${isVisualApp}, isFunMode: ${isFunMode})\n`).catch(()=>{});
  await fs.appendFile(logFile, `Generation Stages: ${ENABLED_STAGES.join(' -> ')}\n`).catch(()=>{});

  const stageArtifactsPlan = {
    runId: RUN_ID,
    outId,
    ideaId,
    title,
    executionMode: 'sequential',
    stages: ENABLED_STAGES,
    params: {
      model: MODEL,
      lang: LANG,
      playwrightReview: PLAYWRIGHT_REVIEW_ENABLED,
      playwrightVideo: PLAYWRIGHT_REVIEW_VIDEO_ENABLED,
      playwrightPort: REVIEW_PORT,
    },
    createdAt: new Date().toISOString(),
  };
  await writeStageArtifact({
    outDir,
    stage: 'pipeline',
    sequence: 0,
    payload: stageArtifactsPlan,
  });

  // Stability logic: Fixed tech stack to reduce build failures and ensure reliable output
  const chosenStyling = 'Tailwind CSS (standard v3 via PostCSS)';
  const chosenUI = 'React 18';

  try {
    await writeBuildStatus('running', { title, outId, progress: 10, stage: 'coding' });

    const specPath = path.join(ROOT, 'DAILY_SPEC.md');
    // --- Build prompt based on idea type ---
    const themeVars = Object.entries(theme.palette.colors).map(([k, v]) => `  ${k}: ${v};`);

    // Shared base prompt
    const basePrompt = [
      `Act as an expert app developer. Your task is to build a high-quality, interactive React app for the following project:`,
      `- Project Name: ${title}`,
      `- Scenario: ${scenario}`,
      `\nMandatory Technical Standards:`,
      `- Read and strictly follow ALL standards in DAILY_SPEC.md.`,
      `- Tech stack: ${chosenUI} + ${chosenStyling}.`,
      isFunMode
        ? `- THEME BASELINE (FUN MODE): Use the palette in 'theme.json' as a creative seed. Map core tokens to CSS variables in index.css.
        - THEME LOCK (MANDATORY): Because these apps use a static dark background/canvas, you MUST lock text colors (--text) to light values regardless of system theme. Do NOT use @media (prefers-color-scheme: light) to flip text or background colors as it will make UI invisible against the hardcoded dark canvas.`
        : `- CRITICAL THEME: Use the palette defined in 'theme.json'. Map these to CSS variables in your index.css:`,
      ...themeVars,
    ];

    // Visual-heavy prompt (for effect & game types)
    const visualPrompt = [
      `- CRITICAL VISUAL IMPACT: This is a VISUAL EXPERIENCE app. The #1 priority is creating a stunning, "can't stop watching" visual effect that makes users say "Wow!" and want to share/record their screen.`,
      `- RENDERING ENGINE: You MUST use <canvas> (Canvas 2D or WebGL) as the PRIMARY rendering surface for the core visual effect. Tailwind CSS is only for the minimal surrounding UI (controls, buttons). The canvas should occupy at least 70% of the viewport.`,
      `- UNIFIED HUD RULE (MANDATORY): Merge the scenario HUD and control console into ONE unified top container (single card/rail). Do NOT render them as two separate floating panels.`,
      `- HUD TEXT SAFETY (MANDATORY): Always wrap the scenario/description text in a container with a sensible 'max-w' (e.g., max-w-[420px]) and use 'truncate' or 'line-clamp-2' to prevent extremely long descriptions from squeezing action buttons (Replay/Save) or breaking the layout alignment.`,
      `- INSIDE THE UNIFIED CONTAINER: keep the top row for title/actions (Replay/Save/Help), and place controls/metrics in collapsible sections (Accordion/Drawer/Tabs) within the same container.`,
      `- HUD BUDGET (MANDATORY): Do NOT create a large persistent "console/control panel" that occupies core viewport space. Any controls must stay lightweight and compact.`,
      `- PANEL BEHAVIOR (MANDATORY): If advanced controls are needed, they MUST be collapsible/drawer-style and DEFAULT COLLAPSED on first load.`,
      `- DEBUG UX RULE: Do NOT render developer debug logs/metrics as a permanent on-screen console. Debug info should be hidden behind an explicit "高级/调试" toggle and off by default.`,
      `- VISUAL TECHNIQUES — use at least 2 of these:`,
      `  • Particle systems (100-500 particles with physics: gravity, bounce, friction, trails)`,
      `  • Smooth gradient animations (radial/conic gradients, color cycling, aurora effects)`,
      `  • Generative art patterns (noise fields, fractals, L-systems, voronoi)`,
      `  • Physics simulations (springs, verlet integration, cloth, fluid)`,
      `  • Procedural textures (perlin noise, marble, wood grain, fire)`,
      `  • Glow/bloom post-processing (composite multiple canvas layers)`,
      `- ANIMATION: Use requestAnimationFrame for the core render loop at 60fps. Use GSAP or framer-motion for UI transitions only.`,
      `- COLOR: Bold, vibrant, high-saturation colors are ENCOURAGED. Neon glows, vivid gradients, and high-contrast palettes make visual toys pop. Use the theme.json palette as the base, but amplify it.`,
      `- INTERACTIVITY: Every user touch/mouse move should produce an IMMEDIATE, satisfying visual response (particles spawn, colors shift, patterns react). Latency must be < 16ms.`,
      `- AUTO-DEMO: On first load, start an eye-catching automated animation sequence that showcases the visual effect at its best for 5-8 seconds. Include a "Replay" button.`,
      `- EXPORT: Include a "Save Screenshot" button (canvas.toDataURL → download). Do NOT include "Copy Result" or "Share Preview" buttons as they don't apply to this digital toy.`,
    ];

    // Standard tool/utility prompt
    const standardPrompt = [
      `- CRITICAL AUTO-DEMO: On first load, the app MUST automatically start a high-impact "Auto-Demo" or "Hero Walkthrough" (using framer-motion for smooth transitions). This should showcase the core workflow autonomously to give the user an immediate "Wow" effect.`,
      `  - REPLAY BUTTON: You MUST include a distinct "Replay Demo" or "Watch Showcase" button in the UI to allow triggering this sequence manually.`,
      `  - VISUAL STYLE: Use local pulsating highlights and element scaling/glow effects to guide the user's eye. Do NOT use full-screen dimming masks or overlays that block the UI; the interface must remain crystal clear and visible throughout the demo.`,
      `- CRITICAL STYLE: You MUST provide 'tailwind.config.js' and 'postcss.config.js'. Use refined, modern UI styling (Subtle shadows, purposeful spacing, and clean typography). Avoid overused generic "AI-style" neon gradients or heavy glassmorphism unless it strictly fits the persona. All primary UI elements (buttons, highlights, focus rings) must use the generated theme variables.`,
      `- HEADER/CONTROL MERGE: Prefer a single unified top bar/card that combines scenario HUD + key controls. Avoid separate detached control cards unless absolutely necessary.`,
      `- LAYOUT GUARDRAIL: Avoid bulky dashboard-like sidebars or bottom consoles that squeeze the main experience. Keep utility panels compact/collapsible.`,
    ];

    // Fun-mode creative freedom (applies to all fun ideas, including non-effect/wildcard)
    const funCreativePrompt = [
      `- FUN MODE CREATIVE FREEDOM: Reduce unnecessary visual constraints and prioritize a bold, modern, experimental look while keeping accessibility and performance sane.`,
      `- COLOR FREEDOM: You may push saturation/contrast, use neon accents, duotone/complementary palettes, animated gradients, and color-mix/oklab. Keep text readable (WCAG-aware contrast for core text).`,
      `- EFFECT FREEDOM: Prefer expressive micro-interactions and visual effects (glow, blur, blend modes, grain/noise, chromatic shift, elastic transitions, motion trails). Avoid static/flat enterprise styling.`,
      `- LAYOUT FREEDOM: You may use asymmetric compositions, layered floating panels, bento cards, radial or split layouts. Do NOT over-constrain to conservative dashboards unless scenario explicitly needs it.`,
      `- MODERN POLISH: Add tasteful motion choreography (stagger, spring, parallax depth) and a memorable hero state on first paint.`,
      `- GUARDRAILS: Keep interactive controls usable on mobile; respect reduced-motion preference for heavy animation.`,
      `- FUN LAYOUT FOCUS: Prioritize the play surface/canvas. Keep control UI as compact floating chips, mini-toolbar, or slide-out panel (default hidden).`,
      `- NO UTILITY BLOAT: Do NOT implement "Copy Result" or "Share Preview" features. Focus exclusively on the creative interaction and visual export (Save PNG).`,
    ];

    // Game-specific additions
    const gamePrompt = [
      `- GAME FEEL: Juice every interaction — screen shake on impact, particle bursts on success, satisfying sound-like visual pulses. Make it FEEL good to play.`,
      `- GAME LOOP: Implement a clear game loop with score, progressive difficulty, and a "Game Over → Play Again" flow.`,
      `- LEADERBOARD: Store high scores in localStorage. Show a personal best display.`,
    ];

    // Common tail prompt
    const tailPrompt = [
      `- CRITICAL INTERACTION: Follow "Drag & Drop Safety" in DAILY_SPEC.md. Use 'framer-motion' for UI physics and transitions.`,
      `- Language: Use ${LANG} for ALL UI and content.`,
      `- No external APIs. Use a "SimulationEngine" for all data.`,
      `- PATH SAFETY CONTRACT (MANDATORY): All file operations must stay inside the current project root. NEVER read/write files with '../' paths or absolute paths.`,
      `- Ensure 'npm run build -- --base ./' works.` + (scenario ? `\n- CRITICAL: Your README.md MUST include a section '## Scenario' containing exactly the scenario text provided above.` : ''),
      `- BUILD CONTRACT (MANDATORY): You MUST output a valid standalone 'package.json' in the project root with scripts: "dev": "vite", "build": "vite build", "preview": "vite preview".`,
      `- PROJECT CONTRACT (MANDATORY): Include Vite-compatible project structure and required config files for Tailwind/PostCSS when Tailwind is used. Do NOT output monorepo/workspace-only package.json. Your 'vite.config.ts' MUST include 'base: "./"' to ensure assets load correctly in subfolders.` ,
      `- UI CONTRACT (MANDATORY): The main experience area must remain unobstructed. Do NOT output a permanently expanded debug/console panel as part of the default viewport.`,
      `- ERROR UX CONTRACT (MANDATORY): If rendering/runtime errors are surfaced in an error panel/fallback, it MUST include a clear '重试' button (retry in-app) and may additionally provide '刷新页面' as fallback.`,
      `- STRUCTURE CONTRACT (MANDATORY): HUD info and runtime controls should be integrated into one unified shell component, not split into separate floating HUD and console components.`,
      `- NUMERIC CONTRACT (MANDATORY): Always wrap canvas and SVG geometry values in 'Number.isFinite()' checks or ensure defaults (via short-circuiting). Avoid passing 'NaN', 'undefined', or 'null' to 'createRadialGradient', 'arc', or 'moveTo'. Handle missing coordinates in demo/simulation scripts by falling back to the previous known position.`,
      `- PERFORMANCE CONTRACT (MANDATORY): For canvas-based visual apps, AVOID using 'ctx.filter' inside the animation loop (extremely slow). Prefer batching drawing operations (e.g. group by color). Use 'fillRect' or 'strokeRect' instead of 'arc'/'beginPath' for high-count particles (>100) to maintain 60FPS.`,
      `- CANVAS COVERAGE CONTRACT (MANDATORY): Interactive content must not be visually confined to the left side. Ensure simulation coordinates are normalized/mapped to current viewport, and verify user/demo interactions produce visible changes in the right third of the canvas on desktop widths.`,
      `- VISUAL PULSE CONTRACT (MANDATORY): Static central elements (orbs, portals, glowing cores) MUST have a subtle 'breathing' or 'pulsing' animation using 'Math.sin(time)'. This prevents the visuals from looking "stiff" or "dead" when the user is idle. The pulse should affect scale, opacity, or gradient radii.`,
      `- SOUNDSCAPE CONTRACT (MANDATORY): Creative projects MUST include an elegant, low-volume "Ambient Soundscape" that matches the atmosphere.
        • IMPLEMENTATION: Use 'Web Audio API' (Oscillators/Gain/Filters) for procedural ambient loops OR small, high-quality public MP3 loops.
        • USER CONTROL: You MUST include a "Mute/Unmute" toggle in the HUD.
        • INTERACTION: Add subtle, high-quality interaction sounds (e.g., soft clicks, glass pings, or low-pass filtered noise) for buttons or key visual events.
        • AUTO-PLAY SAFETY: Start audio ONLY upon first user interaction (click/touch/move) to comply with browser policies. Show a "Click to Enter/Start Audio" overlay if necessary.`,
      `\nOutput instructions:`,
      `- Just output the code. No explanations.`,
      isVisualApp
        ? `- Include all necessary files (~6-10 files). Separate the render engine, particle system, and UI into distinct modules.`
        : `- Include all necessary files (~5-7 files maximum).`,
      `- MUST include a README.md file (does not count towards the file limit).`,
      `- Make sure the app is immediately usable with demo data.`,
      `CRITICAL: Do NOT include HUGE external assets, but 50-100 lines of mock JSON/Simulation logic is REQUIRED.`,
      isVisualApp
        ? `CRITICAL: Prioritize VISUAL IMPACT and smooth animation over feature count. A single breathtaking effect beats 5 mediocre features.`
        : `CRITICAL: If you need more space, prefer minimal working features over completeness.`,
    ];

    // Assemble final prompt by idea type
    let typeSpecific;
    if (ideaType === 'effect') {
      typeSpecific = visualPrompt;
    } else if (ideaType === 'game') {
      typeSpecific = [...visualPrompt, ...gamePrompt];
    } else {
      typeSpecific = standardPrompt;
    }

    const buildMsgFull = [
      `ROLE: Implementation Engineer. Focus on turning spec into production-ready code quickly and accurately.`,
      ...basePrompt,
      ...(isFunMode ? funCreativePrompt : []),
      ...typeSpecific,
      ...tailPrompt,
    ].filter(Boolean).join('\n');

    // Lightweight build prompt for better idle stability (default).
    // Full prompt is still available via DAILY_APP_LAB_BUILD_PROMPT_MODE=full
    const typeSpecificLite = ideaType === 'game'
      ? [
          `- Build a playable and visually appealing game core loop first, then polish.`,
          `- Keep one main canvas scene + one compact HUD panel.`,
          `- Must support replay + reset + local high score.`,
        ]
      : ideaType === 'effect'
        ? [
            `- Build one strong visual effect with stable 60fps-friendly canvas loop.`,
            `- Keep one main canvas scene + one compact HUD panel.`,
            `- Must support replay demo + save PNG.`,
          ]
        : [
            `- Build a compact, complete MVP flow with one primary interaction.`,
            `- Keep UI simple: single top shell + collapsible controls.`,
          ];

    const tailPromptLite = [
      `- Language: Use ${LANG} for ALL UI and content.`,
      `- No external APIs. Use local simulation/mock data only.`,
      `- PATH SAFETY CONTRACT: all edits must stay in current project root; never use '../' or absolute paths.`,
      `- Ensure 'npm run build -- --base ./' works.` + (scenario ? `\n- CRITICAL: Your README.md MUST include a section '## Scenario' containing exactly the scenario text provided above.` : ''),
      `- BUILD CONTRACT: package.json scripts must include dev/build/preview for Vite.`,
      `- PROJECT CONTRACT: include Vite + Tailwind/PostCSS configs; vite.config.ts MUST set base: './'.`,
      `- UI CONTRACT: do not render a permanently expanded debug console by default.`,
      `- ERROR UX CONTRACT: runtime error panel/fallback must include a visible '重试' button (in-app retry), with optional '刷新页面' fallback.`,
      `- NUMERIC CONTRACT: guard canvas geometry values from NaN/undefined.`,
      `- PERFORMANCE CONTRACT: avoid ctx.filter in animation loops; prefer batched fillRect/strokeRect for many particles.`,
      `- SOUNDSCAPE CONTRACT: include mute toggle and only resume audio after first user interaction.`,
      `\nOutput instructions:`,
      `- Just output the code. No explanations.`,
      `- Include required files only; keep file count compact and practical.`,
      `- MUST include README.md.`,
    ];

    const buildMsgLite = [
      `ROLE: Implementation Engineer. Deliver a reliable, buildable MVP first; keep implementation concise.`,
      ...basePrompt,
      ...(isFunMode ? [
        `- FUN MODE: prioritize playful visuals and interactions, but avoid over-engineering.`,
      ] : []),
      ...typeSpecificLite,
      ...tailPromptLite,
    ].filter(Boolean).join('\n');

    const buildMsg = BUILD_PROMPT_MODE === 'full' ? buildMsgFull : buildMsgLite;

    const specMsg = [
      `ROLE: Product Spec Architect. Your ONLY job is to produce a rigorous implementation plan before coding.`,
      `Write a file named STAGE_SPEC.md in the project root and overwrite it if it exists.`,
      `The file must include:`,
      `1) Scope/Goal summary`,
      `2) Component/file map (expected files and responsibilities)`,
      `3) State/event flow (especially draw/gesture -> render -> sound hooks)`,
      `4) Risk checklist and mitigations (autoplay policy, performance hotspots, mobile interaction)`,
      `5) Acceptance checklist aligned to DAILY_SPEC and SOUNDSCAPE CONTRACT`,
      `Rules:`,
      `- Do NOT create app code files in this stage.`,
      `- Use concise markdown and explicit bullets.`,
      `- Language: ${LANG}.`,
      scenario ? `- Must include the exact scenario text once: ${scenario}` : null,
    ].filter(Boolean).join('\n');

    const reviewMsg = [
      `ROLE: Principal Reviewer. Review and improve the generated project in-place.`,
      `Input material to review:`,
      `- Generated code in current folder`,
      `- STAGE_SPEC.md (if present)`,
      `Review checklist (must patch issues directly):`,
      `1) DAILY_SPEC compliance`,
      `2) SOUNDSCAPE CONTRACT compliance (mute toggle, safe resume on user gesture, subtle interaction SFX)`,
      `3) Unified HUD and compact controls`,
      `4) Animation smoothness and canvas safety checks (avoid NaN/undefined geometry)`,
      `4.1) Canvas coverage check: visual content must not be left-clustered; right-side interaction should visibly affect the scene (verify normalized coordinates, viewport mapping, DPR handling, and resize re-seeding when needed)`,
      `5) Build reliability and script completeness in package.json`,
      `6) If Playwright artifacts are present under runtime-review/, use screenshot/video to refine first-screen visual clarity`,
      `Output rules:`,
      `- Apply fixes directly to source files.`,
      `- Keep architecture consistent; avoid broad rewrites.`,
      `- Do not output explanations, only code edits.`,
    ].join('\n');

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

  await fs.appendFile(logFile, `Build prompt mode: ${BUILD_PROMPT_MODE === 'full' ? 'full' : 'lite'}\n`).catch(()=>{});
  await fs.appendFile(logFile, `Build stage timeout: ${BUILD_STAGE_TIMEOUT_MS}ms\n`).catch(()=>{});

  const modelArg = MODEL.includes('/') ? MODEL : `azure/${MODEL}`;

  // Run staged generation with role-specific prompts
  for (let i = 0; i < ENABLED_STAGES.length; i += 1) {
    const stage = ENABLED_STAGES[i];
    const sequence = i + 1;
    const stagePrompt = stage === 'spec' ? specMsg : stage === 'build' ? buildMsg : reviewMsg;
    const stageReadPaths = [specPath];
    if (stage !== 'spec') {
      const stageSpecPath = path.join(outDir, 'STAGE_SPEC.md');
      if (await exists(stageSpecPath)) stageReadPaths.push(stageSpecPath);
    }
    const stageReadArgs = stageReadPaths.flatMap((p) => ['--read', p]);

    const stageArtifactBase = {
      runId: RUN_ID,
      outId,
      ideaId,
      title,
      stage,
      sequence,
      role: stage === 'spec'
        ? 'Product Spec Architect'
        : stage === 'build'
          ? 'Implementation Engineer'
          : 'Principal Reviewer',
      mode: 'sequential',
      startedAt: new Date().toISOString(),
      input: {
        readFiles: stageReadPaths,
        promptSha256: sha256(stagePrompt),
        promptLength: stagePrompt.length,
      },
      params: {
        modelArg,
        lang: LANG,
      },
      status: 'running'
    };
    await writeStageArtifact({ outDir, stage, sequence, payload: stageArtifactBase });

    await eventLog.emit('build.stage.start', { runId: RUN_ID, ideaId, outId, title, stage });
    await writeBuildStatus('running', {
      title,
      outId,
      progress: stage === 'spec' ? 15 : stage === 'build' ? 35 : 55,
      stage: `stage:${stage}`
    });

    try {
      await run(AIDER, [
        '--model', modelArg,
        '--no-git',
        ...stageReadArgs,
        '--yes-always',
        '--no-auto-commits',
        '--no-suggest-shell-commands',
        '--no-attribute-author',
        '--no-attribute-committer',
        '--message', stagePrompt,
      ], {
        cwd: outDir,
        logFile,
        env: aiderEnv,
        timeoutMs: stage === 'build' ? BUILD_STAGE_TIMEOUT_MS : 0,
      });

      const cleaned = await cleanupLeakedRootFiles({ rootDir: ROOT, outDir, logFile });
      if (cleaned.length > 0) {
        await eventLog.emit('build.path_safety.cleaned', {
          runId: RUN_ID,
          ideaId,
          outId,
          title,
          stage,
          removedCount: cleaned.length,
          removed: cleaned,
        });
      }

      const stageOutput = {
        ...(stageArtifactBase),
        endedAt: new Date().toISOString(),
        status: 'success',
        output: stage === 'spec'
          ? {
              artifactType: 'spec-markdown',
              primaryFile: path.join(outDir, 'STAGE_SPEC.md'),
              exists: await exists(path.join(outDir, 'STAGE_SPEC.md')),
            }
          : {
              artifactType: 'code-mutation',
              workspace: outDir,
              note: 'Code updated in-place by stage role prompt.'
            }
      };
      await writeStageArtifact({ outDir, stage, sequence, payload: stageOutput });
      await eventLog.emit('build.stage.success', { runId: RUN_ID, ideaId, outId, title, stage });
    } catch (e) {
      const cleaned = await cleanupLeakedRootFiles({ rootDir: ROOT, outDir, logFile });
      if (cleaned.length > 0) {
        await eventLog.emit('build.path_safety.cleaned', {
          runId: RUN_ID,
          ideaId,
          outId,
          title,
          stage,
          removedCount: cleaned.length,
          removed: cleaned,
        });
      }
      const stageErr = String(e?.message || e);
      await fs.appendFile(logFile, `\nAIDER_STAGE_FAILED(${stage}): ${stageErr}\n`).catch(()=>{});
      const stageFailure = {
        ...(stageArtifactBase),
        endedAt: new Date().toISOString(),
        status: 'failed',
        error: {
          message: stageErr,
        }
      };
      await writeStageArtifact({ outDir, stage, sequence, payload: stageFailure });
      e.stage = stage;
      throw e;
    }
  }

  await writeBuildStatus('running', { title, outId, progress: 40, stage: 'installing' });
  // Only scaffold if there is no package.json (rare). This avoids masking Aider failures.
  await ensureViteProject(outDir, logFile);

  // Build inside outDir
  await writeBuildStatus('running', { title, outId, progress: 70, stage: 'building' });
  const stageSpecPath = path.join(outDir, 'STAGE_SPEC.md');
  const buildResult = await buildWithSelfHealOnce({
    outDir,
    logFile,
    modelArg,
    aiderEnv,
    specPath,
    stageSpecPath,
    title,
    scenario,
  });
  if (buildResult.repaired) {
    await eventLog.emit('build.repair.success', { runId: RUN_ID, ideaId, outId, title, stage: 'building' });
  }

  // Optional visual review with Playwright (screenshot + short video)
  await writeBuildStatus('running', { title, outId, progress: 82, stage: 'visual-review' });
  const visualReview = await runPlaywrightReview({ outDir, outId, logFile, eventLog, runId: RUN_ID, ideaId, title });
  await writeStageArtifact({
    outDir,
    stage: 'visual-review',
    sequence: ENABLED_STAGES.length + 1,
    payload: {
      runId: RUN_ID,
      outId,
      ideaId,
      title,
      stage: 'visual-review',
      sequence: ENABLED_STAGES.length + 1,
      mode: 'sequential',
      status: visualReview ? (visualReview.reviewPassed ? 'success' : 'failed') : 'skipped-or-failed',
      output: visualReview || null,
      params: {
        enabled: PLAYWRIGHT_REVIEW_ENABLED,
        video: PLAYWRIGHT_REVIEW_VIDEO_ENABLED,
        port: REVIEW_PORT,
      },
      endedAt: new Date().toISOString(),
    }
  });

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

