# OpenClaw Lab Engine 🧠

The **Core Runtime** and generation factory for the OpenClaw App Idea Lab. This is the headless layer that handles research, project generation, and storage.

## 🏗 Role & Function

- **Engine Mode**: Provides the logic used by the [Idea Hub](../hub).
- **Research Module**: Uses Azure OpenAI and Brave Search to synthesize market trends into actionable app ideas.
- **Build Module**: Orchestrates `aider` to turn markdown specs into functional Vite/React codebases.
- **Data Repository**: The single source of truth for all `outputs/` and persistent `runtime/data/` (JSON).

## 🏗 Project Structure

- **`core/`**: The "brain" of the engine.
  - `generators/`: Logic for ideation and spec drafting.
  - `modules/`: Internal logic for backlog selection, status tracking, and metadata extraction.
- **`outputs/`**: The generated web applications.
- **`runtime/`**: Logs and JSON databases (`idea_backlog.json`, `rag_index.json`).

## ⚙️ Workflows

### 1. Research & Ideation
The engine scans for "Product Gaps" and "User Friction" to generate high-value ideas that would assist an agent like OpenClaw.

### 2. Autonomous Build
Once an idea is selected, the engine generates a technical spec and delegates the implementation to an AI coder (Aider).

### 2.1 Stage-Gated Generation (Spec → Build → Review)
Generation now supports multi-stage execution with explicit roles:

- **`spec` stage**: *Product Spec Architect* produces `STAGE_SPEC.md` (scope, file map, event flow, risks, acceptance checklist).
- **`build` stage**: *Implementation Engineer* generates the app according to `DAILY_SPEC.md` + `STAGE_SPEC.md`.
- **`review` stage**: *Principal Reviewer* performs in-place review and refactors for contract compliance and UX polish.

Execution model:

- Stages run in **strict sequence** (not parallel): `spec -> build -> review`.
- This guarantees later stages can review and refine outputs from earlier stages.

Stage artifacts (JSON):

- The engine writes structured artifacts to `outputs/<outId>/stage-artifacts/`.
- `00-pipeline.json`: pipeline metadata (stages, params, execution mode).
- `01-spec.json`, `02-build.json`, `03-review.json`: per-stage input/output/status.
- `04-visual-review.json`: optional Playwright screenshot/video review metadata.
- Every artifact includes `schemaVersion` (currently `1.0.0`) and `artifactType`.
- Artifacts are validated before write; invalid payloads fail fast to avoid silent contract drift.

Configure stages via env:

- `DAILY_APP_LAB_GENERATION_STAGES=spec,build,review` (default)
- You can also run subsets, e.g. `build,review`.

### 2.2 Visual Review with Playwright (Optional)
In review phase, you can enable browser-based visual checks:

- `DAILY_APP_LAB_PLAYWRIGHT_REVIEW=1` to auto-open preview, simulate interactions, and capture screenshot.
- `DAILY_APP_LAB_PLAYWRIGHT_VIDEO=1` to record short video during review.
- `DAILY_APP_LAB_PLAYWRIGHT_PORT=4173` to control preview port.

Artifacts are saved under each generated project's `runtime-review/` folder.

### 3. Spec Compliance (DAILY_SPEC)
All generated projects follow the `DAILY_SPEC.md` quality standard, ensuring:
- **Self-Healing**: Error boundaries and watchdogs.
- **Sim-Data**: High-fidelity mock data for immediate utility.
- **Agent-Ready**: Clean structures that an AI agent can easily interact with.

---
*The engine behind the experiments.*
