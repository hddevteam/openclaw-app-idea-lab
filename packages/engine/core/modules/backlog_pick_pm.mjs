
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import 'dotenv/config';
import { isTooSimilar } from './rag_dedupe.mjs';
import { writeJsonAtomic, readJsonSafe, withFileLock } from '../../../shared/atomic_fs.mjs';
import { normalizeIdeaList } from '../../../shared/json_contract.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.env.DAILY_APP_LAB_ROOT || path.resolve(HERE, '..', '..'));
const DATA = path.join(ROOT, 'runtime', 'data');
const BACKLOG = path.join(DATA, 'idea_backlog.json');
const QUEUE = path.join(DATA, 'idea_queue.json');
const RAG_INDEX = path.join(DATA, 'rag_projects_index.json');

const THRESH = Number(process.env.DAILY_APP_LAB_RAG_SIM_THRESHOLD || 0.72);
const ALLOW_FUN = String(process.env.DAILY_APP_LAB_ALLOW_FUN || '').toLowerCase() === '1';

function isFunIdeaCandidate(it) {
  if (!it || typeof it !== 'object') return false;
  if (String(it.generationMode || '').toLowerCase() === 'fun') return true;
  if (it.shortVideoPack && typeof it.shortVideoPack === 'object') return true;

  const tags = [
    ...(Array.isArray(it.keywords) ? it.keywords : []),
    ...(Array.isArray(it.tags) ? it.tags : []),
    ...(Array.isArray(it.categories) ? it.categories : []),
    String(it.ideaType || ''),
    String(it.motif || ''),
    String(it.mode || ''),
    String(it.style || ''),
    String(it.title || ''),
    String(it.hudScenario || it.scenario || it.desc || it.description || ''),
  ].join(' ').toLowerCase();

  return /(\bfun\b|趣味|好玩|娱乐|小游戏|游戏|特效|解压|创意|viral|meme|toy|visual)/.test(tags);
}

function pickCandidate(items) {
  // Prefer new/ready ideas; tolerate renamed schemas.
  const eligible = items.filter(it => {
    const st = (it.status || it.state || 'new').toLowerCase();
    return !['implemented','blocked','done','archived','filtered'].includes(st);
  });

  // Default: skip fun-category ideas unless explicitly allowed
  const filtered = ALLOW_FUN ? eligible : eligible.filter(it => !isFunIdeaCandidate(it));

  // Prioritize "implement-now" status
  const priority = filtered.find(it => (it.status || '').toLowerCase() === 'implement-now');
  if (priority) {
    console.log('backlog_pick_pm: found priority item (implement-now)');
    return priority;
  }

  // lowest failures first
  filtered.sort((a,b)=>(a.failures||0)-(b.failures||0));
  return filtered[0] || null;
}

async function main() {
  await withFileLock(BACKLOG, async () => {
    const j = normalizeIdeaList(await readJsonSafe(BACKLOG, { ideas: [] }));
    const items = j.ideas;
    const cand = pickCandidate(items);
    if (!cand) {
      console.log('backlog_pick_pm: none');
      return;
    }

    const query = [cand.title, cand.desc, cand.description, cand.scenario, cand.hudScenario].filter(Boolean).join(' ');
    const sim = await isTooSimilar({ query, indexPath: RAG_INDEX, threshold: THRESH });
    if (sim.tooSimilar) {
      cand.failures = (cand.failures || 0) + 1;
      cand.lastFailureAt = Date.now();
      cand.lastFailureReason = `rag_dedupe(${sim.method}) score=${sim.best?.score?.toFixed?.(3)}`;
      if ((cand.failures || 0) >= 3) {
        cand.status = 'blocked';
      }
      await writeJsonAtomic(BACKLOG, j);
      console.log('backlog_pick_pm: skipped (too similar)');
      return;
    }

    // Mark picked
    cand.pickedAt = Date.now();
    cand.status = cand.status === 'implement-now' ? 'implement-now' : 'picked';
    await writeJsonAtomic(BACKLOG, j);

    await writeJsonAtomic(QUEUE, { updatedAt: new Date().toISOString(), idea: cand });
    console.log('backlog_pick_pm: picked', cand.title || cand.name || '');
  });
}

main().catch((e)=>{ console.error(e); process.exit(1); });
