import { describe, expect, test } from 'vitest';
import { execFileSync } from 'node:child_process';
import { TICKET_SERVICE_PYTHON } from '../src/lib/ticket-service';
import { ticketField } from '../src/lib/ticket-text';

// Only existing pure functions and the actual replacement refusal expression
// are evaluated. No service startup, mutations, admission or worker execution.
const harness = String.raw`
import ast, json, re, sys
request = json.load(sys.stdin)
tree = ast.parse(request["source"])
names = {"validate_ticket_text", "ticket_lines", "protected", "evidence_lines"}
selected = [node for node in tree.body if
    (isinstance(node, ast.FunctionDef) and node.name in names) or
    (isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id == "PROTECTED" for t in node.targets))]
namespace = {"re": re}
exec(compile(ast.Module(body=selected, type_ignores=[]), "pure-ticket-contract", "exec"), namespace)
guards = [node for node in ast.walk(tree) if isinstance(node, ast.If) and
          any(isinstance(item, ast.Constant) and item.value == "Lifecycle/admission fields require explicit transition authority"
              for branch in node.body for item in ast.walk(branch)) and
          any(isinstance(item, ast.Call) and isinstance(item.func, ast.Name) and item.func.id == "protected"
              for item in ast.walk(node.test))]
assert len(guards) == 1, "Expected exactly the production replacement guard"
namespace.update(old=request["before"], text=request["after"])
refuse = eval(compile(ast.Expression(body=guards[0].test), "replacement-refusal", "eval"), namespace)
print(json.dumps({"refuse": refuse, "before": namespace["protected"](request["before"]),
                  "after": namespace["protected"](request["after"])}))
`;
const inspect = (before: string, after: string) => JSON.parse(execFileSync('python3', ['-B', '-c', harness], {
  input: JSON.stringify({ source: TICKET_SERVICE_PYTHON, before, after }), encoding: 'utf8', timeout: 5000,
}));
const metadata = [['Owner', 'lead'], ['Status', 'backlog'], ['Actionability', 'waiting'],
  ['Dispatch', 'queued'], ['Delivery Class', 'docs-no-deploy']];
const ordinary = (ending = '\n') => metadata.map(([key, value]) => key + ': ' + value).join(ending)
  + ending + ending + '## Scope' + ending + 'Ordinary requirements.' + ending;

describe('protected metadata / replacement refusal contract', () => {
  test.each(['\n', '\r\n'])('allows body-only authoring with unchanged metadata %#', ending => {
    const before = ordinary(ending);
    const result = inspect(before, before.replace('Ordinary requirements.', 'Updated requirements.'));
    expect(result.refuse).toBe(false);
    expect(result.before).toEqual(metadata.map(([key, value]) => [key.toLowerCase(), key + ': ' + value + ending]));
    expect(result.after).toEqual(result.before);
    for (const [key, value] of metadata) expect(ticketField(before, key)).toBe(value);
  });
  test.each(metadata)('refuses generic changes to protected %s', (key, value) => {
    const before = ordinary();
    const after = before.replace(key + ': ' + value, key + ': changed');
    const result = inspect(before, after);
    expect(result.refuse).toBe(true);
    expect(result.after).not.toEqual(result.before);
  });
  test.each(metadata)('retains exact syntax for %s rather than normalized values', (key, value) => {
    const before = ordinary();
    const after = before.replace(key + ': ' + value, key.toLowerCase() + ': ' + value);
    expect(inspect(before, after).refuse).toBe(true);
  });
  test('refuses protected-line newline conversion without normalizing content', () => {
    expect(inspect(ordinary('\r\n'), ordinary('\n')).refuse).toBe(true);
  });
  test('additive body prose does not change field interpretation', () => {
    const before = ordinary();
    const after = before + '\nAn additional acceptance criterion.\n';
    expect(inspect(before, after).refuse).toBe(false);
    for (const [key, value] of metadata) expect(ticketField(after, key)).toBe(value);
  });
});
