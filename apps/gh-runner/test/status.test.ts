import { expect, test } from 'bun:test';
import { settle } from '../src/config';
import { statusMoves, type ProjectItem } from '../src/github';

const item = (title: string, status: string | null, options: string[] | null): ProjectItem => ({
  itemId: `item-${title}`,
  projectId: `proj-${title}`,
  title,
  status,
  field: options ? { id: `field-${title}`, options: options.map((name, i) => ({ id: `${title}-${i}`, name })) } : null,
});

test('each project moves to its own option for the wanted status, matched ignoring case and emoji', () => {
  const moves = statusMoves(
    [
      item('Embed Board', null, ['Todo', '🏗 In Progress', 'Done']),
      item('Bugs', 'To triage', ['To triage', 'In progress', 'Done']),
    ],
    'In progress',
  );
  expect(moves).toEqual([
    { projectId: 'proj-Embed Board', itemId: 'item-Embed Board', fieldId: 'field-Embed Board', optionId: 'Embed Board-1', title: 'Embed Board', name: '🏗 In Progress' },
    { projectId: 'proj-Bugs', itemId: 'item-Bugs', fieldId: 'field-Bugs', optionId: 'Bugs-1', title: 'Bugs', name: 'In progress' },
  ]);
});

test('a project already there, without the option, or without a Status field is left alone', () => {
  expect(statusMoves([item('a', 'In Progress', ['In Progress']), item('b', null, ['Todo', 'Done']), item('c', null, null)], 'in progress')).toEqual([]);
});

test('work starting sets In progress unless the config says otherwise', () => {
  const repos = { 'a/b': { checkout: '/x' } };
  expect(settle({ repos }).projectStatus).toEqual({ working: 'In progress' });
  expect(settle({ repos, projectStatus: { done: 'In review' } }).projectStatus).toEqual({ done: 'In review' });
});
