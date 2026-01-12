# Copilot Agent Builder

Build and maintain repo-scoped Copilot Chat custom agents from VS Code.

## Quickstart
- Install the extension and open the Copilot Agent Builder sidebar icon.
- Click **+ Create Agent Builder** to install/update `.github/agents/AGENT_BUILDER.agent.md`.
- (Optional) Click **Install Multi-Agent Builder** to add the orchestrated agent set (orchestrator + subagents).
- Open Copilot Chat, select the Agent Builder agent, and create/update/delete agents via `#tool:` calls.
- Agent files are stored in your repo under `.github/agents`, `.github/prompts`, `.github/instructions`.
- Tool catalog lives under `.github/agent-builder/tools.catalog.json`; evals under `.github/agent-builder/evals/`; results under `.github/agent-builder/results/`.

## Key Features
- Repo-scoped agent triplets: `.github/agents/*.agent.md`, `.github/prompts/*.prompt.md`, `.github/instructions/*.instructions.md`.
- CRUD via Agent Builder in Copilot Chat (no UI-driven creation); uses `#tool:agentBuilder.*` commands.
- Tool inventory helper (`agentBuilder.listAvailableTools`) for least-privilege tool selection.
- **Autonomous Mode** (`agentBuilder.runAutonomous`): one-shot tool discovery → selection → artifact generation (create/update/delete) with risk gates and dry-run support.
- **Evaluations** (`agentBuilder.runEval`): run eval definitions from `.github/agent-builder/evals/*.json`, score assertions against generated artifacts, and write results to `.github/agent-builder/results/`.
- Multi-agent orchestrator option (`AGENT_BUILDER_MULTI` with requirements-intake, tool-scout, workflow-designer, artifact-writer).
- Sidebar tree for discovery, open, reveal, and delete; keeps folders in sync.

## Using Create…
- View title toolbar shows only **Create…**, **Refresh**, and **More…**. Pick **Create…** to create Agent Builder, install Multi-Agent Builder, create a custom agent (triplet), create an evaluation, run all evals, open the last eval result, or export/import a tool catalog (when present).
- **More…** offers export/import catalog, open Agent Builder folder, ensure repo folders, reset template, and open README/Help.

## Right-click actions
- Custom agent parent nodes: open agent/prompt/instructions, regenerate via Autonomous, delete triplet.
- Child nodes (agent/prompt/instructions): open, reveal, regenerate via Autonomous, delete individual file.
- Template node: open/reset template, install Multi-Agent Builder.
- Evaluation node: open, run eval, delete; Results node: open/delete result.
- Section headers: quick actions for creating agents/evals, running all evals, installing/resetting templates, and refresh.

## Evaluations (Run / Results)
- Evaluations group surfaces `Run All`, `Create Eval`, and per-eval run/delete actions.
- Results group lists recent eval results; open/delete directly or use **Open Last Eval Result** from Create…/More….
- Welcome cards appear when no agents/evals exist with buttons to create them.

## Requirements
- VS Code `>= 1.106.0`.
- GitHub Copilot Chat enabled.

## Commands
- `Repo Agent Builder: Create Agent Builder` (`repoAgentBuilder.createAgentBuilder`)
- `Repo Agent Builder: Install Multi-Agent Builder` (`repoAgentBuilder.installMultiAgentBuilder`)
- `Repo Agent Builder: Refresh` (`repoAgentBuilder.refresh`)
- `Repo Agent Builder: Open Artifact` (`repoAgentBuilder.openFile`)
- `Repo Agent Builder: Delete Artifact` (`repoAgentBuilder.deleteArtifact`)
- `Repo Agent Builder: Reveal in Explorer` (`repoAgentBuilder.revealInExplorer`)
- `Repo Agent Builder: Create Empty Agent Triplet` (`repoAgentBuilder.createEmptyTriplet`)
- `Repo Agent Builder: Show Tool Diagnostics` (`repoAgentBuilder.showToolDiagnostics`)
- `Agent Builder: Run Autonomous` (`agentBuilder.runAutonomousCommand`)
- `Agent Builder: Run Eval` (`agentBuilder.runEvalCommand`)
- `Agent Builder: Run All Evals` (`agentBuilder.runAllEvalsCommand`)
- `Agent Builder: Open Last Eval Result` (`agentBuilder.openLastEvalResult`)
- `Agent Builder: Export Tool Catalog` (`repoAgentBuilder.exportToolCatalog`)
- Sidebar actions also expose Run Eval / Run All / Open Last Result from the Evaluations section.

## Language Model Tools (Copilot Chat)
All responses are JSON with `success`, `message`, and `details`.

| Tool ID | Purpose |
| --- | --- |
| `agentBuilder.ping` | Diagnostics: returns pong with timestamp, version, workspace folders. |
| `agentBuilder.listAvailableTools` | Lists available tools (built-in/extension/MCP/catalog) with id, name, description, source, tags (prefers live inventory, falls back to catalog + core tools). |
| `agentBuilder.listArtifacts` | Lists existing agent/prompt/instruction files. |
| `agentBuilder.createArtifacts` | Creates an agent triplet from provided payloads. |
| `agentBuilder.updateArtifacts` | Updates/creates an agent triplet from provided payloads. |
| `agentBuilder.deleteArtifacts` | Deletes the standard triplet for a slug. |
| `agentBuilder.exportToolCatalog` | Writes the current tool inventory to `.github/agent-builder/tools.catalog.json`. |
| `agentBuilder.runAutonomous` | One-shot tool discovery → selection → triplet generation (create/update/delete). Supports `dryRun` and risk gates; returns toolsets and generated artifacts. |
| `agentBuilder.runEval` | Runs an eval definition from `.github/agent-builder/evals/*.json`, executes `runAutonomous` in dry-run mode, evaluates assertions, and writes a scorecard to `.github/agent-builder/results/`. |

## Non-blocking tool discovery (fallback behavior)
- Always call `agentBuilder.listAvailableTools` once. If any tools are returned, proceed immediately.
- If the list is empty or the call fails, proceed with minimal defaults (repo file/search tools if present) and add warnings: `externalToolsNotDiscovered`, `toolInventoryPartial`, `catalogSuggested`.
- Missing external families (e.g., Databricks) must not block progress; proceed with file/search-only behavior, warn with `externalToolsNotDiscovered`, and suggest the optional repo tool catalog fallback.
- Catalog fallback: `.github/agent-builder/tools.catalog.json` is merged with live inventory when present. External tools (e.g., Databricks) can be listed there if the API cannot enumerate them.
- Only destructive operations may require confirmation (`needsUserConfirmation`); lack of tool inventory must not block execution.

## Notes
- Folders `.github/agents`, `.github/prompts`, `.github/instructions` are created as needed.
- Eval definitions live in `.github/agent-builder/evals/`; results are written to `.github/agent-builder/results/`.
- Tool catalog lives in `.github/agent-builder/tools.catalog.json`; if live enumeration is unavailable, populate this file with external tools.
- Deleting an agent removes its prompt and instruction; deleting a prompt/instruction only removes that file.
- Tool calls must use `#tool:<toolId>`; never run shell commands to invoke tools.
- Use **Install Multi-Agent Builder** to copy `AGENT_BUILDER_MULTI.agent.md` and subagents into `.github/agents/`; reload Copilot Chat/VS Code afterward.
- The tree shows a status line for tool inventory and catalog presence; missing external tools trigger warnings but never block execution.

## Screenshots
- (Screenshots coming soon)
