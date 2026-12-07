import { describe, it, expect } from 'vitest';
import { GoalSettlement } from '../src/actionGoal';
import { ActionGoalError } from '../src/errors';

const settledNow = async <T>(p: Promise<T>): Promise<T | 'pending'> =>
  Promise.race([p, Promise.resolve('pending' as const)]);

describe('GoalSettlement', () => {
  it('keeps the first acceptance evidence', async () => {
    const s = new GoalSettlement();
    s.accept();
    s.reject(new ActionGoalError('rejected', '/a', 'late refusal'));
    await expect(s.acceptance).resolves.toBe('accepted');
    await expect(s.outcome).rejects.toMatchObject({ reason: 'rejected', detail: 'late refusal' });
  });

  it('reports a refusal as rejected acceptance', async () => {
    const s = new GoalSettlement();
    s.reject(new ActionGoalError('rejected', '/a', 'no'));
    await expect(s.acceptance).resolves.toBe('rejected');
    await expect(s.outcome).rejects.toMatchObject({ reason: 'rejected' });
  });

  it.each(['disconnected', 'unavailable', 'server-error'] as const)(
    'reports acceptance unobservable when a goal ends %s with no evidence',
    async (reason) => {
      const s = new GoalSettlement();
      s.reject(new ActionGoalError(reason, '/a', 'gone'));
      await expect(s.acceptance).resolves.toBe('unobservable');
      await expect(s.outcome).rejects.toMatchObject({ reason });
    },
  );

  it('reports acceptance unobservable when a goal resolves with no evidence', async () => {
    const s = new GoalSettlement();
    s.resolve({ status: 0, result: {} });
    await expect(s.acceptance).resolves.toBe('unobservable');
    await expect(s.outcome).resolves.toEqual({ status: 0, result: {} });
  });

  it('ends once: the first end wins and later ones do nothing', async () => {
    let ends = 0;
    const s = new GoalSettlement(() => ends++);
    s.accept();
    s.resolve({ status: 4, result: { x: 1 } });
    s.reject(new ActionGoalError('disconnected', '/a', 'after the end'));
    s.resolve({ status: 6, result: {} });
    expect(ends).toBe(1);
    expect(s.ended).toBe(true);
    await expect(s.outcome).resolves.toEqual({ status: 4, result: { x: 1 } });
  });

  it('runs onEnd before either promise settles', async () => {
    const seen: string[] = [];
    const s: GoalSettlement = new GoalSettlement(() => {
      seen.push(`onEnd ended=${String(s.ended)}`);
    });
    void s.outcome.then(() => seen.push('outcome'));
    void s.acceptance.then(() => seen.push('acceptance'));
    s.resolve({ status: 4, result: {} });
    expect(seen).toEqual(['onEnd ended=true']);
    await s.outcome;
    expect(seen).toEqual(['onEnd ended=true', 'acceptance', 'outcome']);
  });

  it('leaves both promises pending until there is evidence or an end', async () => {
    const s = new GoalSettlement();
    expect(await settledNow(s.acceptance)).toBe('pending');
    expect(await settledNow(s.outcome)).toBe('pending');
    expect(s.ended).toBe(false);
    s.accept();
    expect(await settledNow(s.acceptance)).toBe('accepted');
    expect(await settledNow(s.outcome)).toBe('pending');
  });
});
