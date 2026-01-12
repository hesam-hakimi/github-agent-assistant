import * as path from 'path';
import * as vscode from 'vscode';
import { ArtifactType, AutonomousRequest, AutonomousResultDetails, ToolInfo, ToolSource } from './types';
import { parseFrontmatter } from './frontmatter';
import { runAutonomous } from './autonomous';
import { loadEvalDefinitions, runEval } from './evalRunner';
import { AgentIntent } from './toolSelector';

type ToolResponse = { success: boolean; message: string; details: Record<string, unknown> };

interface ArtifactInfo {
  type: ArtifactType;
  slug: string;
  path: string;
  frontmatter?: Record<string, unknown>;
}

interface ArtifactPayload {
  path: string;
  content: string;
}

interface TripletPayload {
  slug: string;
  agent: ArtifactPayload;
  prompt: ArtifactPayload;
  instruction: ArtifactPayload;
  overwrite?: boolean;
}

interface ToolMetadata {
  id?: string;
  displayName?: string;
  name?: string;
  description?: string;
  tags?: unknown;
  inputSchema?: unknown;
  parameters?: unknown;
  source?: unknown;
  provider?: unknown;
  extensionId?: unknown;
}

interface CatalogFile {
  version?: number;
  generatedAt?: string;
  tools?: Array<{
    id?: string;
    description?: string | null;
    source?: string;
    displayName?: string | null;
    name?: string | null;
  }>;
}

interface AgentGroup {
  slug: string;
  displayName?: string;
  agent?: ArtifactInfo;
  prompt?: ArtifactInfo;
  instruction?: ArtifactInfo;
}

interface RepoSnapshot {
  workspace?: vscode.Uri;
  artifacts: ArtifactInfo[];
  agentGroups: AgentGroup[];
  evals: Array<{ name: string; description?: string }>;
  results: Array<{ name: string; uri: vscode.Uri }>;
  inventory?: {
    tools: ToolInfo[];
    warnings: string[];
    catalogExists: boolean;
  };
}

const ARTIFACT_DEFS: Record<ArtifactType, { dir: string; extension: string }> = {
  agent: { dir: '.github/agents', extension: '.agent.md' },
  prompt: { dir: '.github/prompts', extension: '.prompt.md' },
  instruction: { dir: '.github/instructions', extension: '.instructions.md' }
};

const AGENT_BUILDER_FILENAME = 'AGENT_BUILDER.agent.md';
const TOOL_CATALOG_PATH = ['.github', 'agent-builder', 'tools.catalog.json'] as const;
const MULTI_AGENT_TEMPLATES = [
  'AGENT_BUILDER_MULTI.agent.md',
  'requirements-intake.agent.md',
  'tool-scout.agent.md',
  'workflow-designer.agent.md',
  'artifact-writer.agent.md'
];
const CORE_TOOLS: ToolInfo[] = [
  {
    id: 'agentBuilder.ping',
    displayName: 'agentBuilder.ping',
    description: 'Health check for Agent Builder tools.',
    source: 'agentBuilder',
    tags: []
  },
  {
    id: 'agentBuilder.listAvailableTools',
    displayName: 'agentBuilder.listAvailableTools',
    description: 'List available tools from the current Copilot session or catalog.',
    source: 'agentBuilder',
    tags: []
  },
  {
    id: 'agentBuilder.exportToolCatalog',
    displayName: 'agentBuilder.exportToolCatalog',
    description: 'Export the current tool inventory to .github/agent-builder/tools.catalog.json.',
    source: 'agentBuilder',
    tags: []
  },
  {
    id: 'agentBuilder.listArtifacts',
    displayName: 'agentBuilder.listArtifacts',
    description: 'List agent/prompt/instruction artifacts in the repo.',
    source: 'agentBuilder',
    tags: []
  },
  {
    id: 'agentBuilder.createArtifacts',
    displayName: 'agentBuilder.createArtifacts',
    description: 'Create agent/prompt/instruction artifacts.',
    source: 'agentBuilder',
    tags: []
  },
  {
    id: 'agentBuilder.updateArtifacts',
    displayName: 'agentBuilder.updateArtifacts',
    description: 'Update agent/prompt/instruction artifacts.',
    source: 'agentBuilder',
    tags: []
  },
  {
    id: 'agentBuilder.deleteArtifacts',
    displayName: 'agentBuilder.deleteArtifacts',
    description: 'Delete agent/prompt/instruction artifacts.',
    source: 'agentBuilder',
    tags: []
  }
];
const CORE_TOOL_IDS = CORE_TOOLS.map(tool => tool.id);
const DATABRICKS_PATTERNS = [/databricks/i, /unity catalog/i, /\buc\./i];
const TOOL_SOURCE_ORDER: ToolSource[] = ['agentBuilder', 'repo', 'built-in', 'extension', 'mcp', 'catalog'];
const TOOL_LOG_LIMIT = 50;
const VIEW_ID = 'repoAgentBuilderView';
const CTX_HAS_AGENTS = 'repoAgentBuilder.hasAgents';
const CTX_HAS_EVALS = 'repoAgentBuilder.hasEvals';
const CTX_HAS_RESULTS = 'repoAgentBuilder.hasResults';
const CTX_HAS_CATALOG = 'repoAgentBuilder.hasCatalog';
const CTX_TOOLS_DISCOVERED = 'repoAgentBuilder.toolsDiscovered';
const toolLogs: Array<{ id: string; timestamp: string; success: boolean; message: string }> = [];
let diagnosticsChannel: vscode.OutputChannel | undefined;
let extensionVersion = 'unknown';

class TreeNode extends vscode.TreeItem {
  constructor(
    label: string,
    collapsibleState: vscode.TreeItemCollapsibleState,
    public readonly kind:
      | 'section'
      | 'artifact'
      | 'template'
      | 'info'
      | 'eval'
      | 'agentGroup'
      | 'status'
      | 'result'
      | 'artifactChild',
    public readonly artifact?: ArtifactInfo,
    public readonly resourceUri?: vscode.Uri,
    public readonly data?: unknown
  ) {
    super(label, collapsibleState);
  }
}

