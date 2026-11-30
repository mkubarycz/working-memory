import { parser } from '@lezer/javascript';

function parameterPattern(source: string): ReturnType<typeof parser.parse>['topNode'] | null {
  let pattern: ReturnType<typeof parser.parse>['topNode'] | null = null;
  parser.parse(source).iterate({
    enter(ref) {
      if (ref.name !== 'AssignmentExpression' || ref.node.parent?.parent?.name !== 'Script') return;
      const target = ref.node.firstChild;
      if (target && source.slice(target.from, target.to).replace(/\s/g, '') === 'module.exports') {
        pattern = ref.node.lastChild?.getChild('ParamList')?.getChild('ObjectPattern') ?? null;
      }
    },
  });
  return pattern;
}
function keyText(source: string, from: number, to: number) {
  return source.slice(from, to).replace(/^['"]|['"]$/g, '');
}
export function runnerParameterNames(source: string): string[] {
  const pattern = parameterPattern(source);
  return pattern?.getChildren('PatternProperty').flatMap(property =>
    property.firstChild && !property.getChild('Spread') ? [keyText(source, property.firstChild.from, property.firstChild.to)] : []) ?? [];
}
function checked(source: string): string {
  let invalid = false;
  parser.parse(source).iterate({ enter(node) { if (node.type.isError) invalid = true; } });
  if (invalid) throw new Error('Correct the runner function signature before editing connection parameters.');
  return source;
}
function collectBindings(source: string, node: ReturnType<typeof parser.parse>['topNode'], bindings: Set<string>) {
  if (node.name === 'VariableDefinition') {
    bindings.add(source.slice(node.from, node.to));
    return;
  }
  // Initializers and nested scopes do not declare bindings in this scope.
  if (!['ParamList', 'ObjectPattern', 'ArrayPattern', 'PatternProperty', 'VariableDeclaration', 'ClassDeclaration'].includes(node.name)) return;
  for (let child = node.firstChild; child; child = child.nextSibling) collectBindings(source, child, bindings);
}
export function addRunnerConnectionParameters(source: string, names: string[]): string {
  const pattern = parameterPattern(source);
  if (!pattern) return source;
  const existing = new Set(runnerParameterNames(source)), missing = [...new Set(names)].filter(name => !existing.has(name));
  if (!missing.length) return source;
  const bindings = new Set<string>();
  collectBindings(source, pattern.parent ?? pattern, bindings);
  const body = pattern.parent?.parent?.getChild('Block');
  for (let statement = body?.firstChild; statement; statement = statement.nextSibling) {
    if (statement.name === 'ClassDeclaration' ||
      (statement.name === 'VariableDeclaration' && ['let', 'const'].includes(statement.firstChild?.name ?? ''))) {
      collectBindings(source, statement, bindings);
    }
  }
  const reserved = new Set([...existing, ...bindings, ...missing]);
  const parameters = missing.map(name => {
    let binding = name;
    if (bindings.has(binding)) {
      let suffix = 2;
      do { binding = `${name}${suffix++}`; } while (reserved.has(binding));
    }
    bindings.add(binding); reserved.add(binding);
    return binding === name ? name : `${name}: ${binding}`;
  });
  const rest = pattern.getChildren('PatternProperty').find(property => property.getChild('Spread'));
  const at = rest?.from ?? pattern.to - 1;
  const before = source.slice(pattern.from + 1, at).trim();
  const text = `${before && !before.endsWith(',') ? ',' : ''} ${parameters.join(', ')}${rest ? ', ' : ' '}`;
  return checked(source.slice(0, at) + text + source.slice(at));
}
export function renameRunnerConnectionParameter(source: string, previous: string, next: string): string {
  if (previous === next) return source;
  if (runnerParameterNames(source).includes(next)) throw new Error('That parameter is already declared in the function.');
  const property = parameterPattern(source)?.getChildren('PatternProperty').find(property =>
    property.firstChild && keyText(source, property.firstChild.from, property.firstChild.to) === previous);
  const key = property?.firstChild;
  if (!key) return addRunnerConnectionParameters(source, [next]);
  const replacement = key.name === 'VariableDefinition' ? `${next}: ${source.slice(key.from, key.to)}` : next;
  return checked(source.slice(0, key.from) + replacement + source.slice(key.to));
}
