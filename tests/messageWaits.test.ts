// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * The two waits both bridge clients share: a topic's first message waits
 * until 150 ms after the topic was announced, and an intentional close waits
 * for the bridge's answers. Tested here without a socket; each client's own
 * suite checks what it writes and when.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  CLOSE_ANSWER_LIMIT_MS,
  FIRST_MESSAGE_WAIT_MS,
  FirstMessageWait,
  waitBeforeClose,
  type ClosingPort,
} from '../src/messageWaits';
import { passWithoutTimers } from './_helpers/pausedApp';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('FirstMessageWait', () => {
  function build(): { wait: FirstMessageWait<string>; sent: Array<[string, string[]]> } {
    const sent: Array<[string, string[]]> = [];
    const wait = new FirstMessageWait<string>((topic, messages) => sent.push([topic, messages]));
    return { wait, sent };
  }

  it('keeps messages until 150 ms after the announcement, then hands them over in order', async () => {
    const { wait, sent } = build();
    wait.announced('/a');
    expect(wait.keep('/a', 'one')).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(wait.keep('/a', 'two')).toBe(true);
    await vi.advanceTimersByTimeAsync(FIRST_MESSAGE_WAIT_MS - 101);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual([['/a', ['one', 'two']]]);
    expect(wait.keep('/a', 'three')).toBe(false);
  });

  it('counts from the announcement, not from the first message', async () => {
    const { wait, sent } = build();
    wait.announced('/a');
    await vi.advanceTimersByTimeAsync(FIRST_MESSAGE_WAIT_MS - 10);
    wait.keep('/a', 'one');
    await vi.advanceTimersByTimeAsync(10);
    expect(sent).toEqual([['/a', ['one']]]);
  });

  it('keeps nothing on a topic announced long ago or never seen', async () => {
    const { wait, sent } = build();
    wait.announced('/a');
    await vi.advanceTimersByTimeAsync(FIRST_MESSAGE_WAIT_MS);
    expect(wait.keep('/a', 'one')).toBe(false);
    expect(wait.keep('/b', 'one')).toBe(false);
    expect(sent).toEqual([]);
  });

  it('goes by the clock when its timer is late: what waited goes out, then nothing is kept', () => {
    const { wait, sent } = build();
    wait.announced('/a');
    wait.keep('/a', 'one');
    passWithoutTimers(60_000); // a paused app: time passes, timers do not run
    expect(wait.keep('/a', 'two')).toBe(false);
    expect(sent).toEqual([['/a', ['one']]]);
  });

  it('is not cut short when the device sets its time forward', () => {
    const { wait, sent } = build();
    wait.announced('/a');
    wait.keep('/a', 'one');
    vi.setSystemTime(Date.now() + 5_000);
    expect(wait.keep('/a', 'two')).toBe(true);
    wait.releaseDue();
    expect(sent).toEqual([]);
  });

  it('keeps a message as it was at the call', async () => {
    const sent: unknown[] = [];
    const wait = new FirstMessageWait<{ x: number }>((_topic, messages) => sent.push(...messages));
    wait.announced('/a');
    const message = { x: 1 };
    wait.keep('/a', message);
    message.x = 2;
    wait.keep('/a', message);
    await vi.advanceTimersByTimeAsync(FIRST_MESSAGE_WAIT_MS);
    expect(sent).toEqual([{ x: 1 }, { x: 2 }]);
  });

  it('throws for a message that cannot be encoded, and keeps the others', async () => {
    const sent: unknown[] = [];
    const wait = new FirstMessageWait<unknown>((_topic, messages) => sent.push(...messages));
    wait.announced('/a');
    wait.keep('/a', 1);
    expect(() => wait.keep('/a', 1n)).toThrow(TypeError);
    await vi.advanceTimersByTimeAsync(FIRST_MESSAGE_WAIT_MS);
    expect(sent).toEqual([1]);
  });

  it('keeps messages of a topic still to be announced, and starts counting once it is', async () => {
    const { wait, sent } = build();
    wait.begin('/a');
    wait.keep('/a', 'one');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sent).toEqual([]);
    wait.announced('/a');
    await vi.advanceTimersByTimeAsync(FIRST_MESSAGE_WAIT_MS);
    expect(sent).toEqual([['/a', ['one']]]);
  });

  it('end() gives the kept messages back and nothing is handed over later', async () => {
    const { wait, sent } = build();
    wait.announced('/a');
    wait.keep('/a', 'one');
    expect(wait.end('/a')).toEqual(['one']);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sent).toEqual([]);
  });

  it('emptied() settles once no message is kept, whether sent or dropped', async () => {
    const { wait } = build();
    const settled = vi.fn();
    wait.announced('/a');
    wait.announced('/b');
    wait.keep('/a', 'one');
    void wait.emptied().then(settled);
    await vi.advanceTimersByTimeAsync(FIRST_MESSAGE_WAIT_MS - 1);
    expect(settled).not.toHaveBeenCalled();
    wait.clear();
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toHaveBeenCalledTimes(1);
  });

  it('releaseDue() hands over what is due with no timer having run, and only that', () => {
    const { wait, sent } = build();
    wait.announced('/a');
    wait.keep('/a', 'one');
    passWithoutTimers(100);
    wait.announced('/b');
    wait.keep('/b', 'two');
    wait.releaseDue();
    expect(sent).toEqual([]);
    passWithoutTimers(50);
    wait.releaseDue();
    expect(sent).toEqual([['/a', ['one']]]);
    expect(wait.holding).toBe(true);
  });
});