class ArtifactTreeProvider implements vscode.TreeDataProvider<TreeNode> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<TreeNode | undefined | null | void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
  private snapshot?: RepoSnapshot;

  refresh(): void {
    this.snapshot = undefined;
    this._onDidChangeTreeData.fire();
    void this.applyContextFlags({ agentGroups: [], evals: [], results: [], artifacts: [] });
  }

  getTreeItem(element: TreeNode): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: TreeNode): Promise<TreeNode[]> {
    const snapshot = await this.loadSnapshot();

    if (!snapshot.workspace && !element) {
      return [this.buildInfoNode('Open a workspace to manage repo agents.')];
    }

    if (!element) {
      const nodes: TreeNode[] = [];
      if (snapshot.inventory) {
        nodes.push(this.buildStatusNode(snapshot.inventory));
      }
      nodes.push(this.buildSectionNode('Agent Builder', 'agentBuilder.section.agentBuilder'));
      nodes.push(this.buildSectionNode('Custom Agents', 'agentBuilder.section.customAgents'));
      nodes.push(this.buildSectionNode('Evaluations', 'agentBuilder.section.evals'));
      nodes.push(this.buildSectionNode('Results', 'agentBuilder.section.results'));
      return nodes;
    }

    if (element.kind === 'info' || element.kind === 'status') {
      return [];
    }

    if (element.kind === 'section') {
      const section = (element.data as { section?: string } | undefined)?.section;
      switch (section) {
        case 'agentBuilder':
          return snapshot.workspace ? [await this.buildTemplateNode(snapshot.workspace)] : [];
        case 'customAgents':
          if (snapshot.agentGroups.length === 0) {
            return [this.buildInfoNode('No custom agents found. Use Create… to add one.')];
          }
          return snapshot.agentGroups.map(group => this.buildAgentGroupNode(group));
        case 'evals':
          if (snapshot.evals.length === 0) {
            return [this.buildInfoNode('No evaluations found. Use Create… to add one.')];
          }
          return await this.buildEvalNodes(snapshot.workspace, snapshot.evals);
        case 'results':
          if (snapshot.results.length === 0) {
            return [this.buildInfoNode('No eval results yet.')];
          }
          return this.buildResultNodes(snapshot.results);
        default:
          return [];
      }
    }

    if (element.kind === 'agentGroup') {
      const group = element.data as AgentGroup;
      return this.buildAgentGroupChildren(group);
    }

    return [];
  }

  private async loadSnapshot(): Promise<RepoSnapshot> {
    if (this.snapshot) {
      return this.snapshot;
    }

    const workspace = getWorkspaceRoot();
    if (!workspace) {
      const empty: RepoSnapshot = { artifacts: [], agentGroups: [], evals: [], results: [] };
      await this.applyContextFlags(empty);
      this.snapshot = empty;
      return empty;
    }

    const artifacts = await discoverArtifacts(workspace);
    const agentGroups = buildAgentGroups(artifacts);
    const evalDefs = await loadEvalDefinitions(workspace);
    const results = await readEvalResults(workspace);
    let inventory: RepoSnapshot['inventory'];
    try {
      const inv = await buildToolInventory(workspace);
      inventory = {
        tools: inv.tools,
        warnings: inv.warnings,
        catalogExists: inv.catalog.exists
      };
      await vscode.commands.executeCommand('setContext', CTX_HAS_CATALOG, inv.catalog.exists);
      await vscode.commands.executeCommand('setContext', CTX_TOOLS_DISCOVERED, inv.tools.length);
    } catch {
      // ignore inventory errors; leave undefined
    }

    const snapshot: RepoSnapshot = { workspace, artifacts, agentGroups, evals: evalDefs, results, inventory };
    await this.applyContextFlags(snapshot);
    this.snapshot = snapshot;
    return snapshot;
  }

  private async applyContextFlags(snapshot: RepoSnapshot): Promise<void> {
    await vscode.commands.executeCommand('setContext', CTX_HAS_AGENTS, (snapshot.agentGroups?.length ?? 0) > 0);
    await vscode.commands.executeCommand('setContext', CTX_HAS_EVALS, (snapshot.evals?.length ?? 0) > 0);
    await vscode.commands.executeCommand('setContext', CTX_HAS_RESULTS, (snapshot.results?.length ?? 0) > 0);
    await vscode.commands.executeCommand(
      'setContext',
      CTX_HAS_CATALOG,
      snapshot.inventory?.catalogExists ?? false
    );
    await vscode.commands.executeCommand(
      'setContext',
      CTX_TOOLS_DISCOVERED,
      snapshot.inventory?.tools.length ?? 0
    );
  }

  private buildSectionNode(label: string, sectionId: string): TreeNode {
    const node = new TreeNode(label, vscode.TreeItemCollapsibleState.Expanded, 'section', undefined, undefined, {
      section: sectionId
    });
    node.contextValue = `agentBuilder.section.${sectionId}`;
    node.iconPath = new vscode.ThemeIcon('folder-library');
    node.tooltip = `${label}`;
    return node;
  }

  private buildInfoNode(message: string): TreeNode {
    const node = new TreeNode(message, vscode.TreeItemCollapsibleState.None, 'info');
    node.iconPath = new vscode.ThemeIcon('info');
    return node;
  }

  private buildStatusNode(inventory: NonNullable<RepoSnapshot['inventory']>): TreeNode {
    const label = `Status — Tools: ${inventory.tools.length}`;
    const node = new TreeNode(label, vscode.TreeItemCollapsibleState.None, 'status', undefined, undefined, inventory);
    node.contextValue = 'agentBuilder.status';
    const hasExternal = inventory.tools.some(tool => tool.source !== 'repo' && tool.source !== 'agentBuilder');
    const hasWarnings = inventory.warnings.length > 0 || !hasExternal;
    node.iconPath = new vscode.ThemeIcon(hasWarnings ? 'warning' : 'check');
    node.description = hasWarnings
      ? inventory.warnings.join('; ') || 'externalToolsNotDiscovered'
      : 'inventory ready';
    node.tooltip = `Tools discovered: ${inventory.tools.length}${
      inventory.catalogExists ? ' | catalog present' : ' | catalog missing'
    }`;
    return node;
  }

  private buildAgentGroupNode(group: AgentGroup): TreeNode {
    const missing: string[] = [];
    if (!group.prompt) missing.push('prompt');
    if (!group.instruction) missing.push('instructions');
    const missingLabel = missing.length > 0 ? ` (⚠️ ${missing.join(', ')} missing)` : '';
    const label = `${group.displayName ?? group.slug}${missingLabel}`;
    const node = new TreeNode(label, vscode.TreeItemCollapsibleState.Expanded, 'agentGroup', undefined, undefined, group);
    node.contextValue = 'agentBuilder.customAgent';
    node.iconPath = new vscode.ThemeIcon(missing.length ? 'warning' : 'account');
    node.tooltip = group.slug;
    return node;
  }

  private buildAgentGroupChildren(group: AgentGroup): TreeNode[] {
    return [
      this.buildArtifactChildNode(group, 'agent', group.agent),
      this.buildArtifactChildNode(group, 'prompt', group.prompt),
      this.buildArtifactChildNode(group, 'instruction', group.instruction)
    ];
  }

  private buildArtifactChildNode(group: AgentGroup, type: ArtifactType, artifact?: ArtifactInfo): TreeNode {
    const label = artifact
      ? `${type === 'instruction' ? 'Instructions' : type === 'prompt' ? 'Prompt' : 'Agent'}`
      : `${type === 'instruction' ? 'Instructions' : type === 'prompt' ? 'Prompt' : 'Agent'} (missing ⚠️)`;
    const node = new TreeNode(
      label,
      vscode.TreeItemCollapsibleState.None,
      'artifactChild',
      artifact,
      artifact ? vscode.Uri.file(artifact.path) : undefined,
      { group, type }
    );
    const contextSuffix =
      type === 'agent' ? 'agentFile' : type === 'prompt' ? 'promptFile' : 'instructionsFile';
    node.contextValue = `agentBuilder.customAgent.${contextSuffix}`;
    node.iconPath = this.getIconForType(type, !artifact);
    node.tooltip = artifact ? artifact.path : `Missing ${type} for ${group.slug}`;
    if (artifact) {
      node.command = {
        command: 'repoAgentBuilder.openFile',
        title: 'Open',
        arguments: [node]
      };
    }
    return node;
  }

  private async buildTemplateNode(workspace: vscode.Uri): Promise<TreeNode> {
    const templateUri = vscode.Uri.joinPath(workspace, ARTIFACT_DEFS.agent.dir, AGENT_BUILDER_FILENAME);
    const exists = await fileExists(templateUri);
    const label = exists ? AGENT_BUILDER_FILENAME : `${AGENT_BUILDER_FILENAME} (not created ⚠️)`;
    const node = new TreeNode(label, vscode.TreeItemCollapsibleState.None, 'template', undefined, exists ? templateUri : undefined);
    node.contextValue = 'agentBuilder.template';
    node.iconPath = new vscode.ThemeIcon('symbol-template');
    node.command = exists
      ? {
          command: 'repoAgentBuilder.openFile',
          title: 'Open Agent Builder',
          arguments: [node]
        }
      : undefined;
    node.tooltip = exists
      ? vscode.workspace.asRelativePath(templateUri, false)
      : 'Click + to create the Agent Builder template';
    return node;
  }

  private async buildEvalNodes(
    workspace: vscode.Uri | undefined,
    evals: Array<{ name: string; description?: string }>
  ): Promise<TreeNode[]> {
    if (!workspace) {
      return [this.buildInfoNode('Open a workspace to view evaluations.')];
    }
    return evals
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(def => {
        const uri = vscode.Uri.joinPath(workspace, '.github', 'agent-builder', 'evals', `${def.name}.json`);
        const node = new TreeNode(def.name, vscode.TreeItemCollapsibleState.None, 'eval', undefined, uri, def);
        node.contextValue = 'agentBuilder.eval';
        node.description = 'eval';
        node.iconPath = new vscode.ThemeIcon('beaker');
        node.command = {
          command: 'repoAgentBuilder.openEval',
          title: 'Open Eval',
          arguments: [node]
        };
        node.tooltip = def.description ?? def.name;
        return node;
      });
  }

  private buildResultNodes(results: Array<{ name: string; uri: vscode.Uri }>): TreeNode[] {
    return results
      .sort((a, b) => b.name.localeCompare(a.name))
      .map(result => {
        const node = new TreeNode(result.name, vscode.TreeItemCollapsibleState.None, 'result', undefined, result.uri, result);
        node.contextValue = 'agentBuilder.evalResult';
        node.iconPath = new vscode.ThemeIcon('output');
        node.command = {
          command: 'repoAgentBuilder.openResult',
          title: 'Open Result',
          arguments: [node]
        };
        node.tooltip = result.uri.fsPath;
        return node;
      });
  }

  private getIconForType(type: ArtifactType, missing?: boolean): vscode.ThemeIcon {
    if (missing) {
      return new vscode.ThemeIcon('warning');
    }
    if (type === 'agent') {
      return new vscode.ThemeIcon('account');
    }
    if (type === 'prompt') {
      return new vscode.ThemeIcon('comment-discussion');
    }
    return new vscode.ThemeIcon('note');
  }
}

