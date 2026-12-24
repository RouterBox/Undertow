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

const twenty = Array.from({ length: 20 }, (_, i) => ({ id: `p${i}`, grades }));
const all = (names) => Object.fromEntries(twenty.map((c) => [c.id, names]));
const some = (n, names, rest) => ({ ...all(rest), ...Object.fromEntries(twenty.slice(0, n).map((c) => [c.id, names])) });

test('a graph that learned something is not called worse, nor better, until the new memory is graded', () => {
  const learned = compareRuns(all(['good', 'near']), some(10, ['new', 'good', 'near'], ['good', 'near']), twenty);
  assert.match(learned.verdict, /not clear until/);
  assert.equal(learned.ungraded, 10);
  assert.ok(learned.low < 0 && learned.high >= 0);
  const forgot = compareRuns(some(10, ['old', 'good', 'near'], ['good', 'near']), all(['good', 'near']), twenty);
  assert.match(forgot.verdict, /not clear until/);
  const graded = twenty.map((c) => ({ ...c, grades: { ...grades, new: 0 } }));
  assert.equal(compareRuns(all(['good', 'near']), some(10, ['new', 'good', 'near'], ['good', 'near']), graded).verdict, 'worse');
});

test('a gain on a few prompts does not hide ungraded results on the others', () => {
  const r = compareRuns(all(['near', 'good']), some(8, ['good', 'near'], ['junk1', 'junk2']), twenty);
  assert.notEqual(r.verdict, 'better');
});

test('a verdict stands when the grade could not change it, and below the cut nothing matters', () => {
  const r = compareRuns(all(['bad', 'near']), some(1, ['good', 'near', 'new'], ['good', 'near']), twenty);
  assert.deepEqual([r.verdict, r.ungraded], ['better', 1]);
  const long = ['good', 'near', 'bad', 'bad', 'bad', 'bad', 'bad', 'bad', 'new'];
  assert.equal(compareRuns(all(['good', 'near']), all(long), twenty).ungraded, 0);
});

test('a prompt the other run did not have, or with nothing useful, is not compared', () => {
  const cases = [{ id: 'a', grades }, { id: 'b', grades }, { id: 'c', grades: { bad: 0 } }];
  const r = compareRuns({ a: ['good'], c: ['new'] }, { a: ['good'], b: ['good'], c: ['bad'] }, cases);
  assert.deepEqual([r.prompts, r.ungraded], [1, 0]);
});