describe('waitBeforeClose', () => {
  /** A bridge whose answers the test gives, on a clock the test moves. */
  function bridge(overrides: Partial<ClosingPort> = {}): {
    port: ClosingPort;
    wait: FirstMessageWait<string>;
    log: string[];
    answer: (answered?: boolean) => Promise<void>;
  } {
    const log: string[] = [];
    let settle: ((answered: boolean) => void) | null = null;
    const wait = new FirstMessageWait<string>((_topic, messages) => log.push(...messages));
    const port: ClosingPort = {
      isOpen: () => true,
      canAsk: () => true,
      ask: () => {
        log.push('ask');
        return new Promise((resolve) => (settle = resolve));
      },
      announceDue: () => {},
      writeQueued: () => log.push('flush'),
      quietMs: 20,
      ...overrides,
    };
    return {
      port,
      wait,
      log,
      answer: async (answered = true) => {
        const s = settle;
        settle = null;
        s?.(answered);
        await vi.advanceTimersByTimeAsync(0);
      },
    };
  }

  function track(done: Promise<void>): { closed: boolean } {
    const state = { closed: false };
    void done.then(() => (state.closed = true));
    return state;
  }

  it('waits for the first answer, then asks one at a time until 20 ms more have passed', async () => {
    const { port, wait, log, answer } = bridge();
    const state = track(waitBeforeClose(wait, port));
    await vi.advanceTimersByTimeAsync(500);
    expect(log).toEqual(['flush', 'ask']);
    await answer();
    expect(log).toEqual(['flush', 'ask', 'ask']);
    // The clock moves and no timer runs, as in a paused app: answers alone end it.
    passWithoutTimers(19);
    await answer();
    expect(state.closed).toBe(false);
    passWithoutTimers(1);
    await answer();
    expect(state.closed).toBe(true);
  });

  it('keeps the quiet time when the device sets its time forward', async () => {
    const { port, wait, answer } = bridge();
    const state = track(waitBeforeClose(wait, port));
    await answer();
    vi.setSystemTime(Date.now() + 5_000);
    await answer();
    expect(state.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(20);
    expect(state.closed).toBe(true);
  });

  it('closes 20 ms after the first answer when the next question gets none', async () => {
    const { port, wait, answer } = bridge();
    const state = track(waitBeforeClose(wait, port));
    await answer();
    await vi.advanceTimersByTimeAsync(19);
    expect(state.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.closed).toBe(true);
  });

  it('with no quiet time, one answer is enough', async () => {
    const { port, wait, log, answer } = bridge({ quietMs: 0 });
    const state = track(waitBeforeClose(wait, port));
    await answer();
    expect(state.closed).toBe(true);
    expect(log).toEqual(['flush', 'ask']);
  });

  it('gives each question the time left, and closes on one that was not answered', async () => {
    const limits: number[] = [];
    const { port, wait } = bridge({
      ask: (limitMs) => {
        limits.push(limitMs);
        return new Promise((resolve) => setTimeout(() => resolve(false), limitMs));
      },
    });
    const state = track(waitBeforeClose(wait, port));
    await vi.advanceTimersByTimeAsync(CLOSE_ANSWER_LIMIT_MS - 1);
    expect(state.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.closed).toBe(true);
    expect(limits).toEqual([CLOSE_ANSWER_LIMIT_MS]);
  });

  it('a bridge that cannot be asked gets the quiet time on a timer', async () => {
    const { port, wait, log } = bridge({ canAsk: () => false });
    const state = track(waitBeforeClose(wait, port));
    await vi.advanceTimersByTimeAsync(19);
    expect(state.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.closed).toBe(true);
    expect(log).toEqual(['flush']);
  });

  it('answers time the rest of a first-message wait, and the close is asked for behind it', async () => {
    const { port, wait, log, answer } = bridge();
    wait.announced('/a');
    wait.keep('/a', 'stop');
    const state = track(waitBeforeClose(wait, port));
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toEqual(['ask']);
    passWithoutTimers(FIRST_MESSAGE_WAIT_MS);
    await answer();
    expect(log).toEqual(['ask', 'stop', 'flush', 'ask']);
    expect(state.closed).toBe(false);
  });

  it('the ordinary timer ends a first-message wait when no answer comes', async () => {
    const { port, wait, log } = bridge();
    wait.announced('/a');
    wait.keep('/a', 'stop');
    void waitBeforeClose(wait, port);
    await vi.advanceTimersByTimeAsync(FIRST_MESSAGE_WAIT_MS);
    expect(log).toEqual(['ask', 'stop', 'flush', 'ask']);
  });

  it('has due announcements written on each answer, before it looks at what is due', async () => {
    let announce = false;
    const parts = bridge({
      announceDue: () => {
        if (announce) parts.wait.announced('/a');
        announce = false;
      },
    });
    parts.wait.begin('/a');
    parts.wait.keep('/a', 'stop');
    void waitBeforeClose(parts.wait, parts.port);
    await vi.advanceTimersByTimeAsync(0);
    announce = true;
    await parts.answer();
    passWithoutTimers(FIRST_MESSAGE_WAIT_MS);
    await parts.answer();
    expect(parts.log).toContain('stop');
  });

  it('ends at once when the connection goes away', async () => {
    let open = true;
    const { port, wait, log, answer } = bridge({ isOpen: () => open });
    wait.announced('/a');
    wait.keep('/a', 'stop');
    const state = track(waitBeforeClose(wait, port));
    open = false;
    wait.clear();
    await answer(false);
    expect(state.closed).toBe(true);
    expect(log).toEqual(['ask']);
  });
});
