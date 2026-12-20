import { describe, it, expect, afterEach, vi } from 'vitest';
import { ControlOutbox } from '../src/ControlOutbox';

interface Entry {
  topic: string;
  seq: number;
}

function outbox(open = true) {
  const sent: Entry[] = [];
  const state = { open };
  const box = new ControlOutbox<Entry>({
    keyOf: (e) => e.topic,
    isOpen: () => state.open,
    send: (e) => sent.push(e),
  });
  return { box, sent, state };
}

/** `onPendingError` for a test whose pending send must not throw. */
function fail(err: unknown): never {
  throw new Error(`unexpected pending-send error: ${String(err)}`);
}

describe('ControlOutbox', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends nothing on enqueue; the flush is armed for the next tick', () => {
    vi.useFakeTimers();
    const { box, sent } = outbox();
    box.enqueue({ topic: '/cmd_vel', seq: 1 });
    expect(sent).toEqual([]);
    expect(box.size).toBe(1);
    vi.runOnlyPendingTimers();
    expect(sent).toEqual([{ topic: '/cmd_vel', seq: 1 }]);
    expect(box.size).toBe(0);
  });

  it('replaces a pending entry for the same destination in place, keeping order across destinations', () => {
    vi.useFakeTimers();
    const { box, sent } = outbox();
    box.enqueue({ topic: '/a', seq: 1 });
    box.enqueue({ topic: '/b', seq: 1 });
    box.enqueue({ topic: '/a', seq: 2 });
    expect(box.size).toBe(2);
    vi.runOnlyPendingTimers();
    expect(sent).toEqual([
      { topic: '/a', seq: 2 },
      { topic: '/b', seq: 1 },
    ]);
  });

  it('a batch flush sends at most three and re-arms for the rest', () => {
    vi.useFakeTimers();
    const { box, sent } = outbox();
    for (const t of ['/1', '/2', '/3', '/4', '/5']) box.enqueue({ topic: t, seq: 0 });
    box.flush();
    expect(sent.map((e) => e.topic)).toEqual(['/1', '/2', '/3']);
    expect(vi.getTimerCount()).toBe(1);
    vi.runOnlyPendingTimers();
    expect(sent.map((e) => e.topic)).toEqual(['/1', '/2', '/3', '/4', '/5']);
  });

  it("an 'all' flush ignores the batch cap", () => {
    vi.useFakeTimers();
    const { box, sent } = outbox();
    for (const t of ['/1', '/2', '/3', '/4', '/5']) box.enqueue({ topic: t, seq: 0 });
    box.flush('all');
    expect(sent).toHaveLength(5);
    expect(box.size).toBe(0);
    // The flush armed at enqueue is still due; it finds nothing left to send.
    vi.runOnlyPendingTimers();
    expect(sent).toHaveLength(5);
  });

  it('a flush with the socket not open clears the queue unsent', () => {
    vi.useFakeTimers();
    const { box, sent, state } = outbox();
    box.enqueue({ topic: '/a', seq: 1 });
    state.open = false;
    box.flush('all');
    expect(sent).toEqual([]);
    expect(box.size).toBe(0);
    // A later open socket does not get the dropped entry.
    state.open = true;
    vi.runOnlyPendingTimers();
    expect(sent).toEqual([]);
  });

  it('arms one timer however many entries are enqueued in a tick', () => {
    vi.useFakeTimers();
    const { box } = outbox();
    box.enqueue({ topic: '/a', seq: 1 });
    box.enqueue({ topic: '/b', seq: 1 });
    box.enqueue({ topic: '/a', seq: 2 });
    expect(vi.getTimerCount()).toBe(1);
  });

  it('an entry enqueued from inside send goes out on a later flush, not lost', () => {
    vi.useFakeTimers();
    const sent: Entry[] = [];
    const box: ControlOutbox<Entry> = new ControlOutbox<Entry>({
      keyOf: (e) => e.topic,
      isOpen: () => true,
      send: (e) => {
        sent.push(e);
        if (e.seq === 1) box.enqueue({ topic: '/b', seq: 2 });
      },
    });
    box.enqueue({ topic: '/a', seq: 1 });
    vi.runAllTimers();
    expect(sent).toEqual([
      { topic: '/a', seq: 1 },
      { topic: '/b', seq: 2 },
    ]);
  });

  describe('sendNow (one destination, ahead of a teardown: ADR 0039 decision 3)', () => {
    it("sends that destination's pending entry at once and leaves the others for their tick", () => {
      vi.useFakeTimers();
      const { box, sent } = outbox();
      box.enqueue({ topic: '/a', seq: 1 });
      box.enqueue({ topic: '/b', seq: 1 });
      box.sendNow('/b');
      expect(sent).toEqual([{ topic: '/b', seq: 1 }]);
      expect(box.size).toBe(1);
      vi.runOnlyPendingTimers();
      expect(sent).toEqual([
        { topic: '/b', seq: 1 },
        { topic: '/a', seq: 1 },
      ]);
    });

    it('does nothing when the destination has no pending entry', () => {
      vi.useFakeTimers();
      const { box, sent } = outbox();
      box.enqueue({ topic: '/a', seq: 1 });
      box.sendNow('/b');
      expect(sent).toEqual([]);
      expect(box.size).toBe(1);
    });

    it('with the socket not open, drops that entry unsent', () => {
      vi.useFakeTimers();
      const { box, sent, state } = outbox();
      box.enqueue({ topic: '/a', seq: 1 });
      state.open = false;
      box.sendNow('/a');
      expect(sent).toEqual([]);
      expect(box.size).toBe(0);
    });
  });

  describe('sendDirect (a data-priority publish keeps call order on its destination)', () => {
    it("sends the destination's pending entry first, then the direct send", () => {
      vi.useFakeTimers();
      const { box, sent } = outbox();
      box.enqueue({ topic: '/a', seq: 1 });
      box.sendDirect('/a', () => sent.push({ topic: '/a', seq: 2 }), fail);
      expect(sent).toEqual([
        { topic: '/a', seq: 1 },
        { topic: '/a', seq: 2 },
      ]);
      expect(box.size).toBe(0);
    });

    it('a pending entry whose send throws is reported, and the direct send still runs', () => {
      vi.useFakeTimers();
      const sent: Entry[] = [];
      const box = new ControlOutbox<Entry>({
        keyOf: (e) => e.topic,
        isOpen: () => true,
        send: () => {
          throw new Error('pending send failed');
        },
      });
      const reported: unknown[] = [];
      box.enqueue({ topic: '/a', seq: 1 });
      box.sendDirect(
        '/a',
        () => sent.push({ topic: '/a', seq: 2 }),
        (err) => reported.push(err),
      );
      expect(sent).toEqual([{ topic: '/a', seq: 2 }]);
      expect(reported).toEqual([new Error('pending send failed')]);
      expect(box.size).toBe(0);
    });

    it('leaves other destinations for their tick', () => {
      vi.useFakeTimers();
      const { box, sent } = outbox();
      box.enqueue({ topic: '/b', seq: 1 });
      box.sendDirect('/a', () => sent.push({ topic: '/a', seq: 2 }), fail);
      expect(sent).toEqual([{ topic: '/a', seq: 2 }]);
      expect(box.size).toBe(1);
      vi.runOnlyPendingTimers();
      expect(sent).toEqual([
        { topic: '/a', seq: 2 },
        { topic: '/b', seq: 1 },
      ]);
    });
  });
});
