import { expect, it } from 'vitest';
import { addRunnerConnectionParameters, renameRunnerConnectionParameter, runnerParameterNames } from '../src/renderer/runnerParameters';

function compile(source: string): (...args: unknown[]) => Promise<unknown> {
  return new Function('module', `${source}; return module.exports;`)({ exports: null });
}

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
it('adds Gmail again after a public rename without rebinding the original function body', async () => {
  const source = 'module.exports = async ({ item, gmail }) => ({ items: [gmail.accessToken, item] });';
  const renamed = renameRunnerConnectionParameter(source, 'gmail', 'personalMail');
  const updated = addRunnerConnectionParameters(renamed, ['gmail']);
  expect(updated).toContain('personalMail: gmail');
  expect(updated).toContain('gmail: gmail2');
  expect(updated.slice(updated.indexOf(') =>'))).toBe(source.slice(source.indexOf(') =>')));
  expect(runnerParameterNames(updated)).toEqual(['item', 'personalMail', 'gmail']);
  const item = { title: 'Mail' }, original = { accessToken: 'original' }, added = { accessToken: 'added' };
  expect(await compile(updated)({ item, personalMail: original, gmail: added }))
    .toEqual(await compile(source)({ item, gmail: original }));
  expect(addRunnerConnectionParameters(updated, ['gmail'])).toBe(updated);
});
it('reserves existing aliases and all new names while preserving defaults and rest values', async () => {
  const source = 'module.exports = async ({ personalMail: gmail = "default", other: gmail2, ...rest }) => [gmail, gmail2, rest];';
  const updated = addRunnerConnectionParameters(source, ['gmail', 'gmail3', 'gmail']);
  expect(updated).toContain('gmail: gmail4, gmail3, ...rest');
  expect(runnerParameterNames(updated)).toEqual(['personalMail', 'other', 'gmail', 'gmail3']);
  expect(await compile(updated)({ other: 'existing alias', gmail: 'added', gmail3: 'another', extra: 'rest' }))
    .toEqual(['default', 'existing alias', { extra: 'rest' }]);
  expect(await compile(updated)({ personalMail: 'original', other: 'existing alias', gmail: 'added', gmail3: 'another' }))
    .toEqual(['original', 'existing alias', {}]);
});
it('avoids nested, rest and later parameter bindings without treating default function locals as parameters', async () => {
  const source = 'module.exports = async ({ mailbox: { gmail }, list: [gmail2], fallback = (() => { const gmail5 = "default"; return gmail5; })(), ...gmail3 }, gmail4) => [gmail, gmail2, gmail3, gmail4, fallback];';
  const updated = addRunnerConnectionParameters(source, ['gmail']);
  expect(updated).toContain('gmail: gmail5, ...gmail3');
  expect(await compile(updated)({ mailbox: { gmail: 'original' }, list: ['nested alias'], gmail: 'added', extra: 'rest' }, 'later'))
    .toEqual(['original', 'nested alias', { extra: 'rest' }, 'later', 'default']);
});