export function activate(context: vscode.ExtensionContext): void {
  extensionVersion = (context.extension.packageJSON?.version as string | undefined) ?? 'unknown';
  diagnosticsChannel = vscode.window.createOutputChannel('Repo Agent Builder');

  const treeDataProvider = new ArtifactTreeProvider();
  vscode.window.createTreeView('repoAgentBuilderView', { treeDataProvider });

  context.subscriptions.push(
    vscode.commands.registerCommand('agentBuilder.createMenu', () => showCreateMenu(context)),
    vscode.commands.registerCommand('agentBuilder.moreMenu', () => showMoreMenu(context)),
    vscode.commands.registerCommand('repoAgentBuilder.refresh', () => treeDataProvider.refresh()),
    vscode.commands.registerCommand('repoAgentBuilder.createAgentBuilder', () =>
      createAgentBuilderTemplate(context, treeDataProvider)
    ),
    vscode.commands.registerCommand('repoAgentBuilder.installMultiAgentBuilder', () =>
      installMultiAgentBuilder(context, treeDataProvider)
    ),
    vscode.commands.registerCommand('repoAgentBuilder.resetTemplate', () =>
      resetTemplateCommand(context, treeDataProvider)
    ),
    vscode.commands.registerCommand('repoAgentBuilder.createEmptyTriplet', () =>
      createEmptyTriplet(context, treeDataProvider)
    ),
    vscode.commands.registerCommand('repoAgentBuilder.ensureRepoStructure', () => ensureRepoStructureCommand()),
    vscode.commands.registerCommand('repoAgentBuilder.createEval', () => createEvalCommand(context)),
    vscode.commands.registerCommand('repoAgentBuilder.openFile', (node: TreeNode) => openArtifact(node)),
    vscode.commands.registerCommand('repoAgentBuilder.openAgentFromGroup', (node: TreeNode) =>
      openGroupArtifact(node, 'agent')
    ),
    vscode.commands.registerCommand('repoAgentBuilder.openPromptFromGroup', (node: TreeNode) =>
      openGroupArtifact(node, 'prompt')
    ),
    vscode.commands.registerCommand('repoAgentBuilder.openInstructionsFromGroup', (node: TreeNode) =>
      openGroupArtifact(node, 'instruction')
    ),
    vscode.commands.registerCommand('repoAgentBuilder.revealInExplorer', (node: TreeNode) => reveal(node)),
    vscode.commands.registerCommand('repoAgentBuilder.deleteArtifact', (node: TreeNode) =>
      deleteArtifactCommand(node, treeDataProvider)
    ),
    vscode.commands.registerCommand('repoAgentBuilder.showToolDiagnostics', () => showToolDiagnostics()),
    vscode.commands.registerCommand('repoAgentBuilder.openEval', (node: TreeNode) => openEval(node)),
    vscode.commands.registerCommand('repoAgentBuilder.deleteEval', (node: TreeNode) =>
      deleteEvalCommand(node, treeDataProvider)
    ),
    vscode.commands.registerCommand('repoAgentBuilder.openResult', (node: TreeNode) => openResult(node)),
    vscode.commands.registerCommand('repoAgentBuilder.deleteResult', (node: TreeNode) =>
      deleteResult(node, treeDataProvider)
    ),
    vscode.commands.registerCommand('agentBuilder.runAutonomousCommand', input => runAutonomousPaletteCommand(input)),
    vscode.commands.registerCommand('agentBuilder.runEvalCommand', input => runEvalPaletteCommand(input)),
    vscode.commands.registerCommand('agentBuilder.runAllEvalsCommand', () => runAllEvalsPaletteCommand()),
    vscode.commands.registerCommand('agentBuilder.openLastEvalResult', () => openLastEvalResult()),
    vscode.commands.registerCommand('agentBuilder.runAutonomous', input => runAutonomousToolCommand(input)),
    vscode.commands.registerCommand('agentBuilder.runEval', input => runEvalToolCommand(input)),
    vscode.commands.registerCommand('repoAgentBuilder.exportToolCatalog', () => exportToolCatalogPaletteCommand()),
    vscode.commands.registerCommand('repoAgentBuilder.importToolCatalog', () => importToolCatalogCommand()),
    vscode.commands.registerCommand('repoAgentBuilder.openAgentBuilderFolder', () => openAgentBuilderFolder()),
    vscode.commands.registerCommand('repoAgentBuilder.openReadme', () => openReadmeCommand(context)),
    vscode.commands.registerCommand('agentBuilder.listArtifacts', input => listArtifactsCommand(input)),
    vscode.commands.registerCommand('agentBuilder.createArtifacts', input => createArtifactsCommand(input)),
    vscode.commands.registerCommand('agentBuilder.updateArtifacts', input => updateArtifactsCommand(input)),
    vscode.commands.registerCommand('agentBuilder.deleteArtifacts', input => deleteArtifactsCommand(input)),
    vscode.commands.registerCommand('agentBuilder.listAvailableTools', input => listAvailableToolsCommand(input)),
    vscode.commands.registerCommand('agentBuilder.exportToolCatalog', input => exportToolCatalogCommand(input)),
    vscode.commands.registerCommand('agentBuilder.ping', input => pingCommand(input)),
    vscode.commands.registerCommand('agentBuilder.diagnostics', input => diagnosticsCommand(input))
  );
}

export function deactivate(): void {
  // no-op
}

function getWorkspaceRoot(): vscode.Uri | undefined {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return undefined;
  }
  return folders[0].uri;
}

async function discoverArtifacts(root: vscode.Uri): Promise<ArtifactInfo[]> {
  const artifacts: ArtifactInfo[] = [];
  for (const [type, def] of Object.entries(ARTIFACT_DEFS) as Array<[ArtifactType, { dir: string; extension: string }]>) {
    const dirUri = vscode.Uri.joinPath(root, def.dir);
    const entries = await readDirectorySafe(dirUri);
    for (const [file, fileType] of entries) {
      if (fileType !== vscode.FileType.File || !file.endsWith(def.extension)) {
        continue;
      }
      const slug = file.slice(0, -def.extension.length);
      const fileUri = vscode.Uri.joinPath(dirUri, file);
      const content = await readFileSafe(fileUri);
      const frontmatter = parseFrontmatter(content);
      artifacts.push({
        type,
        slug,
        path: fileUri.fsPath,
        frontmatter
      });
    }
  }
  return artifacts.sort((a, b) => a.slug.localeCompare(b.slug));
}

function buildAgentGroups(artifacts: ArtifactInfo[]): AgentGroup[] {
  const map = new Map<string, AgentGroup>();
  for (const artifact of artifacts) {
    const group = map.get(artifact.slug) ?? { slug: artifact.slug };
    map.set(artifact.slug, group);
    if (artifact.type === 'agent') {
      group.agent = artifact;
      const name = artifact.frontmatter?.name;
      if (typeof name === 'string' && name.trim()) {
        group.displayName = name.trim();
      }
    } else if (artifact.type === 'prompt') {
      group.prompt = artifact;
    } else if (artifact.type === 'instruction') {
      group.instruction = artifact;
    }
  }
  return Array.from(map.values()).sort((a, b) => a.slug.localeCompare(b.slug));
}

async function createAgentBuilderTemplate(
  context: vscode.ExtensionContext,
  treeProvider: ArtifactTreeProvider
): Promise<void> {
  const workspace = await selectWorkspaceFolder();
  if (!workspace) {
    void vscode.window.showErrorMessage('Open a workspace to create the Agent Builder template.');
    return;
  }

  await ensureAllDirectories(workspace);
  const targetUri = vscode.Uri.joinPath(workspace, ARTIFACT_DEFS.agent.dir, AGENT_BUILDER_FILENAME);
  const templateUri = vscode.Uri.joinPath(context.extensionUri, 'resources', 'templates', AGENT_BUILDER_FILENAME);
  const templateContent = await readFileSafe(templateUri);
  const existed = await fileExists(targetUri);
  await vscode.workspace.fs.writeFile(targetUri, Buffer.from(templateContent, 'utf8'));
  treeProvider.refresh();
  const action = await vscode.window.showInformationMessage(
    existed
      ? 'Agent Builder template updated. Reload Copilot Chat to pick up changes.'
      : 'Agent Builder template created. Reload Copilot Chat to pick up changes.',
    'Reload Window'
  );
  if (action === 'Reload Window') {
    void vscode.commands.executeCommand('workbench.action.reloadWindow');
  }
}

async function installMultiAgentBuilder(
  context: vscode.ExtensionContext,
  treeProvider: ArtifactTreeProvider
): Promise<void> {
  const workspace = await selectWorkspaceFolder();
  if (!workspace) {
    void vscode.window.showErrorMessage('Open a workspace to install the Multi-Agent Builder.');
    return;
  }
  await ensureAllDirectories(workspace);
  const templatesDir = vscode.Uri.joinPath(context.extensionUri, 'resources', 'templates');
  for (const file of MULTI_AGENT_TEMPLATES) {
    const source = vscode.Uri.joinPath(templatesDir, file);
    const target = vscode.Uri.joinPath(workspace, ARTIFACT_DEFS.agent.dir, file);
    const content = await readFileSafe(source);
    await vscode.workspace.fs.writeFile(target, Buffer.from(content, 'utf8'));
  }
  treeProvider.refresh();
  const action = await vscode.window.showInformationMessage(
    'Multi-Agent Builder installed. Reload Copilot Chat or reload VS Code to pick up new agents.',
    'Reload Window'
  );
  if (action === 'Reload Window') {
    void vscode.commands.executeCommand('workbench.action.reloadWindow');
  }
}

async function createEmptyTriplet(
  context: vscode.ExtensionContext,
  treeProvider: ArtifactTreeProvider
): Promise<void> {
  const workspace = await selectWorkspaceFolder();
  if (!workspace) {
    void vscode.window.showErrorMessage('Open a workspace to work with Agent Builder.');
    return;
  }
  await ensureAllDirectories(workspace);
  const targetUri = vscode.Uri.joinPath(workspace, ARTIFACT_DEFS.agent.dir, AGENT_BUILDER_FILENAME);
  const exists = await fileExists(targetUri);
  if (!exists) {
    const templateUri = vscode.Uri.joinPath(context.extensionUri, 'resources', 'templates', AGENT_BUILDER_FILENAME);
    const templateContent = await readFileSafe(templateUri);
    await vscode.workspace.fs.writeFile(targetUri, Buffer.from(templateContent, 'utf8'));
    treeProvider.refresh();
  }
  void vscode.window.showInformationMessage(
    'Agent creation is chat-only. Use Copilot Chat with Agent Builder and #tool:agentBuilder.* tools to create agents.'
  );
  await vscode.window.showTextDocument(targetUri);
}

async function openArtifact(node: TreeNode): Promise<void> {
  if (!node || (!node.resourceUri && !node.artifact?.path)) {
    return;
  }
  const uri = node.resourceUri ?? vscode.Uri.file(node.artifact?.path ?? '');
  await vscode.window.showTextDocument(uri);
}

async function reveal(node: TreeNode): Promise<void> {
  if (!node || (!node.resourceUri && !node.artifact?.path)) {
    return;
  }
  const uri = node.resourceUri ?? vscode.Uri.file(node.artifact?.path ?? '');
  await vscode.commands.executeCommand('revealFileInOS', uri);
}

async function openEval(node: TreeNode): Promise<void> {
  const workspace = getWorkspaceRoot();
  if (!workspace) {
    void vscode.window.showErrorMessage('Open a workspace to view evals.');
    return;
  }
  if (!node) {
    return;
  }
  const evalName = (node.data as { name?: string }).name;
  const evalUri =
    node.resourceUri ??
    (evalName
      ? vscode.Uri.joinPath(workspace, '.github', 'agent-builder', 'evals', `${evalName}.json`)
      : undefined);
  if (!evalUri) {
    return;
  }
  if (!(await fileExists(evalUri))) {
    void vscode.window.showWarningMessage(`Eval file not found: ${evalName ?? ''}`);
    return;
  }
  await vscode.window.showTextDocument(evalUri);
}

