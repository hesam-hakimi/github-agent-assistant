import { AutonomousAgentInput, AutonomousRequirements, GeneratedArtifact } from './types';

const DEFAULT_WORKFLOW = ['Review the task context.', 'Plan the steps with available tools.', 'Execute and summarize results.'];
const DEFAULT_GUARDRAILS = ['Avoid destructive actions unless explicitly required.', 'Use least-privilege tools.', 'Ask for confirmation if instructions conflict.'];
const DEFAULT_OUTPUT_CONTRACT =
  'Provide a clear summary, actions taken, files touched, and next steps. Include any warnings or gaps.';

export interface GenerateOptions {
  operation: 'create' | 'update' | 'delete';
  dryRun?: boolean;
}

export interface TripletContent {
  agent: GeneratedArtifact;
  prompt: GeneratedArtifact;
  instruction: GeneratedArtifact;
}

export function generateTriplet(
  agentInput: AutonomousAgentInput,
  tools: string[],
  options: GenerateOptions
): TripletContent {
  const slug = agentInput.slug;
  const displayName = agentInput.displayName ?? humanizeSlug(slug);
  const description =
    agentInput.description ??
    agentInput.requirements?.purpose ??
    `Assist with ${agentInput.intent ?? 'repo tasks'} for this repository.`;

  const requirements: AutonomousRequirements = agentInput.requirements ?? {};
  const applyTo = requirements.applyTo ?? '**';
  const workflow = normalizeList(requirements.workflow, DEFAULT_WORKFLOW);
  const guardrails = normalizeList(requirements.guardrails, DEFAULT_GUARDRAILS);
  const outputContract = requirements.outputContract ?? DEFAULT_OUTPUT_CONTRACT;

  const agentFrontmatter = [
    '---',
    `name: ${escapeYaml(displayName)}`,
    `description: ${escapeYaml(description)}`,
    `tools:${formatYamlList(tools)}`,
    'target: vscode',
    'infer: true',
    '---'
  ].join('\n');

  const agentBody = [
    `# ${displayName}`,
    '',
    '## Purpose',
    formatBullets([requirements.purpose ?? description]),
    '',
    '## Workflow',
    formatBullets(workflow),
    '',
    '## Guardrails',
    formatBullets(guardrails),
    '',
    '## Output Contract',
    formatBullets([outputContract]),
    '',
    '## Questions I Will Ask',
    formatBullets(['Provide repo context or files to inspect.', 'Clarify priorities and success criteria.'])
  ].join('\n');

  const promptFrontmatter = [
    '---',
    `name: ${escapeYaml(displayName)} Prompt`,
    `description: Kick off ${escapeYaml(displayName)} tasks.`,
    `agent: "${slug}"`,
    '---'
  ].join('\n');

  const promptBody = [
    '# Prompt',
    'Use the confirmed workflow and toolset to complete the requested task.',
    'Summarize actions and results clearly.'
  ].join('\n');

  const instructionFrontmatter = ['---', `applyTo: "${applyTo}"`, '---'].join('\n');
  const instructionBody = [
    `# Instructions for ${displayName}`,
    '- Stay repo-scoped; avoid unrelated files.',
    '- Use only the confirmed tools.',
    '- Avoid destructive changes unless explicitly required.'
  ].join('\n');

  const agentContent = [agentFrontmatter, '', agentBody].join('\n');
  const promptContent = [promptFrontmatter, '', promptBody].join('\n');
  const instructionContent = [instructionFrontmatter, '', instructionBody].join('\n');

  const status: GeneratedArtifact['status'] = options.operation === 'delete' ? 'deleted' : 'generated';

  return {
    agent: {
      slug,
      type: 'agent',
      path: `.github/agents/${slug}.agent.md`,
      status,
      content: agentContent
    },
    prompt: {
      slug,
      type: 'prompt',
      path: `.github/prompts/${slug}.prompt.md`,
      status,
      content: promptContent
    },
    instruction: {
      slug,
      type: 'instruction',
      path: `.github/instructions/${slug}.instructions.md`,
      status,
      content: instructionContent
    }
  };
}

function formatYamlList(items: string[]): string {
  if (!items || items.length === 0) {
    return ' []';
  }
  return [''].concat(items.map(item => `  - ${escapeYaml(item)}`)).join('\n');
}

function formatBullets(items: string[]): string {
  return items.map(item => `- ${item}`).join('\n');
}

function normalizeList(list: string[] | undefined, fallback: string[]): string[] {
  const normalized = Array.isArray(list)
    ? list.map(item => item).filter(item => !!item && item.trim() !== '')
    : [];
  return normalized.length > 0 ? normalized : fallback;
}

function escapeYaml(value: string): string {
  if (value.includes(':') || value.includes('"') || value.includes("'")) {
    const escaped = value.replace(/"/g, '\\"');
    return `"${escaped}"`;
  }
  return value;
}

function humanizeSlug(slug: string): string {
  return slug
    .replace(/[-_]/g, ' ')
    .split(' ')
    .map(word => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}
