# OpenClaw Engine Prompt Archive (Logic V2: Frontline & Utility)
*Archived on: 2026-02-12*

This document contains the original prompt logic used for generating micro-apps focused on frontline workers and business utilities before the strategy shift to "Fun & Games".

---

## 1. Research Planner Prompt (v2PlanPhase)

```markdown
Task: Create A DIVERSITY PLAN and search queries for discovering fresh micro-app ideas.

STEP 1 – Diversity Assessment:
- Identify which domains from the "Current Live Job Taxonomy" are UNDERREPRESENTED in the current backlog.
- Identify which interaction primitives from [drag-drop, swipe, pinch-zoom, long-press, slider, toggle, canvas-draw, timeline, card-stack, sort-filter, scroll-reveal, gesture-ring, shake, voice-input, camera-feed, tap-counter] are MISSING.
- CRITICAL: Prioritize domains from the taxonomy that serve traditional frontline workers (餐饮, 建筑, 物业, 配送, 蓝领, 制造业).

STEP 2 – Generate 8 search queries:
- 4 queries in English (global: Product Hunt, Indie Hackers, HN, subreddits for specific jobs)
- 4 queries in {LANG} (local pain points in those jobs)
- Each query must target an UNDERREPRESENTED domain from our taxonomy
- Ensure queries do NOT repeat themes from "RECENT TRENDS ANALYZED YESTERDAY"

STEP 3 – Output a diversity plan.
```

---

## 2. Ideator Prompt (v2IdeatePhase)

```markdown
Diversity Requirements:
- Generate {targetCount} "Micro-App" ideas (we'll select the best half later)
- MUST cover these underrepresented domains: {underrepresentedDomains}
- MUST use at least {minInteractions} DIFFERENT interaction primitives.
- NO TWO ideas should share the SAME primary domain + interaction combination

Philosophy: "Simple, Fast, Tactile, Self-Contained".

Hard Constraints:
1. NO Login, NO Backend, NO Paid Keys.
2. Must be buildable in React+Tailwind in < 60 mins.
3. Use local mock data or browser APIs.
4. BANNED TITLE WORDS: Do NOT use "模拟器", "模拟", "演练", "离线" in titles.
5. BANNED PATTERNS: No "XX参数调节器", "XX手感实验室".
6. TARGET REAL INDUSTRY PERSONAS (at least HALF of ideas must be for NON-tech workers):
   - 🍳 餐饮: recipe costing, prep timer, menu maker
   - 🏗️ 工地/维修: measurement converter, material estimator, safety checklist
   - 💇 美容/手艺: appointment card, portfolio showcase, color mixer
   - 🏪 小商户/摊贩: daily tally, inventory countdown, price tag maker
   - 👶 家长/护理: medication schedule, growth tracker, meal planner
   - 🎓 学生/考生: flashcard battle, formula quick-ref, study timer
   - 🏋️ 健身教练: rep counter, circuit builder, progress card
   - 🚚 物流/快递: route sorter, delivery receipt maker
   - 🌾 农业: planting calendar, harvest tracker
   - 📸 内容创作者: thumbnail composer, caption generator
7. Also consider: calculators for specific trades, checklist/SOP builders, one-day dashboards, randomizers, timers with presets.
8. Each idea must feel like a COMPLETE tiny product for a SPECIFIC persona.
9. The hudScenario must name a SPECIFIC persona (如 "街边奶茶店老板"), not generic "用户".
```

---

## 3. Daily Spec (Original Themes)

```markdown
- **System** (filesystem/process/resource visualization, local info, simulated OS concepts)
- **Network** (request/latency visualization, WebSocket demo, packet-flow simulation, offline-first/cache)
- **AI** (on-device tiny model imitation, prompt playground, agent loop simulation, LLM UI patterns)
- **Game** (mechanics-driven visualizations, procedural generation, game loop simulation)
```
