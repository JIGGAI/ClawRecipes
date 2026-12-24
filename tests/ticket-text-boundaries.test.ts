import { describe, expect, test } from 'vitest';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import YAML from 'yaml';
import { TICKET_SERVICE_PYTHON } from '../src/lib/ticket-service';
import { TICKET_TEXT_PYTHON, ticketField, ticketTextLines, validateTicketText } from '../src/lib/ticket-text';

const recipe = YAML.parse(fs.readFileSync('recipes/default/development-team.md', 'utf8').match(/^---\n([\s\S]*?)\n---/)![1]);
const template = (filename: string): string => recipe.templates[recipe.files.find((f: { path: string }) => f.path === filename).template];
const sources = [TICKET_SERVICE_PYTHON, template('scripts/ticket-transition.py'), template('scripts/pipeline_evidence.py')];
// Extract only pure parser definitions. Never execute service startup, board
// operations, runner admission, lifecycle effects, or reproduction workflows.
const harness = String.raw`
import ast, json, re, sys
request = json.load(sys.stdin)
results = []
for source in request["sources"]:
    tree = ast.parse(source)
    names = {"validate_ticket_text", "ticket_lines", "fields", "protected", "evidence_lines"}
    selected = [node for node in tree.body if
        (isinstance(node, ast.FunctionDef) and node.name in names) or
        (isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id == "PROTECTED" for t in node.targets))]
    namespace = {"re": re}
    exec(compile(ast.Module(body=selected, type_ignores=[]), "pure-ticket-parser", "exec"), namespace)
    text = request["text"]
    if request.get("reject"):
        for name in names.intersection(namespace):
            try:
                namespace[name](text)
            except ValueError as error:
                assert "Ambiguous ticket line boundary" in str(error)
            else:
                raise AssertionError(name + " did not reject unsupported boundary")
        results.append({"rejected": True})
    else:
        result = {"text": namespace["validate_ticket_text"](text),
                  "lines": namespace["ticket_lines"](text),
                  "raw": namespace["ticket_lines"](text, True)}
        if "fields" in namespace: result["fields"] = namespace["fields"](text)
        if "protected" in namespace: result["protected"] = namespace["protected"](text)
        results.append(result)
print(json.dumps(results))
`;
const parsePython = (text: string, reject = false) => JSON.parse(execFileSync('python3', ['-B', '-c', harness], {
  input: JSON.stringify({ sources, text, reject }), encoding: 'utf8', timeout: 5000,
}));

describe('ticket text boundary contract (pure parsers only)', () => {
  test('embedded and installed Python parsers share the exact grammar', () => {
    for (const source of sources) expect(source).toContain(TICKET_TEXT_PYTHON.trim());
  });
  test.each(['', 'alpha', 'alpha\n', 'alpha\r\n', '\n\r\n', 'alpha\nbeta\r\ngamma', 'café\t正文\r\n'])('preserves accepted text %#', text => {
    expect(validateTicketText(text)).toBe(text);
    expect(ticketTextLines(text, true).join('')).toBe(text);
    for (const result of parsePython(text)) {
      expect(result.text).toBe(text);
      expect(result.lines).toEqual(ticketTextLines(text));
      expect(result.raw).toEqual(ticketTextLines(text, true));
    }
  });
  test.each(['\n', '\r\n'])('ordinary metadata agrees across parsers %#', ending => {
    const text = ['Owner: lead', 'Status: backlog', '', '## Scope', 'Ordinary body text.'].join(ending) + ending;
    expect(ticketField(text, 'Owner')).toBe('lead');
    expect(ticketField(text, 'Status')).toBe('backlog');
    const [service, transition] = parsePython(text);
    expect(service.fields).toEqual(transition.fields);
    expect(service.protected).toEqual([['owner', 'Owner: lead' + ending], ['status', 'Status: backlog' + ending]]);
  });
  test.each(['\r', '\v', '\f', '\x1c', '\x1d', '\x1e', '\x85', '\u2028', '\u2029'])('rejects unsupported text boundary %# without normalization', separator => {
    const text = 'alpha' + separator + 'beta';
    expect(() => validateTicketText(text)).toThrow('Ambiguous ticket line boundary');
    expect(() => ticketTextLines(text, true)).toThrow('Ambiguous ticket line boundary');
    expect(() => ticketField(text, 'Owner')).toThrow('Ambiguous ticket line boundary');
    expect(parsePython(text, true)).toEqual([{ rejected: true }, { rejected: true }, { rejected: true }]);
  });
});
