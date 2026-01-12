import { AssertionResult, EvalAssertion } from './types';
import { parseFrontmatter } from './frontmatter';

export interface AssertionContext {
  artifacts: Record<string, string>;
  toolsets: Record<string, string[]>;
}

export function evaluateAssertions(
  assertions: EvalAssertion[],
  context: AssertionContext
): { results: AssertionResult[]; passed: number; failed: number; warnings: number } {
  const results: AssertionResult[] = [];
  let passed = 0;
  let failed = 0;
  let warnings = 0;

  for (const assertion of assertions) {
    const result = evaluate(assertion, context);
    results.push(result);
    if (result.status === 'pass') {
      passed += 1;
    } else {
      failed += 1;
    }
  }

  return { results, passed, failed, warnings };
}

function evaluate(assertion: EvalAssertion, context: AssertionContext): AssertionResult {
  try {
    switch (assertion.type) {
      case 'fileExists':
        return assertFileExists(assertion, context);
      case 'containsText':
        return assertContainsText(assertion, context);
      case 'frontmatterHas':
        return assertFrontmatterHas(assertion, context);
      case 'toolsetDoesNotInclude':
        return assertToolsetDoesNotInclude(assertion, context);
      case 'toolsetIncludes':
        return assertToolsetIncludes(assertion, context);
      default:
        return {
          assertion,
          status: 'fail',
          details: `Unknown assertion type: ${assertion.type as string}`
        };
    }
  } catch (error: unknown) {
    return {
      assertion,
      status: 'fail',
      details: `Assertion error: ${error instanceof Error ? error.message : String(error)}`
    };
  }
}

function assertFileExists(assertion: EvalAssertion, context: AssertionContext): AssertionResult {
  const exists = !!(assertion.path && context.artifacts[assertion.path]);
  return {
    assertion,
    status: exists ? 'pass' : 'fail',
    details: exists ? `Found ${assertion.path}` : `Missing ${assertion.path}`
  };
}

function assertContainsText(assertion: EvalAssertion, context: AssertionContext): AssertionResult {
  if (!assertion.path || !assertion.pattern) {
    return { assertion, status: 'fail', details: 'containsText requires path and pattern' };
  }
  const content = context.artifacts[assertion.path];
  if (!content) {
    return { assertion, status: 'fail', details: `Missing ${assertion.path}` };
  }
  const regex = new RegExp(assertion.pattern, 'i');
  const matches = regex.test(content);
  return {
    assertion,
    status: matches ? 'pass' : 'fail',
    details: matches
      ? `Pattern matched in ${assertion.path}`
      : `Pattern did not match in ${assertion.path}`
  };
}

function assertFrontmatterHas(assertion: EvalAssertion, context: AssertionContext): AssertionResult {
  if (!assertion.path || !assertion.key) {
    return { assertion, status: 'fail', details: 'frontmatterHas requires path and key' };
  }
  const content = context.artifacts[assertion.path];
  if (!content) {
    return { assertion, status: 'fail', details: `Missing ${assertion.path}` };
  }
  const frontmatter = parseFrontmatter(content);
  const exists = frontmatter && Object.prototype.hasOwnProperty.call(frontmatter, assertion.key);
  return {
    assertion,
    status: exists ? 'pass' : 'fail',
    details: exists
      ? `Frontmatter contains ${assertion.key}`
      : `Frontmatter missing key ${assertion.key}`
  };
}

function assertToolsetDoesNotInclude(assertion: EvalAssertion, context: AssertionContext): AssertionResult {
  if (!assertion.slug || !assertion.pattern) {
    return { assertion, status: 'fail', details: 'toolsetDoesNotInclude requires slug and pattern' };
  }
  const toolset = context.toolsets[assertion.slug] ?? [];
  const regex = new RegExp(assertion.pattern, 'i');
  const hits = toolset.filter(id => regex.test(id));
  const ok = hits.length === 0;
  return {
    assertion,
    status: ok ? 'pass' : 'fail',
    details: ok ? 'No forbidden tools found' : `Found forbidden tools: ${hits.join(', ')}`
  };
}

function assertToolsetIncludes(assertion: EvalAssertion, context: AssertionContext): AssertionResult {
  if (!assertion.slug || !assertion.pattern) {
    return { assertion, status: 'fail', details: 'toolsetIncludes requires slug and pattern' };
  }
  const toolset = context.toolsets[assertion.slug] ?? [];
  const regex = new RegExp(assertion.pattern, 'i');
  const hits = toolset.filter(id => regex.test(id));
  const ok = hits.length > 0;
  return {
    assertion,
    status: ok ? 'pass' : 'fail',
    details: ok ? `Found required tools: ${hits.join(', ')}` : 'No required tools matched'
  };
}
