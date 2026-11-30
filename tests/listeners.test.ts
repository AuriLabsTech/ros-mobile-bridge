// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * The listener list every client event shares: who a round calls, what a
 * value sent from inside a listener does to the round in progress, and where
 * a throw goes.
 */

import { describe, it, expect } from 'vitest';
import { KeyedListenerSets, ListenerSet } from '../src/listeners';

describe('ListenerSet', () => {
  it('a listener added with add() from inside a round hears that round, as it gets no other call', () => {
    const set = new ListenerSet<number>(() => {}, 'every');
    const late: number[] = [];
    let added = false;
    set.add(() => {
      if (!added) {
        added = true;
        set.add((v) => late.push(v));
      }
    });
    set.emit(1);
    set.emit(2);
    expect(late).toEqual([1, 2]);
  });

  it('a listener added with addWithInitialCall() from inside a round hears its value once, from the initial call', () => {
    const set = new ListenerSet<number>(() => {}, 'latest');
    const late: number[] = [];
    let added = false;
    set.add((v) => {
      if (!added) {
        added = true;
        set.addWithInitialCall((w) => late.push(w), v);
      }
    });
    set.emit(1);
    set.emit(2);
    expect(late).toEqual([1, 2]);
  });

  it('a listener removed and added again with an initial call during a round hears that value once', () => {
    const set = new ListenerSet<number>(() => {}, 'latest');
    const heard: number[] = [];
    const b = (v: number): void => {
      heard.push(v);
    };
    let removeB = (): void => {};
    let armed = true;
    set.add((v) => {
      if (armed) {
        armed = false;
        removeB();
        removeB = set.addWithInitialCall(b, v);
      }
    });
    removeB = set.add(b);
    set.emit(1);
    expect(heard).toEqual([1]);
  });

  it('a listener removed from inside a round is not called for the rest of it', () => {
    const set = new ListenerSet<number>(() => {}, 'every');
    const heard: number[] = [];
    let remove = (): void => {};
    set.add(() => remove());
    remove = set.add((v) => heard.push(v));
    set.emit(1);
    expect(heard).toEqual([]);
  });

  it("'latest': a value sent from inside a round stops the older round, so every listener ends on the newer value", () => {
    const set = new ListenerSet<string>(() => {}, 'latest');
    const heard: string[] = [];
    set.add((v) => {
      if (v === 'old') set.emit('new');
    });
    set.add((v) => heard.push(v));
    set.emit('old');
    expect(heard).toEqual(['new']);
  });

  it("'every': a value sent from inside a round does not stop it", () => {
    const set = new ListenerSet<string>(() => {}, 'every');
    const heard: string[] = [];
    set.add((v) => {
      if (v === 'first') set.emit('second');
    });
    set.add((v) => heard.push(v));
    set.emit('first');
    expect(heard).toEqual(['second', 'first']);
  });

  it('a listener that throws is reported, and the next one still hears the value', () => {
    const errors: unknown[] = [];
    const set = new ListenerSet<number>((err) => errors.push(err), 'latest');
    const boom = new Error('listener bug');
    set.add(() => {
      throw boom;
    });
    const heard: number[] = [];
    set.add((v) => heard.push(v));
    set.emit(1);
    expect(errors).toEqual([boom]);
    expect(heard).toEqual([1]);
  });

  it('addWithInitialCall: a throw on the initial call undoes the registration and reaches the caller', () => {
    const set = new ListenerSet<number>(() => {}, 'latest');
    expect(() =>
      set.addWithInitialCall(() => {
        throw new Error('listener bug');
      }, 0),
    ).toThrow('listener bug');
    expect(set.size).toBe(0);
  });

  it('copy: each listener gets its own copy of the value', () => {
    const set = new ListenerSet<{ n: number }>(
      () => {},
      'latest',
      (v) => ({ ...v }),
    );
    const heard: number[] = [];
    set.add((v) => {
      v.n = 99;
    });
    set.add((v) => heard.push(v.n));
    set.emit({ n: 1 });
    expect(heard).toEqual([1]);
  });
});

describe('KeyedListenerSets', () => {
  it("a listener added during a round, after the key's last listener removed itself, hears that round", () => {
    const sets = new KeyedListenerSets<string, number>(() => {}, 'every');
    const late: number[] = [];
    let removeA = (): void => {};
    removeA = sets.add('a', () => {
      removeA();
      sets.add('a', (v) => late.push(v));
    });
    sets.emit('a', 1);
    expect(late).toEqual([1]);
  });

  it('calls only the listeners under the key, and drops a key once its last listener goes', () => {
    const sets = new KeyedListenerSets<string, number>(() => {}, 'every');
    const a: number[] = [];
    const b: number[] = [];
    const removeA = sets.add('a', (v) => a.push(v));
    sets.add('b', (v) => b.push(v));
    sets.emit('a', 1);
    removeA();
    sets.emit('a', 2);
    expect(a).toEqual([1]);
    expect(b).toEqual([]);
    expect((sets as unknown as { sets: Map<string, unknown> }).sets.has('a')).toBe(false);
  });
});
