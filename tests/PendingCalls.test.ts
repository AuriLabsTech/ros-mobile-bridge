import { describe, it, expect, afterEach, vi } from 'vitest';
import { PendingCalls } from '../src/PendingCalls';

interface Entry {
  name: string;
  owned?: boolean;
  reject: (error: Error) => void;
}

function entry(name: string, rejected: string[], owned = false): Entry {
  return { name, owned, reject: (e) => rejected.push(`${name}: ${e.message}`) };
}

describe('PendingCalls', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('take returns the entry once, removes it and stops its timer', () => {
    vi.useFakeTimers();
    const calls = new PendingCalls<number, Entry>();
    const rejected: string[] = [];
    const onTimeout = vi.fn();
    const e = entry('a', rejected);
    calls.add(1, e, 1000, onTimeout);
    expect(calls.size).toBe(1);

    expect(calls.take(1)).toBe(e);
    expect(calls.take(1)).toBeUndefined();
    expect(calls.size).toBe(0);

    vi.advanceTimersByTime(5000);
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it('a timeout removes the entry before calling onTimeout with it', () => {
    vi.useFakeTimers();
    const calls = new PendingCalls<string, Entry>();
    const e = entry('a', []);
    let sizeSeen = -1;
    let entrySeen: Entry | undefined;
    calls.add('a', e, 1000, (timedOut) => {
      sizeSeen = calls.size;
      entrySeen = timedOut;
    });

    vi.advanceTimersByTime(999);
    expect(calls.size).toBe(1);
    vi.advanceTimersByTime(1);
    expect(sizeSeen).toBe(0);
    expect(entrySeen).toBe(e);
    expect(calls.take('a')).toBeUndefined();
  });

  it('adding an id that is already waiting replaces it: the old timer can no longer remove the new entry', () => {
    vi.useFakeTimers();
    const calls = new PendingCalls<number, Entry>();
    const rejected: string[] = [];
    const oldTimeout = vi.fn();
    const newTimeout = vi.fn();
    calls.add(1, entry('old', rejected), 1000, oldTimeout);
    vi.advanceTimersByTime(500);
    const fresh = entry('new', rejected);
    calls.add(1, fresh, 1000, newTimeout);
    // The displaced call is settled, never left waiting for good.
    expect(rejected).toEqual(['old: Superseded by a call with the same id']);

    vi.advanceTimersByTime(500);
    expect(oldTimeout).not.toHaveBeenCalled();
    expect(calls.size).toBe(1);

    vi.advanceTimersByTime(500);
    expect(newTimeout).toHaveBeenCalledWith(fresh);
    expect(calls.size).toBe(0);
  });

  it('a null timeout arms no timer: the entry waits for take or rejectAll', () => {
    vi.useFakeTimers();
    const calls = new PendingCalls<number, Entry>();
    const onTimeout = vi.fn();
    calls.add(1, entry('a', []), null, onTimeout);
    vi.advanceTimersByTime(10 * 60_000);
    expect(onTimeout).not.toHaveBeenCalled();
    expect(calls.size).toBe(1);
  });

  it('rejectAll rejects each entry with its own Error and stops every timer', () => {
    vi.useFakeTimers();
    const calls = new PendingCalls<number, Entry>();
    const rejected: string[] = [];
    const errors: Error[] = [];
    const onTimeout = vi.fn();
    calls.add(1, { name: 'a', reject: (e) => errors.push(e) }, 1000, onTimeout);
    calls.add(2, { name: 'b', reject: (e) => errors.push(e) }, 1000, onTimeout);
    calls.add(3, entry('c', rejected), null, onTimeout);

    calls.rejectAll('Connection closed');

    expect(errors.map((e) => e.message)).toEqual(['Connection closed', 'Connection closed']);
    expect(errors[0]).not.toBe(errors[1]);
    expect(rejected).toEqual(['c: Connection closed']);
    expect(calls.size).toBe(0);
    vi.advanceTimersByTime(5000);
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it('rejectAll leaves the entries spare() keeps, timers running', () => {
    vi.useFakeTimers();
    const calls = new PendingCalls<number, Entry>();
    const rejected: string[] = [];
    const onTimeout = vi.fn();
    calls.add(1, entry('plain', rejected), 1000, onTimeout);
    calls.add(2, entry('owned', rejected, true), 1000, onTimeout);

    calls.rejectAll('level 2', (e) => e.owned === true);

    expect(rejected).toEqual(['plain: level 2']);
    expect(calls.size).toBe(1);
    vi.advanceTimersByTime(1000);
    expect(onTimeout).toHaveBeenCalledTimes(1);
  });

  it('rejectAll removes each entry before rejecting it, so a handler sees no dead entry', () => {
    const calls = new PendingCalls<string, Entry>();
    const seen: Array<{ name: string; size: number; stillThere: boolean }> = [];
    const watch = (name: string): Entry => ({
      name,
      reject: () => {
        seen.push({ name, size: calls.size, stillThere: calls.take(name) !== undefined });
      },
    });
    calls.add('a', watch('a'), null, () => {});
    calls.add('b', watch('b'), null, () => {});

    calls.rejectAll('Connection closed');

    expect(seen).toEqual([
      { name: 'a', size: 1, stillThere: false },
      { name: 'b', size: 0, stillThere: false },
    ]);
  });

  it('an entry added from inside a rejection during rejectAll is rejected too, not left behind', () => {
    const calls = new PendingCalls<string, Entry>();
    const rejected: string[] = [];
    calls.add(
      'first',
      {
        name: 'first',
        reject: (e) => {
          rejected.push(`first: ${e.message}`);
          calls.add('late', entry('late', rejected), null, () => {});
        },
      },
      null,
      () => {},
    );

    calls.rejectAll('Connection closed');

    expect(rejected).toEqual(['first: Connection closed', 'late: Connection closed']);
    expect(calls.size).toBe(0);
  });
});
