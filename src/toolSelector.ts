import type { ToolSource } from './types';

export type AgentIntent = 'developer' | 'unit-tester' | 'qa-tester' | string;

export interface ToolCandidate {
  id: string;
  description?: string | null;
  source?: ToolSource;
}

export interface RiskGatePolicy {
  requireConfirmationForDestructive?: boolean;
  destructiveToolPatterns?: string[];
  mutationToolPatterns?: string[];
}

export interface SelectionPolicy {
  mode?: 'autonomous' | 'assist';
  autoApproveLeastPrivilege?: boolean;
  riskGates?: RiskGatePolicy;
}

export interface AgentPlan {
  slug: string;
  intent?: AgentIntent;
}

export interface SelectionResult {
  toolsets: Record<string, string[]>;
  warnings: string[];
  destructiveHits: Record<string, string[]>;
  mutationHits: Record<string, string[]>;
  needsUserConfirmation: boolean;
}

const DEFAULT_RISK_GATES: Required<RiskGatePolicy> = {
  requireConfirmationForDestructive: true,
  destructiveToolPatterns: ['delete', 'remove', 'drop', 'terminate', 'destroy'],
  mutationToolPatterns: ['create', 'update', 'write', 'execute', 'run']
};

const REPO_READ_PATTERNS = [/^repo\.(read|list|search|stat)/i, /file|read/i];
const REPO_WRITE_PATTERNS = [/^repo\.(write|update|create|delete|apply)/i, /write|update/i];
const REPO_SEARCH_PATTERNS = [/search/i];
const TEST_TOOL_PATTERNS = [/test/, /jest/, /vitest/, /mocha/, /unit/];
const DB_INSPECT_PATTERNS = [/databricks\.(inspect|describe|status|logs?)/i, /uc\./i, /unity catalog/i];
const DB_SQL_PATTERNS = [/databricks.*sql/i, /\.sql/i];
const DB_MUTATION_PATTERNS = [/databricks\.(write|create|update|delete|execute|run)/i];

export function selectToolsets(
  agents: AgentPlan[],
  tools: ToolCandidate[],
  policy?: SelectionPolicy
): SelectionResult {
  const risk = {
    ...DEFAULT_RISK_GATES,
    ...(policy?.riskGates ?? {})
  };

  const toolIndex = normalizeTools(tools);
  const warnings: string[] = [];
  const destructiveHits: Record<string, string[]> = {};
  const mutationHits: Record<string, string[]> = {};

  const toolsets: Record<string, string[]> = {};

  for (const agent of agents) {
    const intent = (agent.intent ?? '').toLowerCase() as AgentIntent;
    const chosen = new Set<string>();

    addMatching(toolIndex, chosen, REPO_READ_PATTERNS);
    if (intent !== 'qa-tester') {
      addMatching(toolIndex, chosen, REPO_WRITE_PATTERNS);
    }
    addMatching(toolIndex, chosen, REPO_SEARCH_PATTERNS);

    if (intent === 'developer') {
      addMatching(toolIndex, chosen, DB_INSPECT_PATTERNS);
      addMatching(toolIndex, chosen, DB_SQL_PATTERNS);
      addMatching(toolIndex, chosen, DB_MUTATION_PATTERNS);
    } else if (intent === 'unit-tester') {
      addMatching(toolIndex, chosen, TEST_TOOL_PATTERNS);
      addMatching(toolIndex, chosen, DB_INSPECT_PATTERNS);
      addMatching(toolIndex, chosen, DB_SQL_PATTERNS);
    } else if (intent === 'qa-tester') {
      addMatching(toolIndex, chosen, DB_INSPECT_PATTERNS);
      addMatching(toolIndex, chosen, DB_SQL_PATTERNS);
      // intentionally avoid databricks mutation
    }

    if (chosen.size === 0) {
      warnings.push(`No tools selected for ${agent.slug}; only repo-local tools available?`);
    }

    const sorted = Array.from(chosen).sort((a, b) => a.localeCompare(b));
    toolsets[agent.slug] = sorted;

    const destructive = matchPatterns(sorted, risk.destructiveToolPatterns ?? []);
    if (destructive.length > 0) {
      destructiveHits[agent.slug] = destructive;
    }
    const mutation = matchPatterns(sorted, risk.mutationToolPatterns ?? []);
    if (mutation.length > 0) {
      mutationHits[agent.slug] = mutation;
    }
  }

  const needsUserConfirmation =
    risk.requireConfirmationForDestructive === true && Object.keys(destructiveHits).length > 0;

  return {
    toolsets,
    warnings: dedupe(warnings),
    destructiveHits,
    mutationHits,
    needsUserConfirmation
  };
}

function normalizeTools(tools: ToolCandidate[]): ToolCandidate[] {
  return tools
    .filter(t => t.id)
    .map(t => ({
      ...t,
      id: t.id.trim()
    }));
}

function addMatching(toolIndex: ToolCandidate[], chosen: Set<string>, patterns: RegExp[]): void {
  for (const tool of toolIndex) {
    if (patterns.some(rx => rx.test(tool.id) || rx.test(tool.description ?? ''))) {
      chosen.add(tool.id);
    }
  }
}

function matchPatterns(toolIds: string[], patterns: string[]): string[] {
  const regexes = patterns.map(p => new RegExp(p, 'i'));
  return toolIds.filter(id => regexes.some(rx => rx.test(id)));
}

function dedupe(list: string[]): string[] {
  return Array.from(new Set(list));
}
