import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TopicDelivery, type DeliveryLabel } from '../src/TopicDelivery';
import { DEFAULT_PRESETS } from '../src/SubscriptionBandwidth';
import type { CircuitBreakerState, RosMessage } from '../src/types';

const CDR: DeliveryLabel = { schemaName: 'std_msgs/msg/String', encoding: 'cdr' };
const OTHER: DeliveryLabel = { schemaName: 'std_msgs/msg/Int32', encoding: 'cdr' };

function bytes(...values: number[]): Uint8Array {
  return new Uint8Array(values);
}

function setup(
  overrides: { onBreakerStateChange?: (s: CircuitBreakerState) => void; lagMs?: number } = {},
) {
  const decode = vi.fn((payload: Uint8Array, label: DeliveryLabel) => ({
    first: payload[0],
    type: label.schemaName,
  }));
  const hold = vi.fn((payload: Uint8Array) => payload.slice());
  const logError = vi.fn();
  const delivery = new TopicDelivery<Uint8Array, DeliveryLabel>({
    topic: '/chatter',
    throttleMode: () => 'auto',
    presets: DEFAULT_PRESETS,
    hold,
    decode,
    onBreakerStateChange: overrides.onBreakerStateChange ?? (() => {}),
    logError,
    maxLagMs: () => overrides.lagMs ?? 0,
  });
  return { delivery, decode, hold, logError };
}

/** Hand a frame to `delivery` at the current fake time. */
function receive(
  delivery: TopicDelivery<Uint8Array, DeliveryLabel>,
  payload: Uint8Array,
  label: DeliveryLabel = CDR,
  stampNs: number | null = null,
): void {
  const now = Date.now();
  delivery.receive(
    payload,
    label,
    payload.byteLength,
    Math.floor(now / 1000),
    (now % 1000) * 1e6,
    now,
    stampNs,
  );
}

