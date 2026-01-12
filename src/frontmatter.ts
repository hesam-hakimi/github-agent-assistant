import { parse as parseYaml } from 'yaml';

export function parseFrontmatter(content: string): Record<string, unknown> | undefined {
  const match = content.match(/^---\s*\n([\s\S]*?)\n---/);
  if (!match) {
    return undefined;
  }
  const raw = match[1];
  try {
    return parseYaml(raw) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}
