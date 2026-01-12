export type ArtifactType = 'agent' | 'prompt' | 'instruction';
export type ToolSource = 'built-in' | 'mcp' | 'extension' | 'catalog' | 'agentBuilder' | 'repo';

export interface ToolInfo {
  id: string;
  displayName: string | null;
  description: string | null;
  source: ToolSource;
  tags: string[];
}

export interface AutonomousRequirements {
  purpose?: string;
  workflow?: string[];
  guardrails?: string[];
  outputContract?: string;
  applyTo?: string;
}

export interface AutonomousAgentInput {
  slug: string;
  displayName?: string;
  description?: string;
  intent?: string;
  requirements?: AutonomousRequirements;
}

export interface AutonomousPolicy {
  mode?: 'autonomous' | 'assist';
  autoApproveLeastPrivilege?: boolean;
  riskGates?: {
    requireConfirmationForDestructive?: boolean;
    destructiveToolPatterns?: string[];
    mutationToolPatterns?: string[];
  };
}

export interface AutonomousRequest {
  requestId?: string;
  dryRun?: boolean;
  operation: 'create' | 'update' | 'delete';
  agents: AutonomousAgentInput[];
  policy?: AutonomousPolicy;
}

export interface GeneratedArtifact {
  path: string;
  status: 'created' | 'updated' | 'deleted' | 'skipped' | 'generated';
  content?: string;
  slug?: string;
  type?: ArtifactType;
}

export interface AutonomousResultDetails {
  success: boolean;
  requestId?: string;
  operation: 'create' | 'update' | 'delete';
  dryRun: boolean;
  needsUserConfirmation: boolean;
  selectedToolsets: Record<string, string[]>;
  generated: GeneratedArtifact[];
  warnings: string[];
  errors: string[];
}

export interface EvalAssertion {
  type: 'fileExists' | 'containsText' | 'frontmatterHas' | 'toolsetDoesNotInclude' | 'toolsetIncludes';
  path?: string;
  pattern?: string;
  key?: string;
  slug?: string;
}

export interface EvalDefinition {
  version: number;
  name: string;
  description?: string;
  input: Omit<AutonomousRequest, 'requestId'>;
  assertions: EvalAssertion[];
}

export interface AssertionResult {
  assertion: EvalAssertion;
  status: 'pass' | 'fail';
  details: string;
}

export interface EvalScorecard {
  success: boolean;
  evalName: string;
  timestamp: string;
  passed: number;
  failed: number;
  warnings: number;
  results: AssertionResult[];
}
