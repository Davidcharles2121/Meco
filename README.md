# MECO: multi-agent symptom assessment assistant

Live app: `https://YOUR-APP-NAME.onrender.com` (replace after deploying) | Repo: `https://github.com/YOUR-USERNAME/meco` | Report: `report/main.pdf`

MECO helps a patient describe symptoms, explains possible conditions in calm plain language, suggests interim self-care, offers a second opinion on rarer conditions, and shows sample doctors with bookable times.
It is **information only, not a diagnosis**. Doctors and bookings are fictional.

## Architecture
A coordinator (`src/orchestrator.js`) runs: red-flag scan (tool) -> IntakeAgent -> knowledge retrieval (tool) -> **TriageAgent** -> **Assessor / SelfCareAgent / FollowUpAgent in parallel** -> Verifier + SafetyCritic revision loop (each issue is routed back to the agent that owns it) -> MatcherAgent (doctor search, availability) -> **DoctorRankAgent**. Pressing a condition runs the on-demand **ExplainerAgent** (`POST /api/explain`); "second opinion" runs the SecondOpinion agent over rarer conditions.
- Nine LLM agent roles (Intake, Triage, Assessor/Reviser, Second Opinion, SelfCare, FollowUp, SafetyCritic, DoctorRank, Explainer), each with a deterministic fallback, plus tools (red-flag scanner, knowledge base, verifier, doctor search, availability, booking).
- Stopping rules: approved, max 3 revisions, 14 LLM calls, 20 s deadline, emergency fast path, not-medical.
- Recovery rules: retry with backoff, timeout, circuit breaker, JSON re-ask, per-agent deterministic fallback, tool fallback.
- Every response includes a trace of handoffs, tool calls, critiques and revisions (UI: "Agent trace").
- Logs: `logs/runs-YYYY-MM-DD.jsonl`, sanitized (no raw patient text).

## Dependencies
Node.js 18+ (tested on 22). **No npm packages.** For the report: a LaTeX distribution with `IEEEtran`, `pgf/tikz`, `booktabs`, `listings`; Python 3 + matplotlib to redraw the figure.

## Setup
```bash
git clone https://github.com/YOUR-USERNAME/meco && cd meco
cp .env.example .env        # add GEMINI_API_KEY (or set LLM_PROVIDER=mock to run offline)
npm start                   # http://localhost:3000
```
## Tests and evaluation
```bash
npm test                    # 60 tests: normal, invalid input, API/tool failure, loop termination, agent routing
npm run eval                # simulated-LLM fault-injection study -> results/eval-results.{json,md}, report/generated/metrics.tex
npm run eval:live           # same cases on the real Gemini API (needs GEMINI_API_KEY) -> results/live-results.json
node scripts/capture-artifacts.js && python3 scripts/make_figures.py   # sample traces, test summary, figure
npm run report              # builds report/main.pdf
```
Stored artifacts: `results/test-results.txt`, `results/eval-results.*`, `results/sample-traces.json`, `results/logs/` (sanitized).

## Deploy (Render, free tier)
1. Push this folder to a new GitHub repo.
2. Render dashboard -> New -> Blueprint -> pick the repo (uses `render.yaml`).
3. Set `GEMINI_API_KEY` when prompted. Wait for the deploy; open the URL and check `/api/health` shows `"provider":"gemini"`.
4. Put the URL in this README and in `report/main.tex` (`\appurl`, `\repourl`), then `npm run report`.
Docker also works: `docker build -t meco . && docker run -p 3000:3000 --env-file .env meco`.

## Honest limitations
Evaluation numbers in `results/eval-results.*` use a *simulated* LLM with injected faults; they verify the architecture, not clinical accuracy or real Gemini behavior. Run `npm run eval:live` for real-model results. The red-flag rules and test cases were written by the same authors; the knowledge base (38 conditions) is not clinically reviewed.

## AI-use disclosure
Code, tests and the first draft of the report were produced with Claude (Anthropic); Gemini is used at runtime. Verify everything before submitting.