async function deleteArtifactCommand(node: TreeNode, treeProvider: ArtifactTreeProvider): Promise<void> {
  const groupSlug = node.kind === 'agentGroup' ? (node.data as AgentGroup | undefined)?.slug : undefined;
  if (!node.artifact && !groupSlug) {
    return;
  }
  const workspace = getWorkspaceRoot();
  if (!workspace) {
    void vscode.window.showErrorMessage('Open a workspace to delete artifacts.');
    return;
  }

  const slug = groupSlug ?? node.artifact?.slug;
  if (!slug) {
    return;
  }
  const isTriplet = node.kind === 'agentGroup' || node.artifact?.type === 'agent';
  const targetType = node.artifact?.type ?? 'artifact';
  const confirm = await vscode.window.showWarningMessage(
    isTriplet
      ? `Delete agent "${slug}" and its prompt/instruction files?`
      : `Delete ${targetType} "${slug}"?`,
    { modal: true },
    'Delete'
  );
  if (confirm !== 'Delete') {
    return;
  }

  if (isTriplet) {
    const paths = buildStandardPaths(workspace, slug);
    await Promise.all(
      Object.values(paths).map(async uri => {
        if (await fileExists(uri)) {
          await vscode.workspace.fs.delete(uri);
        }
      })
    );
  } else if (node.artifact) {
    const def = ARTIFACT_DEFS[node.artifact.type];
    const uri = vscode.Uri.joinPath(workspace, def.dir, `${slug}${def.extension}`);
    if (await fileExists(uri)) {
      await vscode.workspace.fs.delete(uri);
    }
  }

  treeProvider.refresh();
  void vscode.window.showInformationMessage(
    `Deleted ${isTriplet ? 'agent triplet' : targetType} "${slug}".`
  );
}

async function exportToolCatalogPaletteCommand(): Promise<void> {
  const result = await exportToolCatalogCommand(undefined);
  if (!result.success) {
    const errorDetail = (result.details as { error?: string }).error ?? 'Unknown error';
    void vscode.window.showErrorMessage(`Failed to export tool catalog: ${errorDetail}`);
    return;
  }
  const catalogPath = (result.details as { catalogPath?: string }).catalogPath ?? 'tool catalog';
  const catalogUri = (result.details as { catalogUri?: string }).catalogUri;
  const action = await vscode.window.showInformationMessage(
    `Tool catalog exported to ${catalogPath}.`,
    'Open Catalog'
  );
  if (action === 'Open Catalog' && catalogUri) {
    await vscode.window.showTextDocument(vscode.Uri.file(catalogUri));
  }
}

async function listArtifactsCommand(_input: unknown): Promise<ToolResponse> {
  const workspace = getWorkspaceRoot();
  if (!workspace) {
    const result = createResponse(false, {
      error: 'No workspace is open.'
    });
    logToolInvocation('agentBuilder.listArtifacts', false, result.message);
    return result;
  }
  try {
    const artifacts = await discoverArtifacts(workspace);
    const result = createResponse(true, { artifacts });
    logToolInvocation('agentBuilder.listArtifacts', true, result.message);
    return result;
  } catch (error: unknown) {
    const result = createResponse(false, getErrorDetails(error));
    logToolInvocation('agentBuilder.listArtifacts', false, result.message);
    return result;
  }
}

async function createArtifactsCommand(input: unknown): Promise<ToolResponse> {
  const workspace = getWorkspaceRoot();
  if (!workspace) {
    const result = createResponse(false, { error: 'No workspace is open.' });
    logToolInvocation('agentBuilder.createArtifacts', false, result.message);
    return result;
  }

  const payload = input as TripletPayload;
  const validation = validateTripletPayload(payload);
  if (validation) {
    logToolInvocation('agentBuilder.createArtifacts', false, validation.message);
    return validation;
  }

  try {
    await ensureAllDirectories(workspace);
    const { agent, prompt, instruction } = normalizePaths(workspace, payload);
    const existing = await Promise.all(
      [agent, prompt, instruction].map(async uri => ({ uri, exists: await fileExists(uri) }))
    );
    const already = existing.filter(e => e.exists);
    if (already.length > 0 && !payload.overwrite) {
      const details = {
        error: `Artifacts already exist for slug "${payload.slug}". Set overwrite:true to replace.`,
        existing: already.map(a => toRelative(workspace, a.uri))
      };
      const result = createResponse(false, details);
      logToolInvocation('agentBuilder.createArtifacts', false, result.message);
      return result;
    }

    await vscode.workspace.fs.writeFile(agent, Buffer.from(payload.agent.content, 'utf8'));
    await vscode.workspace.fs.writeFile(prompt, Buffer.from(payload.prompt.content, 'utf8'));
    await vscode.workspace.fs.writeFile(instruction, Buffer.from(payload.instruction.content, 'utf8'));
    const result = createResponse(true, {
      paths: [agent, prompt, instruction].map(uri => toRelative(workspace, uri))
    });
    logToolInvocation('agentBuilder.createArtifacts', true, result.message);
    return result;
  } catch (error: unknown) {
    const result = createResponse(false, getErrorDetails(error));
    logToolInvocation('agentBuilder.createArtifacts', false, result.message);
    return result;
  }
}

async function updateArtifactsCommand(input: unknown): Promise<ToolResponse> {
  const workspace = getWorkspaceRoot();
  if (!workspace) {
    const result = createResponse(false, { error: 'No workspace is open.' });
    logToolInvocation('agentBuilder.updateArtifacts', false, result.message);
    return result;
  }

  const payload = input as TripletPayload;
  const validation = validateTripletPayload(payload);
  if (validation) {
    logToolInvocation('agentBuilder.updateArtifacts', false, validation.message);
    return validation;
  }

  try {
    await ensureAllDirectories(workspace);
    const { agent, prompt, instruction } = normalizePaths(workspace, payload);
    await vscode.workspace.fs.writeFile(agent, Buffer.from(payload.agent.content, 'utf8'));
    await vscode.workspace.fs.writeFile(prompt, Buffer.from(payload.prompt.content, 'utf8'));
    await vscode.workspace.fs.writeFile(instruction, Buffer.from(payload.instruction.content, 'utf8'));
    const result = createResponse(true, {
      paths: [agent, prompt, instruction].map(uri => toRelative(workspace, uri))
    });
    logToolInvocation('agentBuilder.updateArtifacts', true, result.message);
    return result;
  } catch (error: unknown) {
    const result = createResponse(false, getErrorDetails(error));
    logToolInvocation('agentBuilder.updateArtifacts', false, result.message);
    return result;
  }
}

async function deleteArtifactsCommand(input: unknown): Promise<ToolResponse> {
  const workspace = getWorkspaceRoot();
  if (!workspace) {
    const result = createResponse(false, { error: 'No workspace is open.' });
    logToolInvocation('agentBuilder.deleteArtifacts', false, result.message);
    return result;
  }
  const payload = input as { slug?: string };
  if (!payload?.slug || !isValidSlug(payload.slug)) {
    const result = createResponse(false, { error: 'Missing or invalid slug.' });
    logToolInvocation('agentBuilder.deleteArtifacts', false, result.message);
    return result;
  }
  const paths = buildStandardPaths(workspace, payload.slug);
  try {
    await Promise.all(
      Object.values(paths).map(async uri => {
        if (await fileExists(uri)) {
          await vscode.workspace.fs.delete(uri);
        }
      })
    );
    const result = createResponse(true, {
      slug: payload.slug,
      deleted: Object.values(paths).map(uri => toRelative(workspace, uri))
    });
    logToolInvocation('agentBuilder.deleteArtifacts', true, result.message);
    return result;
  } catch (error: unknown) {
    const result = createResponse(false, getErrorDetails(error));
    logToolInvocation('agentBuilder.deleteArtifacts', false, result.message);
    return result;
  }
}

async function listAvailableToolsCommand(_input: unknown): Promise<ToolResponse> {
  try {
    const workspace = getWorkspaceRoot();
    const inventory = await buildToolInventory(workspace);
    const result = createResponse(true, inventory);
    logToolInvocation('agentBuilder.listAvailableTools', true, result.message);
    return result;
  } catch (error: unknown) {
    const result = createResponse(false, getErrorDetails(error));
    logToolInvocation('agentBuilder.listAvailableTools', false, result.message);
    return result;
  }
}

async function runAutonomousToolCommand(input: unknown): Promise<ToolResponse> {
  const result = await handleRunAutonomous(input, { skipWrites: false });
  logToolInvocation('agentBuilder.runAutonomous', result.success, result.message);
  return result;
}

async function runAutonomousPaletteCommand(input: unknown): Promise<void> {
  const payload = await resolvePayloadFromInput(input, 'Enter autonomous request JSON');
  if (!payload) {
    return;
  }
  const result = await handleRunAutonomous(payload, { skipWrites: false });
  const summary = result.success ? 'Autonomous run succeeded.' : 'Autonomous run failed.';
  void vscode.window.showInformationMessage(summary);
  if (!result.success) {
    void vscode.window.showErrorMessage(result.message);
  }
}

async function runEvalToolCommand(input: unknown): Promise<ToolResponse> {
  const result = await handleRunEval(input);
  logToolInvocation('agentBuilder.runEval', result.success, result.message);
  return result;
}

async function runEvalPaletteCommand(input: unknown): Promise<void> {
  const result = await handleRunEval(input);
  const summary = result.success ? 'Eval run completed.' : 'Eval run failed.';
  void vscode.window.showInformationMessage(summary);
  if (!result.success) {
    void vscode.window.showErrorMessage(result.message);
  }
}

