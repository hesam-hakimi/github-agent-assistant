import * as vscode from 'vscode';
import { runAutonomous } from './autonomous';
import { AssertionResult, EvalDefinition, EvalScorecard, ToolInfo } from './types';
import { evaluateAssertions } from './assertions';

export interface RunEvalOptions {
  workspace: vscode.Uri;
  evalName: string;
  evalDefinition: EvalDefinition;
  inventory: {
    tools: ToolInfo[];
    warnings: string[];
    tier: 'live' | 'catalog';
    catalog?: { used: boolean; path?: string; exists: boolean; error?: string };
    liveEnumeration?: { available: boolean; used: boolean; method?: string; error?: string; count?: number };
  };
}

export interface RunEvalResult {
  scorecard: EvalScorecard;
  resultPath: string;
}

export async function loadEvalDefinitions(workspace: vscode.Uri): Promise<EvalDefinition[]> {
  const evalsDir = vscode.Uri.joinPath(workspace, '.github', 'agent-builder', 'evals');
  const exists = await existsSafe(evalsDir);
  if (!exists) {
    return [];
  }
  const entries = await vscode.workspace.fs.readDirectory(evalsDir);
  const definitions: EvalDefinition[] = [];
  for (const [file, fileType] of entries) {
    if (fileType !== vscode.FileType.File || !file.endsWith('.json')) {
      continue;
    }
    const uri = vscode.Uri.joinPath(evalsDir, file);
    try {
      const raw = (await vscode.workspace.fs.readFile(uri)).toString();
      const parsed = JSON.parse(raw) as EvalDefinition;
      if (parsed?.version === 1 && parsed?.name && parsed?.input && Array.isArray(parsed?.assertions)) {
        definitions.push(parsed);
      }
    } catch {
      // ignore invalid definitions
    }
  }
  return definitions;
}

export async function runEval(options: RunEvalOptions): Promise<RunEvalResult> {
  const { workspace, evalDefinition, inventory } = options;
  const autonomousResult = await runAutonomous({
    workspace,
    request: {
      ...evalDefinition.input,
      requestId: `eval-${evalDefinition.name}`,
      dryRun: true
    },
    inventory,
    skipWrites: true
  });

  const artifactMap: Record<string, string> = {};
  for (const artifact of autonomousResult.generated) {
    if (artifact.content) {
      artifactMap[artifact.path] = artifact.content;
    }
  }

  const assertionContext = {
    artifacts: artifactMap,
    toolsets: autonomousResult.selectedToolsets
  };
  const { results, passed, failed, warnings } = evaluateAssertions(evalDefinition.assertions, assertionContext);

  const scorecard: EvalScorecard = {
    success: failed === 0,
    evalName: evalDefinition.name,
    timestamp: new Date().toISOString(),
    passed,
    failed,
    warnings,
    results
  };

  const resultPath = await writeScorecard(workspace, evalDefinition.name, scorecard);
  return { scorecard, resultPath };
}

async function writeScorecard(workspace: vscode.Uri, evalName: string, scorecard: EvalScorecard): Promise<string> {
  const resultsDir = vscode.Uri.joinPath(workspace, '.github', 'agent-builder', 'results');
  await vscode.workspace.fs.createDirectory(resultsDir);
  const safeTimestamp = scorecard.timestamp.replace(/[:.]/g, '-');
  const filename = `${evalName}.${safeTimestamp}.json`;
  const target = vscode.Uri.joinPath(resultsDir, filename);
  await vscode.workspace.fs.writeFile(target, Buffer.from(JSON.stringify(scorecard, null, 2), 'utf8'));
  return vscode.workspace.asRelativePath(target, false);
}

async function existsSafe(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}
