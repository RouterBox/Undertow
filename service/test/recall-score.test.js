// The recall score: ranking quality, what was shown, and whether a change is real.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ndcg, scoreRanking, scoreShown, compare, compareRuns } from '../recall-score.js';

const grades = { good: 2, near: 1, bad: 0 };

test('the best order scores 1, and a useful memory further down scores less', () => {
  assert.equal(ndcg(['good', 'near', 'bad'], grades), 1);
  const second = ndcg(['bad', 'good', 'near'], grades);
  const absent = ndcg(['bad'], grades);
  assert.ok(second < 1 && second > absent);
  assert.equal(absent, 0);
});

test('a memory below the cut does not count', () => {
  assert.equal(ndcg(['bad', 'good'], grades, 1), 0);
});

test('a prompt with nothing useful is left out of the ranking score', () => {
  const r = scoreRanking([{ names: ['good'], grades: { good: 2 } }, { names: ['near'], grades: { near: 1 } }]);
  assert.equal(r.score, 100);
  assert.equal(r.found, 100);
  assert.deepEqual(r.perCase, [1, null]);
  assert.equal(scoreRanking([{ names: ['near'], grades: { near: 1 } }]).score, null);
});

test('a memory nobody graded counts as unrelated and is reported', () => {
  const r = scoreRanking([{ names: ['new', 'good'], grades }]);
  assert.equal(r.ungraded, 1);
  assert.ok(r.score < 100);
});

test('shown memories: useful share, prompts helped, prompts left quiet', () => {
  const r = scoreShown([
    { names: ['good', 'bad'], grades },
    { names: [], grades },
    { names: [], grades: { near: 1 } },
    { names: ['near'], grades: { near: 1 } },
  ]);
  assert.deepEqual(r, { shown: 3, ungraded: 0, useful: 33.3, unrelated: 33.3, helped: 50, quiet: 50 });
});

test('a change is called better or worse only when the prompts agree', () => {
  const run = (f) => Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`p${i}`, f(i)]));
  const base = run(() => 0.4);
  assert.equal(compare(base, run(() => 0.6)).verdict, 'better');
  assert.equal(compare(base, run(() => 0.2)).verdict, 'worse');
  assert.equal(compare(base, run((i) => (i % 2 ? 0.7 : 0.1))).verdict, 'no clear change');
  assert.equal(compare(base, base).verdict, 'no clear change');
});

test('a few changed prompts are never called better', () => {
  const base = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`p${i}`, 0.4]));
  const few = { ...base, p0: 1, p1: 1, p2: 1, p3: 1, p4: 1 };
  assert.equal(compare(base, few).verdict, 'no clear change');
});

test('only prompts scored in both runs are compared', () => {
  const d = compare({ a: 0.5, b: null, c: 0.1 }, { a: 0.7, b: 0.9, d: 0.9 });
  assert.equal(d.prompts, 1);
  assert.equal(d.change, 20);
  assert.equal(compare({ a: 1 }, { b: 1 }).verdict, 'not comparable');
});

test('a graph that learned something is not worse: prompts with an ungraded result are left out and counted', () => {
  const cases = Array.from({ length: 20 }, (_, i) => ({ id: `p${i}`, grades }));
  const run = (names) => Object.fromEntries(cases.map((c) => [c.id, names]));
  const learned = { ...run(['good', 'near']), ...Object.fromEntries(cases.slice(0, 10).map((c) => [c.id, ['new', 'good', 'near']])) };
  const same = compareRuns(run(['good', 'near']), learned, cases);
  assert.deepEqual([same.verdict, same.prompts, same.ungraded], ['no clear change', 10, 10]);
  // Once graded, a memory that pushes the useful one down does count.
  const asBad = cases.map((c) => ({ ...c, grades: { ...grades, new: 0 } }));
  const graded = compareRuns(run(['good', 'near']), learned, asBad);
  assert.deepEqual([graded.verdict, graded.ungraded], ['worse', 0]);
});

test('a prompt the other run did not have, or with nothing useful, is not compared', () => {
  const cases = [{ id: 'a', grades }, { id: 'b', grades }, { id: 'c', grades: { bad: 0 } }];
  const r = compareRuns({ a: ['good'], c: ['new'] }, { a: ['good'], b: ['good'], c: ['bad'] }, cases);
  assert.deepEqual([r.prompts, r.ungraded], [1, 0]);
});