async function runAllEvalsPaletteCommand(): Promise<void> {
  const workspace = getWorkspaceRoot();
  if (!workspace) {
    void vscode.window.showErrorMessage('Open a workspace to run evals.');
    return;
  }
  const defs = await loadEvalDefinitions(workspace);
  if (defs.length === 0) {
    void vscode.window.showWarningMessage('No eval definitions found in .github/agent-builder/evals/.');
    return;
  }
  const results: string[] = [];
  for (const def of defs) {
    const response = await handleRunEval({ evalName: def.name });
    results.push(`${def.name}: ${response.success ? 'pass' : 'fail'}`);
  }
  void vscode.window.showInformationMessage(`Run All Evals complete: ${results.join(', ')}`);
}

async function readEvalResults(workspace: vscode.Uri): Promise<Array<{ name: string; uri: vscode.Uri }>> {
  const resultsDir = vscode.Uri.joinPath(workspace, '.github', 'agent-builder', 'results');
  if (!(await fileExists(resultsDir))) {
    return [];
  }
  const entries = await readDirectorySafe(resultsDir);
  return entries
    .filter(([name, type]) => type === vscode.FileType.File && name.endsWith('.json'))
    .map(([name]) => ({ name, uri: vscode.Uri.joinPath(resultsDir, name) }));
}

async function openLastEvalResult(): Promise<void> {
  const workspace = getWorkspaceRoot();
  if (!workspace) {
    void vscode.window.showErrorMessage('Open a workspace to view eval results.');
    return;
  }
  const files = (await readEvalResults(workspace)).map(result => result.name).sort((a, b) => b.localeCompare(a));
  if (files.length === 0) {
    void vscode.window.showWarningMessage('No eval results found.');
    return;
  }
  const latest = vscode.Uri.joinPath(workspace, '.github', 'agent-builder', 'results', files[0]);
  await vscode.window.showTextDocument(latest);
}

async function exportToolCatalogCommand(_input: unknown): Promise<ToolResponse> {
  const workspace = getWorkspaceRoot();
  if (!workspace) {
    const result = createResponse(false, { error: 'No workspace is open.' });
    logToolInvocation('agentBuilder.exportToolCatalog', false, result.message);
    return result;
  }
  try {
    const inventory = await buildToolInventory(workspace);
    await ensureCatalogDirectory(workspace);
    const catalogUri = getToolCatalogUri(workspace);
    const catalogPayload = {
      version: 1,
      generatedAt: new Date().toISOString(),
      tools: inventory.tools.map(tool => ({
        id: tool.id,
        description: tool.description ?? '',
        source: 'catalog',
        displayName: tool.displayName ?? undefined
      }))
    };
    await vscode.workspace.fs.writeFile(catalogUri, Buffer.from(JSON.stringify(catalogPayload, null, 2), 'utf8'));
    const warnings = inventory.warnings.filter(
      warning => !warning.toLowerCase().startsWith('tool catalog not found')
    );
    if (inventory.tier === 'catalog') {
      warnings.push(
        'Live tool enumeration unavailable. Add external tools (e.g., Databricks Copilot Tools, MCP servers) to the catalog manually if needed.'
      );
    }
    const result = createResponse(true, {
      ...inventory,
      warnings,
      catalogVersion: catalogPayload.version,
      catalogPath: toRelative(workspace, catalogUri),
      catalogUri: catalogUri.fsPath
    });
    logToolInvocation('agentBuilder.exportToolCatalog', true, result.message);
    return result;
  } catch (error: unknown) {
    const result = createResponse(false, getErrorDetails(error));
    logToolInvocation('agentBuilder.exportToolCatalog', false, result.message);
    return result;
  }
}

async function importToolCatalogCommand(): Promise<void> {
  const workspace = getWorkspaceRoot();
  if (!workspace) {
    void vscode.window.showErrorMessage('Open a workspace to import a tool catalog.');
    return;
  }
  const pick = await vscode.window.showOpenDialog({
    canSelectFiles: true,
    canSelectFolders: false,
    canSelectMany: false,
    openLabel: 'Import Tool Catalog',
    filters: { JSON: ['json'] }
  });
  if (!pick || pick.length === 0) {
    return;
  }
  const source = pick[0];
  const content = await vscode.workspace.fs.readFile(source);
  await ensureCatalogDirectory(workspace);
  const target = getToolCatalogUri(workspace);
  await vscode.workspace.fs.writeFile(target, content);
  void vscode.window.showInformationMessage(`Imported tool catalog from ${path.basename(source.fsPath)}.`);
}

async function pingCommand(_input: unknown): Promise<ToolResponse> {
  try {
    const folders = vscode.workspace.workspaceFolders?.map(f => f.uri.fsPath) ?? [];
    const result = createResponse(true, {
      ts: new Date().toISOString(),
      extensionVersion,
      vscodeVersion: vscode.version,
      workspace: { folders }
    });
    logToolInvocation('agentBuilder.ping', true, result.message);
    return result;
  } catch (error: unknown) {
    const result = createResponse(false, getErrorDetails(error));
    logToolInvocation('agentBuilder.ping', false, result.message);
    return result;
  }
}

async function diagnosticsCommand(_input: unknown): Promise<ToolResponse> {
  try {
    const lm = (vscode as typeof vscode & { lm?: typeof vscode.lm }).lm;
    const toolsContainer = (lm as unknown as { tools?: unknown })?.tools;
    const toolsAvailable = Array.isArray(toolsContainer) || typeof (toolsContainer as { list?: unknown })?.list === 'function';
    const workspace = getWorkspaceRoot();
    const catalogUri = workspace ? getToolCatalogUri(workspace) : undefined;
    const catalogExists = catalogUri ? await fileExists(catalogUri) : false;
    const folders = vscode.workspace.workspaceFolders?.map(f => f.uri.fsPath) ?? [];
    const recentLogs = toolLogs.slice(-20);
    const result = createResponse(true, {
      ts: new Date().toISOString(),
      extensionVersion,
      vscodeVersion: vscode.version,
      lmToolsAvailable: toolsAvailable,
      workspace: { folders },
      toolCatalog: {
        path: catalogUri && workspace ? toRelative(workspace, catalogUri) : undefined,
        exists: catalogExists
      },
      recentToolInvocations: recentLogs
    });
    logToolInvocation('agentBuilder.diagnostics', true, result.message);
    return result;
  } catch (error: unknown) {
    const result = createResponse(false, getErrorDetails(error));
    logToolInvocation('agentBuilder.diagnostics', false, result.message);
    return result;
  }
}

async function ensureRepoStructureCommand(): Promise<void> {
  const workspace = getWorkspaceRoot();
  if (!workspace) {
    void vscode.window.showErrorMessage('Open a workspace to ensure repo folders.');
    return;
  }
  await ensureAllDirectories(workspace);
  void vscode.window.showInformationMessage('Ensured Agent Builder folders exist.');
}

async function openAgentBuilderFolder(): Promise<void> {
  const workspace = getWorkspaceRoot();
  if (!workspace) {
    void vscode.window.showErrorMessage('Open a workspace to reveal Agent Builder folder.');
    return;
  }
  await ensureAllDirectories(workspace);
  const dir = vscode.Uri.joinPath(workspace, '.github', 'agent-builder');
  await vscode.commands.executeCommand('revealFileInOS', dir);
}

async function resetTemplateCommand(
  context: vscode.ExtensionContext,
  treeProvider: ArtifactTreeProvider
): Promise<void> {
  const workspace = await selectWorkspaceFolder();
  if (!workspace) {
    void vscode.window.showErrorMessage('Open a workspace to reset the Agent Builder template.');
    return;
  }
  const choice = await vscode.window.showWarningMessage(
    'Reset Agent Builder template to default? This will overwrite existing content.',
    { modal: true },
    'Reset'
  );
  if (choice !== 'Reset') {
    return;
  }
  const targetUri = vscode.Uri.joinPath(workspace, ARTIFACT_DEFS.agent.dir, AGENT_BUILDER_FILENAME);
  const templateUri = vscode.Uri.joinPath(context.extensionUri, 'resources', 'templates', AGENT_BUILDER_FILENAME);
  const templateContent = await readFileSafe(templateUri);
  await ensureAllDirectories(workspace);
  await vscode.workspace.fs.writeFile(targetUri, Buffer.from(templateContent, 'utf8'));
  treeProvider.refresh();
  void vscode.window.showInformationMessage('Agent Builder template reset.');
}

async function createEvalCommand(_context: vscode.ExtensionContext): Promise<void> {
  const workspace = getWorkspaceRoot();
  if (!workspace) {
    void vscode.window.showErrorMessage('Open a workspace to create an evaluation.');
    return;
  }
  await ensureAllDirectories(workspace);
  const defaultName = 'starter-eval';
  const nameInput = await vscode.window.showInputBox({
    title: 'Create Evaluation',
    prompt: 'Enter eval name (no spaces)',
    value: defaultName,
    validateInput: value => (!value || /[\\s]/.test(value) ? 'Use a file-safe name without spaces.' : null)
  });
  if (!nameInput) {
    return;
  }
  const safeName = nameInput.trim();
  const evalsDir = vscode.Uri.joinPath(workspace, '.github', 'agent-builder', 'evals');
  await vscode.workspace.fs.createDirectory(evalsDir);
  const target = vscode.Uri.joinPath(evalsDir, `${safeName}.json`);
  if (await fileExists(target)) {
    const overwrite = await vscode.window.showWarningMessage(
      `${safeName}.json already exists. Overwrite?`,
      { modal: true },
      'Overwrite'
    );
    if (overwrite !== 'Overwrite') {
      return;
    }
  }
  const sample = {
    version: 1,
    name: safeName,
    description: 'Starter evaluation created by Agent Builder.',
    input: {
      operation: 'create',
      dryRun: true,
      agents: [{ slug: 'example-agent', intent: 'developer' }]
    },
    assertions: [
      { type: 'fileExists', path: '.github/agents/example-agent.agent.md' },
      { type: 'fileExists', path: '.github/prompts/example-agent.prompt.md' }
    ]
  };
  await vscode.workspace.fs.writeFile(target, Buffer.from(JSON.stringify(sample, null, 2), 'utf8'));
  const open = await vscode.window.showInformationMessage(
    `Created eval ${safeName}.json`,
    'Open Eval',
    'Dismiss'
  );
  if (open === 'Open Eval') {
    await vscode.window.showTextDocument(target);
  }
}

