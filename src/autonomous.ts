import * as vscode from 'vscode';
import { generateTriplet } from './artifactGenerator';
import { selectToolsets } from './toolSelector';
import {
  AutonomousRequest,
  AutonomousResultDetails,
  GeneratedArtifact,
  ToolInfo
} from './types';

const DATABRICKS_PATTERNS = [/databricks/i, /unity catalog/i, /\buc\./i];

export interface AutonomousContext {
  workspace?: vscode.Uri;
  inventory: {
    tools: ToolInfo[];
    warnings: string[];
    tier: 'live' | 'catalog';
    catalog?: { used: boolean; path?: string; exists: boolean; error?: string };
    liveEnumeration?: { available: boolean; used: boolean; method?: string; error?: string; count?: number };
  };
  skipWrites?: boolean;
}

function dedupeStrings(list: string[]): string[] {
  return Array.from(new Set(list.filter(Boolean)));
}

function analyzeToolSignals(tools: ToolInfo[]): {
  warnings: string[];
  hasExternal: boolean;
  hasDatabricks: boolean;
  hasRepoTools: boolean;
} {
  const usable = tools ?? [];
  const hasExternal = usable.some(tool => tool.source !== 'repo' && tool.source !== 'agentBuilder');
  const hasRepoTools = usable.some(tool => tool.source === 'repo');
  const hasDatabricks = usable.some(tool => {
    const haystack = `${tool.id} ${tool.displayName ?? ''} ${tool.description ?? ''}`;
    return DATABRICKS_PATTERNS.some(rx => rx.test(haystack));
  });
  const warnings: string[] = [];
  if (!hasExternal || !hasDatabricks) {
    warnings.push('externalToolsNotDiscovered');
  }
  if (!hasExternal || !hasDatabricks || !hasRepoTools) {
    warnings.push('toolInventoryPartial');
  }
  return { warnings: dedupeStrings(warnings), hasExternal, hasDatabricks, hasRepoTools };
}

export async function runAutonomous(context: AutonomousContext & { request: AutonomousRequest }): Promise<AutonomousResultDetails> {
  const { request, inventory } = context;
  const warnings: string[] = [...(inventory.warnings ?? [])];
  const errors: string[] = [];

  const signals = analyzeToolSignals(inventory.tools);
  warnings.push(...signals.warnings);
  const liveCount = inventory.liveEnumeration?.count ?? 0;
  if (!inventory.liveEnumeration?.used || liveCount === 0) {
    warnings.push('catalogSuggested');
  }
  if (!inventory.catalog?.exists) {
    warnings.push('catalogSuggested');
  }
  if (!signals.hasDatabricks || !signals.hasExternal) {
    warnings.push('catalogSuggested');
  }

  if (!request || !Array.isArray(request.agents) || request.agents.length === 0) {
    const warningList = dedupeStrings(warnings);
    return {
      success: false,
      requestId: request?.requestId,
      operation: request?.operation ?? 'create',
      dryRun: !!request?.dryRun,
      needsUserConfirmation: false,
      selectedToolsets: {},
      generated: [],
      warnings: warningList,
      errors: ['Missing agents payload.']
    };
  }

  const selection = selectToolsets(
    request.agents.map(agent => ({ slug: agent.slug, intent: agent.intent })),
    inventory.tools,
    request.policy
  );
  warnings.push(...selection.warnings);

  if (selection.needsUserConfirmation && request.policy?.riskGates?.requireConfirmationForDestructive !== false) {
    const warningList = dedupeStrings(warnings);
    return {
      success: false,
      requestId: request.requestId,
      operation: request.operation,
      dryRun: !!request.dryRun,
      needsUserConfirmation: true,
      selectedToolsets: selection.toolsets,
      generated: [],
      warnings: warningList,
      errors: ['Destructive tools detected; confirmation required.']
    };
  }

  const generatedArtifacts: GeneratedArtifact[] = [];
  for (const agent of request.agents) {
    const triplet = generateTriplet(agent, selection.toolsets[agent.slug] ?? [], {
      operation: request.operation,
      dryRun: !!request.dryRun
    });
    generatedArtifacts.push(triplet.agent, triplet.prompt, triplet.instruction);
  }

  if (request.operation === 'delete') {
    // For delete, we do not generate content; statuses handled by caller.
    for (const artifact of generatedArtifacts) {
      artifact.content = request.dryRun ? artifact.content : undefined;
    }
  }

  const warningList = dedupeStrings(warnings);

  return {
    success: true,
    requestId: request.requestId,
    operation: request.operation,
    dryRun: !!request.dryRun,
    needsUserConfirmation: false,
    selectedToolsets: selection.toolsets,
    generated: generatedArtifacts,
    warnings: warningList,
    errors
  };
}
