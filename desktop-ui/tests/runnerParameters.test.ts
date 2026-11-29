import { expect, it } from 'vitest';
import { addRunnerConnectionParameters, renameRunnerConnectionParameter, runnerParameterNames } from '../src/renderer/runnerParameters';

it('adds a named connection without changing the body, handles rest parameters and avoids duplicate declarations', () => {
  const source = 'module.exports = async function ({ item, ...rest }) { return { items: [item], ...rest }; };';
  const updated = addRunnerConnectionParameters(source, ['gmail']);
  expect(updated).toContain('gmail, ...rest');
  expect(updated.slice(updated.indexOf(') {'))).toBe(source.slice(source.indexOf(') {')));
  expect(runnerParameterNames(updated)).toEqual(['item', 'gmail']);
  expect(addRunnerConnectionParameters(updated, ['gmail'])).toBe(updated);
});
it('renames the input property with an alias so existing body references still work', () => {
  const source = 'module.exports = async ({ item, gmail }) => ({ items: [gmail.accessToken, item] });';
  const updated = renameRunnerConnectionParameter(source, 'gmail', 'personalMail');
  expect(updated).toContain('personalMail: gmail');
  expect(updated).toContain('[gmail.accessToken, item]');
  expect(runnerParameterNames(updated)).toEqual(['item', 'personalMail']);
  expect(() => renameRunnerConnectionParameter(updated, 'personalMail', 'item')).toThrow('already declared');
});