async function openResult(node: TreeNode): Promise<void> {
  const uri = node?.resourceUri ?? (node?.data as { uri?: vscode.Uri } | undefined)?.uri;
  if (!uri) {
    void vscode.window.showWarningMessage('Result not found.');
    return;
  }
  await vscode.window.showTextDocument(uri);
}

async function deleteResult(node: TreeNode, treeProvider: ArtifactTreeProvider): Promise<void> {
  const uri = node?.resourceUri ?? (node?.data as { uri?: vscode.Uri } | undefined)?.uri;
  if (!uri) {
    return;
  }
  const confirm = await vscode.window.showWarningMessage('Delete this eval result?', { modal: true }, 'Delete');
  if (confirm !== 'Delete') {
    return;
  }
  await vscode.workspace.fs.delete(uri);
  treeProvider.refresh();
  void vscode.window.showInformationMessage('Deleted eval result.');
}

async function deleteEvalCommand(node: TreeNode, treeProvider: ArtifactTreeProvider): Promise<void> {
  const uri = node?.resourceUri ?? (node?.data as { name?: string } | undefined)?.name;
  const workspace = getWorkspaceRoot();
  if (!workspace) {
    void vscode.window.showErrorMessage('Open a workspace to delete evals.');
    return;
  }
  const target =
    uri instanceof vscode.Uri
      ? uri
      : node?.data && typeof (node.data as { name?: string }).name === 'string'
        ? vscode.Uri.joinPath(workspace, '.github', 'agent-builder', 'evals', `${(node.data as { name: string }).name}.json`)
        : undefined;
  if (!target) {
    return;
  }
  const confirm = await vscode.window.showWarningMessage('Delete this evaluation?', { modal: true }, 'Delete');
  if (confirm !== 'Delete') {
    return;
  }
  await vscode.workspace.fs.delete(target);
  treeProvider.refresh();
  void vscode.window.showInformationMessage('Evaluation deleted.');
}

async function openGroupArtifact(node: TreeNode, type: ArtifactType): Promise<void> {
  const workspace = getWorkspaceRoot();
  if (!workspace) {
    void vscode.window.showErrorMessage('Open a workspace to view artifacts.');
    return;
  }
  const group = node?.data as AgentGroup | undefined;
  if (!group) {
    return;
  }
  const target =
    type === 'agent'
      ? group.agent
      : type === 'prompt'
        ? group.prompt
        : group.instruction;
  if (target) {
    await vscode.window.showTextDocument(vscode.Uri.file(target.path));
    return;
  }
  const paths = buildStandardPaths(workspace, group.slug);
  const fallback = type === 'agent' ? paths.agent : type === 'prompt' ? paths.prompt : paths.instruction;
  const exists = await fileExists(fallback);
  if (!exists) {
    void vscode.window.showWarningMessage(`No ${type} file found for ${group.slug}.`);
    return;
  }
  await vscode.window.showTextDocument(fallback);
}

async function openReadmeCommand(context: vscode.ExtensionContext): Promise<void> {
  const readme = vscode.Uri.joinPath(context.extensionUri, 'README.md');
  await vscode.window.showTextDocument(readme);
}

interface MenuOption extends vscode.QuickPickItem {
  command?: string;
  args?: unknown[];
  condition?: boolean;
}

async function showCreateMenu(_context: vscode.ExtensionContext): Promise<void> {
  const workspace = getWorkspaceRoot();
  const catalogExists = workspace ? await fileExists(getToolCatalogUri(workspace)) : false;
  const results = workspace ? await readEvalResults(workspace) : [];
  const available = new Set(await vscode.commands.getCommands(true));
  const options: MenuOption[] = [
    { label: 'Create Agent Builder', command: 'repoAgentBuilder.createAgentBuilder' },
    { label: 'Install Multi-Agent Builder', command: 'repoAgentBuilder.installMultiAgentBuilder' },
    { label: 'Create Custom Agent (triplet)', command: 'repoAgentBuilder.createEmptyTriplet' },
    { label: 'Create Evaluation', command: 'repoAgentBuilder.createEval' },
    { label: 'Run All Evals', command: 'agentBuilder.runAllEvalsCommand' },
    {
      label: 'Open Last Eval Result',
      command: 'agentBuilder.openLastEvalResult',
      condition: results.length > 0
    },
    {
      label: 'Export Tool Catalog',
      command: 'repoAgentBuilder.exportToolCatalog',
      condition: catalogExists
    },
    {
      label: 'Import Tool Catalog',
      command: 'repoAgentBuilder.importToolCatalog',
      condition: catalogExists
    }
  ].filter(item => item.condition !== false && (!item.command || available.has(item.command)));

  if (options.length === 0) {
    void vscode.window.showInformationMessage('No actions available.');
    return;
  }

  const selection = await vscode.window.showQuickPick(options, {
    title: 'Create…',
    placeHolder: 'Pick an action'
  });
  if (!selection?.command) {
    return;
  }
  await vscode.commands.executeCommand(selection.command, ...(selection.args ?? []));
}

async function showMoreMenu(_context: vscode.ExtensionContext): Promise<void> {
  const available = new Set(await vscode.commands.getCommands(true));
  const baseOptions: MenuOption[] = [
    { label: 'Export Tool Catalog', command: 'repoAgentBuilder.exportToolCatalog' },
    { label: 'Import Tool Catalog', command: 'repoAgentBuilder.importToolCatalog' },
    { label: 'Open Agent Builder Folder', command: 'repoAgentBuilder.openAgentBuilderFolder' },
    { label: 'Repair / Ensure Repo Folders', command: 'repoAgentBuilder.ensureRepoStructure' },
    { label: 'Reset Template', command: 'repoAgentBuilder.resetTemplate' },
    { label: 'Open README / Help', command: 'repoAgentBuilder.openReadme' }
  ];
  const options = baseOptions.filter(item => item.condition !== false && (!item.command || available.has(item.command)));

  if (options.length === 0) {
    void vscode.window.showInformationMessage('No actions available.');
    return;
  }

  const selection = await vscode.window.showQuickPick(options, {
    title: 'More…',
    placeHolder: 'Pick an action'
  });
  if (!selection?.command) {
    return;
  }
  await vscode.commands.executeCommand(selection.command, ...(selection.args ?? []));
}

function validateTripletPayload(payload: TripletPayload | undefined): ToolResponse | undefined {
  if (!payload) {
    return createResponse(false, { error: 'Payload is required.' });
  }
  if (!payload.slug || !isValidSlug(payload.slug)) {
    return createResponse(false, { error: 'Slug is missing or invalid. Use [A-Za-z0-9._-].' });
  }
  if (!payload.agent?.path || !payload.prompt?.path || !payload.instruction?.path) {
    return createResponse(false, { error: 'Agent, prompt, and instruction paths are required.' });
  }
  if (!payload.agent.content || !payload.prompt.content || !payload.instruction.content) {
    return createResponse(false, { error: 'Agent, prompt, and instruction content are required.' });
  }

  const agentFrontmatter = parseFrontmatter(payload.agent.content);
  if (!agentFrontmatter || typeof agentFrontmatter.description !== 'string' || agentFrontmatter.description.trim() === '') {
    return createResponse(false, { error: 'Agent content must include frontmatter with a description.' });
  }

  const instructionFrontmatter = parseFrontmatter(payload.instruction.content);
  if (!instructionFrontmatter || typeof (instructionFrontmatter as { applyTo?: unknown }).applyTo !== 'string') {
    return createResponse(false, { error: 'Instruction content must start with frontmatter containing applyTo.' });
  }

  const promptFrontmatter = parseFrontmatter(payload.prompt.content);
  if (promptFrontmatter && typeof (promptFrontmatter as { agent?: unknown }).agent === 'string') {
    const promptAgent = (promptFrontmatter as { agent?: string }).agent;
    if (promptAgent && promptAgent !== payload.slug) {
      return createResponse(false, { error: 'Prompt frontmatter agent value should match the slug.' });
    }
  }
  return undefined;
}

function normalizePaths(workspace: vscode.Uri, payload: TripletPayload): {
  agent: vscode.Uri;
  prompt: vscode.Uri;
  instruction: vscode.Uri;
} {
  return {
    agent: toWorkspacePath(workspace, payload.agent.path),
    prompt: toWorkspacePath(workspace, payload.prompt.path),
    instruction: toWorkspacePath(workspace, payload.instruction.path)
  };
}

function toWorkspacePath(root: vscode.Uri, targetPath: string): vscode.Uri {
  if (path.isAbsolute(targetPath)) {
    return vscode.Uri.file(targetPath);
  }
  const parts = targetPath.split(/[\\/]/).filter(Boolean);
  return vscode.Uri.joinPath(root, ...parts);
}