describe('TopicDelivery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('delivers an immediate frame on the same tick, decoded once for every callback', () => {
    const { delivery, decode } = setup();
    const a: RosMessage[] = [];
    const b: RosMessage[] = [];
    delivery.add((m) => a.push(m));
    delivery.add((m) => b.push(m));

    receive(delivery, bytes(7, 1, 2));

    expect(decode).toHaveBeenCalledTimes(1);
    expect(a).toHaveLength(1);
    expect(b[0]).toBe(a[0]);
    expect(a[0]).toEqual({
      topic: '/chatter',
      schemaName: 'std_msgs/msg/String',
      encoding: 'cdr',
      data: { first: 7, type: 'std_msgs/msg/String' },
      receiveTime: { sec: 1000, nsec: 0 },
      byteSize: 3,
    });
  });

  it('decodes nothing when no callback takes the frame', () => {
    const { delivery, decode } = setup();
    delivery.add(() => {}, { maxFrequency: 1, disableAdaptive: true });
    receive(delivery, bytes(1));
    vi.advanceTimersByTime(10);
    receive(delivery, bytes(2));
    expect(decode).toHaveBeenCalledTimes(1);
  });

  it('gates an immediate callback on the leading edge of its window', () => {
    const { delivery } = setup();
    const got: number[] = [];
    delivery.add((m) => got.push((m.data as { first: number }).first), {
      maxFrequency: 2,
      disableAdaptive: true,
    });

    receive(delivery, bytes(1));
    vi.advanceTimersByTime(100);
    receive(delivery, bytes(2));
    vi.advanceTimersByTime(500);
    receive(delivery, bytes(3));

    expect(got).toEqual([1, 3]);
  });

  it('delivers the newest latest-only frame when its window reopens, decoding only that one', () => {
    const { delivery, decode, hold } = setup();
    const got: number[] = [];
    delivery.add((m) => got.push((m.data as { first: number }).first), {
      maxFrequency: 2,
      disableAdaptive: true,
      dispatchMode: 'latest-only',
    });

    receive(delivery, bytes(1));
    vi.advanceTimersByTime(0);
    expect(got).toEqual([1]);

    receive(delivery, bytes(2));
    receive(delivery, bytes(3));
    expect(got).toEqual([1]);
    vi.advanceTimersByTime(500);

    expect(got).toEqual([1, 3]);
    expect(decode).toHaveBeenCalledTimes(2);
    expect(hold).toHaveBeenCalledTimes(3);
  });

  it('drains a held frame under the label it arrived with', () => {
    const { delivery } = setup();
    const got: string[] = [];
    delivery.add((m) => got.push(m.schemaName), {
      maxFrequency: 2,
      disableAdaptive: true,
      dispatchMode: 'latest-only',
    });
    receive(delivery, bytes(1), CDR);
    vi.advanceTimersByTime(0);
    receive(delivery, bytes(2), OTHER);
    vi.advanceTimersByTime(500);
    expect(got).toEqual(['std_msgs/msg/String', 'std_msgs/msg/Int32']);
  });

  it('logs a throwing callback and still delivers to the next', () => {
    const { delivery, logError } = setup();
    const got: RosMessage[] = [];
    delivery.add(() => {
      throw new Error('boom');
    });
    delivery.add((m) => got.push(m));
    receive(delivery, bytes(1));
    expect(got).toHaveLength(1);
    expect(logError).toHaveBeenCalledTimes(1);
  });

  it('a removed callback gets nothing more, its held frame included', () => {
    const { delivery } = setup();
    const got: RosMessage[] = [];
    const cb = (m: RosMessage): void => {
      got.push(m);
    };
    delivery.add(cb, { maxFrequency: 2, disableAdaptive: true, dispatchMode: 'latest-only' });
    receive(delivery, bytes(1));
    vi.advanceTimersByTime(0);
    receive(delivery, bytes(2));
    delivery.remove(cb);
    vi.advanceTimersByTime(1000);
    receive(delivery, bytes(3));
    vi.advanceTimersByTime(1000);
    expect(got).toHaveLength(1);
    expect(delivery.callbackCount).toBe(0);
  });

  it('a sustained overload trips the breaker: delivery pauses and the held frame is dropped', () => {
    const states: CircuitBreakerState[] = [];
    const { delivery } = setup({ onBreakerStateChange: (s) => states.push(s), lagMs: 1000 });
    let held = 0;
    delivery.add(() => held++, {
      maxFrequency: 0.1,
      disableAdaptive: true,
      dispatchMode: 'latest-only',
    });
    // 100 KB every 50 ms is 2 MB/s, with the event loop 1 s behind.
    for (let t = 0; t < 4000 && !delivery.paused; t += 50) {
      receive(delivery, new Uint8Array(100_000));
      vi.advanceTimersByTime(50);
    }
    const deliveredBeforeTrip = held;

    expect(states).toEqual(['tripped_auto']);
    expect(delivery.paused).toBe(true);
    receive(delivery, bytes(1));
    vi.advanceTimersByTime(15_000);
    expect(held).toBe(deliveredBeforeTrip);
    expect(delivery.linkBacklogMs(Date.now())).toBeNull();

    delivery.breakerDisable();
    expect(states).toEqual(['tripped_auto', 'tripped_manual']);
    delivery.breakerRetry();
    expect(delivery.breakerState()).toBe('half_open');
    expect(delivery.paused).toBe(false);
  });

  it('reports the bandwidth it saw', () => {
    const { delivery } = setup();
    delivery.add(() => {});
    expect(delivery.stats().bytesPerSec).toBe(0);
    receive(delivery, new Uint8Array(1000));
    const stats = delivery.stats();
    expect(stats.bytesPerSec).toBeGreaterThan(0);
    expect(typeof stats.bucketLabel).toBe('string');
    expect(typeof stats.adaptiveMinIntervalMs).toBe('number');
  });

  it('reads link backlog only from stamped frames, and a restart forgets the floor', () => {
    const { delivery } = setup();
    delivery.add(() => {});
    receive(delivery, bytes(1));
    expect(delivery.linkBacklogMs(Date.now())).toBeNull();

    const nowNs = (): number => Date.now() * 1e6;
    receive(delivery, bytes(1), CDR, nowNs());
    expect(delivery.linkBacklogMs(Date.now())).toBe(0);

    delivery.restartLink();
    expect(delivery.linkBacklogMs(Date.now())).toBeNull();
  });

  it('dispose cancels every held frame', () => {
    const { delivery } = setup();
    const got: RosMessage[] = [];
    delivery.add((m) => got.push(m), {
      maxFrequency: 2,
      disableAdaptive: true,
      dispatchMode: 'latest-only',
    });
    receive(delivery, bytes(1));
    vi.advanceTimersByTime(0);
    receive(delivery, bytes(2));
    delivery.dispose();
    vi.advanceTimersByTime(1000);
    expect(got).toHaveLength(1);
  });

  it('a callback that disposes the topic stops the frame reaching the callbacks after it', () => {
    const { delivery } = setup();
    const later: RosMessage[] = [];
    const held: RosMessage[] = [];
    delivery.add(() => delivery.dispose());
    delivery.add((m) => later.push(m));
    delivery.add((m) => held.push(m), {
      maxFrequency: 2,
      disableAdaptive: true,
      dispatchMode: 'latest-only',
    });

    receive(delivery, bytes(1));
    vi.advanceTimersByTime(1000);

    expect(later).toEqual([]);
    expect(held).toEqual([]);
  });

  it('a callback added during a delivery waits for the next frame', () => {
    const { delivery } = setup();
    const added: RosMessage[] = [];
    const late = (m: RosMessage) => added.push(m);
    delivery.add(() => delivery.add(late));

    receive(delivery, bytes(1));
    expect(added).toEqual([]);

    receive(delivery, bytes(2));
    expect(added.map((m) => (m.data as { first: number }).first)).toEqual([2]);
  });
});