function toRelative(root: vscode.Uri, uri: vscode.Uri): string {
  return vscode.workspace.asRelativePath(uri, false);
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (typeof error === 'string') {
    return error;
  }
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function normalizeTool(tool: ToolMetadata, sourceOverride?: ToolSource): ToolInfo | null {
  const id = (tool?.id ?? tool?.name ?? '').trim();
  if (!id) {
    return null;
  }
  const displayName = (tool?.displayName ?? tool?.name ?? null) ?? null;
  const description =
    typeof tool?.description === 'string' ? tool.description : tool?.description ? String(tool.description) : null;
  const tags = Array.isArray(tool?.tags)
    ? tool.tags
        .map(tag => (typeof tag === 'string' ? tag : undefined))
        .filter((tag): tag is string => !!tag)
    : [];
  const source = sourceOverride ?? detectToolSource(tool, 'extension');
  return {
    id,
    displayName,
    description,
    source,
    tags
  };
}

function detectToolSource(tool: ToolMetadata, fallback: ToolSource = 'extension'): ToolSource {
  const id = (tool?.id ?? tool?.name ?? '').toLowerCase();
  const explicit = ((tool?.source ?? tool?.provider) as string | undefined)?.toLowerCase?.() ?? '';
  const tagHints = Array.isArray(tool?.tags)
    ? tool.tags
        .map(tag => (typeof tag === 'string' ? tag.toLowerCase() : ''))
        .filter(Boolean)
    : [];

  if (id.startsWith('agentbuilder.')) {
    return 'agentBuilder';
  }
  if (id.startsWith('repo.')) {
    return 'repo';
  }
  if (explicit.includes('mcp') || tagHints.includes('mcp') || id.includes('mcp')) {
    return 'mcp';
  }
  if (
    explicit.includes('builtin') ||
    explicit.includes('built-in') ||
    tagHints.includes('builtin') ||
    tagHints.includes('built-in')
  ) {
    return 'built-in';
  }
  if (id.startsWith('vscode.') || id.startsWith('copilot.')) {
    return 'built-in';
  }
  if (tool?.extensionId || explicit.includes('extension')) {
    return 'extension';
  }
  return fallback;
}

function mergeTools(...lists: ToolInfo[][]): ToolInfo[] {
  const merged = new Map<string, ToolInfo>();
  for (const list of lists) {
    for (const tool of list) {
      if (!merged.has(tool.id)) {
        merged.set(tool.id, tool);
      }
    }
  }
  return Array.from(merged.values());
}

function sortTools(tools: ToolInfo[]): ToolInfo[] {
  const order = new Map(TOOL_SOURCE_ORDER.map((source, index) => [source, index]));
  return [...tools].sort((a, b) => {
    const sourceDiff =
      (order.get(a.source) ?? TOOL_SOURCE_ORDER.length) - (order.get(b.source) ?? TOOL_SOURCE_ORDER.length);
    if (sourceDiff !== 0) {
      return sourceDiff;
    }
    return a.id.localeCompare(b.id);
  });
}

function dedupeWarnings(list: string[]): string[] {
  return Array.from(new Set(list.filter(Boolean)));
}

function analyzeInventoryGaps(tools: ToolInfo[]): {
  warnings: string[];
  hasExternal: boolean;
  hasDatabricks: boolean;
  hasRepoTools: boolean;
} {
  const nonCore = tools.filter(tool => !CORE_TOOL_IDS.includes(tool.id));
  const hasExternal = nonCore.some(tool => tool.source !== 'repo' && tool.source !== 'agentBuilder');
  const hasRepoTools = nonCore.some(tool => tool.source === 'repo');
  const hasDatabricks = nonCore.some(tool => {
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
  return { warnings: dedupeWarnings(warnings), hasExternal, hasDatabricks, hasRepoTools };
}

function synthesizeCoreTools(): ToolInfo[] {
  return CORE_TOOLS.map(tool => ({ ...tool, tags: [...tool.tags] }));
}

function ensureCoreTools(tools: ToolInfo[]): ToolInfo[] {
  return mergeTools(tools, synthesizeCoreTools());
}

async function enumerateLiveTools(): Promise<{
  available: boolean;
  used: boolean;
  method?: 'lm.tools' | 'lm.tools.list';
  tools: ToolInfo[];
  error?: string;
}> {
  const lm = (vscode as typeof vscode & { lm?: typeof vscode.lm }).lm;
  if (!lm) {
    return { available: false, used: false, tools: [], error: 'vscode.lm is undefined' };
  }
  try {
    const toolsContainer = (lm as unknown as { tools?: unknown })?.tools;
    if (Array.isArray(toolsContainer)) {
      const normalized = toolsContainer
        .map(tool => normalizeTool(tool as ToolMetadata))
        .filter((tool): tool is ToolInfo => !!tool);
      return { available: true, used: true, method: 'lm.tools', tools: normalized };
    }
    const listFn = (toolsContainer as { list?: () => Promise<unknown[]> })?.list;
    if (typeof listFn === 'function') {
      const rawTools = await listFn();
      const normalized = Array.isArray(rawTools)
        ? rawTools.map(tool => normalizeTool(tool as ToolMetadata)).filter((tool): tool is ToolInfo => !!tool)
        : [];
      return { available: true, used: true, method: 'lm.tools.list', tools: normalized };
    }
    return { available: true, used: false, tools: [], error: 'Tool enumeration API not available.' };
  } catch (error: unknown) {
    return { available: true, used: false, tools: [], error: getErrorMessage(error) };
  }
}

function getToolCatalogUri(workspace: vscode.Uri): vscode.Uri {
  return vscode.Uri.joinPath(workspace, ...TOOL_CATALOG_PATH);
}

async function ensureCatalogDirectory(root: vscode.Uri): Promise<void> {
  const dirUri = vscode.Uri.joinPath(root, '.github', 'agent-builder');
  await vscode.workspace.fs.createDirectory(dirUri);
}

async function readToolCatalog(
  workspace?: vscode.Uri
): Promise<{ tools: ToolInfo[]; exists: boolean; path?: string; error?: string }> {
  if (!workspace) {
    return { tools: [], exists: false, error: 'No workspace available for catalog lookup.' };
  }
  const catalogUri = getToolCatalogUri(workspace);
  const exists = await fileExists(catalogUri);
  if (!exists) {
    return { tools: [], exists: false, path: toRelative(workspace, catalogUri) };
  }
  const content = await readFileSafe(catalogUri);
  if (!content.trim()) {
    return { tools: [], exists: true, path: toRelative(workspace, catalogUri), error: 'Catalog file is empty.' };
  }
  try {
    const parsed = JSON.parse(content) as CatalogFile;
    const normalized = Array.isArray(parsed.tools)
      ? parsed.tools
          .map(entry =>
            normalizeTool(
              {
                id: entry.id ?? entry.name ?? '',
                name: entry.name ?? entry.id ?? '',
                displayName: entry.displayName ?? entry.name ?? entry.id ?? '',
                description: entry.description ?? undefined,
                source: entry.source ?? 'catalog'
              },
              'catalog'
            )
          )
          .filter((tool): tool is ToolInfo => !!tool)
      : [];
    return { tools: normalized, exists: true, path: toRelative(workspace, catalogUri) };
  } catch (error: unknown) {
    return { tools: [], exists: true, path: toRelative(workspace, catalogUri), error: getErrorMessage(error) };
  }
}

async function buildToolInventory(workspace?: vscode.Uri): Promise<{
  generatedAt: string;
  tier: 'live' | 'catalog';
  liveEnumeration: { available: boolean; used: boolean; method?: string; error?: string; count?: number };
  catalog: { used: boolean; path?: string; exists: boolean; error?: string };
  warnings: string[];
  tools: ToolInfo[];
}> {
  const generatedAt = new Date().toISOString();
  const warnings: string[] = [];
  const liveResult = await enumerateLiveTools();
  const catalogResult = await readToolCatalog(workspace);

  let tools: ToolInfo[] = [];
  let tier: 'live' | 'catalog' = 'catalog';
  let catalogUsed = false;

  if (liveResult.used) {
    tier = 'live';
    tools = liveResult.tools;
    if (liveResult.tools.length === 0) {
      warnings.push('Live tool enumeration returned no tools; relying on catalog/core entries.');
    }
  } else if (liveResult.error) {
    warnings.push(`Live enumeration unavailable: ${liveResult.error}`);
  }

  if (catalogResult.tools.length > 0) {
    tools = mergeTools(tools, catalogResult.tools);
    catalogUsed = true;
  } else if (catalogResult.error) {
    warnings.push(`Tool catalog issue: ${catalogResult.error}`);
  } else if (workspace && !liveResult.used) {
    warnings.push('Tool catalog not found; use Agent Builder: Export Tool Catalog to create it.');
  }

  tools = ensureCoreTools(tools);
  tools = sortTools(tools);

  const analysis = analyzeInventoryGaps(tools);
  warnings.push(...analysis.warnings);
  if (!analysis.hasDatabricks || !analysis.hasExternal) {
    warnings.push('catalogSuggested');
  }
  if (!catalogUsed || !catalogResult.exists) {
    warnings.push('catalogSuggested');
  }
  if (!liveResult.used || liveResult.tools.length === 0) {
    warnings.push('catalogSuggested');
  }
  const warningList = dedupeWarnings(warnings);

  return {
    generatedAt,
    tier,
    liveEnumeration: {
      available: liveResult.available,
      used: liveResult.used,
      method: liveResult.method,
      error: liveResult.error,
      count: liveResult.tools.length
    },
    catalog: {
      used: catalogUsed,
      path: catalogResult.path,
      exists: catalogResult.exists,
      error: catalogResult.error
    },
    warnings: warningList,
    tools
  };
}

async function ensureAllDirectories(root: vscode.Uri): Promise<void> {
  for (const def of Object.values(ARTIFACT_DEFS)) {
    const dirUri = vscode.Uri.joinPath(root, def.dir);
    await vscode.workspace.fs.createDirectory(dirUri);
  }
  await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(root, '.github', 'agent-builder'));
  await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(root, '.github', 'agent-builder', 'evals'));
  await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(root, '.github', 'agent-builder', 'results'));
}

async function handleRunAutonomous(input: unknown, options: { skipWrites: boolean }): Promise<ToolResponse> {
  const workspace = getWorkspaceRoot();
  if (!workspace) {
    const result = createResponse(false, { error: 'No workspace is open.' });
    return result;
  }
  try {
    const payload = normalizeAutonomousRequest(input);
    if (!payload.valid) {
      return createResponse(false, { error: payload.error ?? 'Invalid payload.' });
    }

    const request = payload.request;
    const inventory = await buildToolInventory(workspace);
    const autoResult = await runAutonomous({
      request,
      inventory,
      workspace,
      skipWrites: options.skipWrites || !!request.dryRun
    });

    const materialized = await materializeAutonomousResult(autoResult, request, workspace, options.skipWrites);
    const finalDetails = {
      ...materialized,
      generated: materialized.generated.sort((a, b) => a.path.localeCompare(b.path))
    };
    return createResponse(materialized.success, finalDetails);
  } catch (error: unknown) {
    return createResponse(false, getErrorDetails(error));
  }
}

async function materializeAutonomousResult(
  autoResult: AutonomousResultDetails,
  request: AutonomousRequest,
  workspace: vscode.Uri,
  skipWrites: boolean
): Promise<AutonomousResultDetails> {
  const warnings = [...(autoResult.warnings ?? [])];
  const errors = [...(autoResult.errors ?? [])];
  let generated = [...(autoResult.generated ?? [])];

  if (!autoResult.success || autoResult.needsUserConfirmation || request.dryRun || skipWrites) {
    // Preserve generated content for dry-run or confirmation
    generated = generated.map(g => ({
      ...g,
      path: toRelative(workspace, toWorkspacePath(workspace, g.path))
    }));
    return {
      ...autoResult,
      success: autoResult.success && errors.length === 0,
      warnings,
      errors,
      generated
    };
  }

  await ensureAllDirectories(workspace);
  if (request.operation === 'delete') {
    const slugs = Array.from(new Set(generated.map(g => g.slug ?? request.agents.find(a => a.slug)?.slug ?? '')));
    const deletedArtifacts: typeof generated = [];
    for (const slug of slugs) {
      if (!slug) {
        continue;
      }
      const paths = buildStandardPaths(workspace, slug);
      for (const uri of [paths.agent, paths.prompt, paths.instruction]) {
        const exists = await fileExists(uri);
        if (exists) {
          await vscode.workspace.fs.delete(uri);
        }
        deletedArtifacts.push({
          slug,
          status: exists ? 'deleted' : 'skipped',
          path: toRelative(workspace, uri)
        });
      }
    }
    generated = deletedArtifacts;
  } else {
    const persisted: typeof generated = [];
    for (const artifact of generated) {
      const uri = toWorkspacePath(workspace, artifact.path);
      const existed = await fileExists(uri);
      try {
        await vscode.workspace.fs.writeFile(uri, Buffer.from(artifact.content ?? '', 'utf8'));
        persisted.push({
          ...artifact,
          path: toRelative(workspace, uri),
          status: existed ? 'updated' : 'created',
          content: undefined
        });
      } catch (error: unknown) {
        errors.push(getErrorMessage(error));
        persisted.push({
          ...artifact,
          path: toRelative(workspace, uri),
          status: 'skipped',
          content: undefined
        });
      }
    }
    generated = persisted;
  }

  return {
    ...autoResult,
    success: autoResult.success && errors.length === 0,
    warnings,
    errors,
    generated
  };
}

async function handleRunEval(input: unknown): Promise<ToolResponse> {
  const workspace = getWorkspaceRoot();
  if (!workspace) {
    return createResponse(false, { error: 'No workspace is open.' });
  }
  try {
    const payload = (input ?? {}) as { evalName?: string };
    const definitions = await loadEvalDefinitions(workspace);
    if (definitions.length === 0) {
      return createResponse(false, { error: 'No eval definitions found in .github/agent-builder/evals/.' });
    }
    let targetName = payload.evalName;
    if (!targetName) {
      const pick = await vscode.window.showQuickPick(
        definitions.map(def => ({
          label: def.name,
          description: def.description
        })),
        { title: 'Select eval to run' }
      );
      targetName = pick?.label;
    }
    if (!targetName) {
      return createResponse(false, { error: 'Eval name not provided.' });
    }
    const definition = definitions.find(def => def.name === targetName);
    if (!definition) {
      return createResponse(false, { error: `Eval not found: ${targetName}` });
    }
    const inventory = await buildToolInventory(workspace);
    const result = await runEval({ workspace, evalName: targetName, evalDefinition: definition, inventory });
    const details = {
      success: result.scorecard.success,
      evalName: result.scorecard.evalName,
      scorecard: result.scorecard,
      resultPath: result.resultPath
    };
    return createResponse(result.scorecard.success, details);
  } catch (error: unknown) {
    return createResponse(false, getErrorDetails(error));
  }
}

function normalizeAutonomousRequest(
  input: unknown
): { valid: false; error?: string; request?: undefined } | { valid: true; request: AutonomousRequest } {
  const payload = input as AutonomousRequest | undefined;
  if (!payload || !payload.operation || !payload.agents || !Array.isArray(payload.agents)) {
    return { valid: false, error: 'Autonomous payload missing operation or agents.' };
  }
  const operation = (payload.operation as string)?.toLowerCase() as AutonomousRequest['operation'];
  if (!['create', 'update', 'delete'].includes(operation)) {
    return { valid: false, error: 'operation must be create, update, or delete.' };
  }
  const agents = payload.agents
    .filter(agent => agent?.slug)
    .map(agent => ({
      ...agent,
      slug: agent.slug.trim(),
      intent: (agent.intent as AgentIntent | undefined) ?? 'developer'
    }));
  if (agents.length === 0) {
    return { valid: false, error: 'No valid agents provided.' };
  }
  return {
    valid: true,
    request: {
      ...payload,
      agents,
      operation,
      dryRun: !!payload.dryRun
    }
  };
}

async function resolvePayloadFromInput(input: unknown, prompt: string): Promise<unknown | undefined> {
  if (input) {
    return input;
  }
  const text = await vscode.window.showInputBox({
    title: prompt,
    prompt,
    placeHolder: '{"operation":"create","agents":[{"slug":"example","intent":"developer"}]}'
  });
  if (!text) {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch (error: unknown) {
    void vscode.window.showErrorMessage(`Invalid JSON: ${getErrorMessage(error)}`);
    return undefined;
  }
}

async function readDirectorySafe(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
  try {
    return await vscode.workspace.fs.readDirectory(uri);
  } catch {
    return [];
  }
}

async function readFileSafe(uri: vscode.Uri): Promise<string> {
  try {
    const buffer = await vscode.workspace.fs.readFile(uri);
    return buffer.toString();
  } catch {
    return '';
  }
}

async function fileExists(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}

function buildStandardPaths(root: vscode.Uri, slug: string): {
  agent: vscode.Uri;
  prompt: vscode.Uri;
  instruction: vscode.Uri;
} {
  return {
    agent: vscode.Uri.joinPath(root, ARTIFACT_DEFS.agent.dir, `${slug}${ARTIFACT_DEFS.agent.extension}`),
    prompt: vscode.Uri.joinPath(root, ARTIFACT_DEFS.prompt.dir, `${slug}${ARTIFACT_DEFS.prompt.extension}`),
    instruction: vscode.Uri.joinPath(root, ARTIFACT_DEFS.instruction.dir, `${slug}${ARTIFACT_DEFS.instruction.extension}`)
  };
}

function isValidSlug(slug: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(slug);
}

function createResponse(successState: boolean, details: Record<string, unknown>): ToolResponse {
  return {
    success: successState,
    message: JSON.stringify(details, null, 2),
    details
  };
}

function logToolInvocation(id: string, successState: boolean, message: string): void {
  const entry = { id, timestamp: new Date().toISOString(), success: successState, message };
  toolLogs.push(entry);
  if (toolLogs.length > TOOL_LOG_LIMIT) {
    toolLogs.shift();
  }
  diagnosticsChannel?.appendLine(
    `[${entry.timestamp}] ${id} -> ${successState ? 'success' : 'failure'} | ${message}`
  );
}

function showToolDiagnostics(): void {
  if (!diagnosticsChannel) {
    diagnosticsChannel = vscode.window.createOutputChannel('Repo Agent Builder');
  }
  diagnosticsChannel.show(true);
  if (toolLogs.length === 0) {
    diagnosticsChannel.appendLine('No tool invocations recorded yet.');
  }
}

function getErrorDetails(error: unknown, hint?: string): Record<string, unknown> {
  const detail: Record<string, unknown> = {
    error: getErrorMessage(error),
    stack: error instanceof Error ? error.stack : undefined
  };
  if (hint) {
    detail.hint = hint;
  }
  return detail;
}

async function selectWorkspaceFolder(): Promise<vscode.Uri | undefined> {
  const folders = vscode.workspace.workspaceFolders;
  if (folders && folders.length === 1) {
    return folders[0].uri;
  }
  if (folders && folders.length > 1) {
    const pick = await vscode.window.showQuickPick(
      folders.map(folder => ({
        label: folder.name,
        description: folder.uri.fsPath,
        folder
      })),
      {
        title: 'Select workspace folder',
        placeHolder: 'Choose the repository to manage Agent Builder files'
      }
    );
    return pick?.folder.uri;
  }

  const chosen = await vscode.window.showOpenDialog({
    canSelectFolders: true,
    canSelectFiles: false,
    canSelectMany: false,
    openLabel: 'Select workspace folder for Agent Builder'
  });
  if (!chosen || chosen.length === 0) {
    return undefined;
  }
  const newFolder = chosen[0];
  const current = vscode.workspace.workspaceFolders?.length ?? 0;
  vscode.workspace.updateWorkspaceFolders(current, 0, { uri: newFolder });
  return newFolder;
}
