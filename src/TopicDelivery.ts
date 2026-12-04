// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * TopicDelivery: what happens to one subscribed topic's frames between the
 * transport finding them and the consumer's callbacks receiving them.
 *
 * A transport reads a frame off its wire and finds the topic it belongs to;
 * it hands the frame here as an undecoded payload plus a label (the schema
 * name and encoding it arrived under). This module does the rest, the same
 * way for every transport:
 *
 * - the rate caps: `maxFrequency` and the adaptive throttle, per callback;
 * - `immediate` delivery, a leading-edge gate decoded at most once per frame
 *   for every callback it reaches, and skipped when none takes it;
 * - `latest-only` delivery (ADR 0001, 0005): the newest frame is held
 *   undecoded and delivered when the callback's window reopens, so a burst
 *   that ends inside a closed window still delivers its last frame;
 * - the bandwidth reading behind `getSubscriptionStats`;
 * - the circuit breaker: its observations, and while it is tripped nothing
 *   is delivered and nothing held survives;
 * - the link backlog reading (ADR 0028) from the server's stamps, when the
 *   transport has them.
 *
 * What stays with the transport: reading frames, which topic a frame is for,
 * the label, the decode itself, and what a breaker state means on its wire
 * (an unsubscribe when it trips, a subscribe when it half-opens).
 *
 * `receive` takes plain arguments, not a frame object: it runs on every
 * inbound frame, and an object per frame is garbage on the hot path.
 *
 * @module
 */

import { CircuitBreaker, DEFAULT_BREAKER_CONFIG } from './CircuitBreaker';
import { getMaxLagMs } from './EventLoopMonitor';
import {
  createLinkBacklogTracker,
  readLinkBacklogMs,
  recordLinkStamp,
  type LinkBacklogTracker,
} from './LinkBacklog';
import {
  createBandwidthTracker,
  effectiveMinInterval,
  getTrackerBucketLabel,
  recordBytes,
  setTrackerToDeepest,
  type BandwidthTracker,
} from './SubscriptionBandwidth';
import type {
  BucketDef,
  CircuitBreakerState,
  RosMessage,
  SubscribeOptions,
  SubscriptionStats,
  ThrottleMode,
} from './types';

/** What a frame arrived as: the two labels every delivered message carries. */
export interface DeliveryLabel {
  readonly schemaName: string;
  readonly encoding: string;
}

/** What a transport gives one topic's delivery. */
export interface TopicDeliveryOptions<P, L extends DeliveryLabel> {
  topic: string;
  throttleMode: () => ThrottleMode;
  presets: Record<ThrottleMode, BucketDef[]>;
  /**
   * An owned copy of `payload` that outlives the frame, for a `latest-only`
   * callback to hold. Return the payload itself when it is already owned (an
   * immutable string, a view the transport never reuses).
   */
  hold(payload: P): P;
  /** The delivered `data` for `payload`, read as `label` says. Must not throw. */
  decode(payload: P, label: L): RosMessage['data'];
  /**
   * The breaker changed state. Delivery has already paused, or resumed, by
   * then; the transport does what the state means on its wire.
   */
  onBreakerStateChange(state: CircuitBreakerState): void;
  /** A consumer callback threw. */
  logError(message: string, err: unknown): void;
  /** The event loop's lag; the process-wide monitor by default. */
  maxLagMs?: () => number;
}

/** A frame a `latest-only` callback holds until its window reopens. */
interface Held<P, L> {
  payload: P;
  label: L;
  sec: number;
  nsec: number;
  byteSize: number;
}

/** One callback's caps and, for `latest-only`, what it holds. */
interface Entry<P, L> {
  userMinIntervalMs: number | undefined;
  disableAdaptive: boolean;
  latestOnly: boolean;
  lastDeliveredAt: number;
  held: Held<P, L> | null;
  drainTimer: ReturnType<typeof setTimeout> | null;
}

type Callback = (msg: RosMessage) => void;

/** One topic's delivery. See the module comment. */
export class TopicDelivery<P, L extends DeliveryLabel> {
  private readonly callbacks = new Map<Callback, Entry<P, L>>();
  private readonly bandwidth: BandwidthTracker;
  private readonly breaker: CircuitBreaker;
  private link: LinkBacklogTracker = createLinkBacklogTracker();
  private isPaused = false;
  private readonly maxLagMs: () => number;

  constructor(private readonly options: TopicDeliveryOptions<P, L>) {
    this.maxLagMs = options.maxLagMs ?? getMaxLagMs;
    this.bandwidth = createBandwidthTracker(options.throttleMode(), options.presets);
    this.breaker = new CircuitBreaker({
      ...DEFAULT_BREAKER_CONFIG,
      onStateChange: (state) => this.onBreakerState(state),
    });
  }

  /** Add `cb`, or replace its caps when it is already here. */
  add(cb: Callback, options?: SubscribeOptions): void {
    const old = this.callbacks.get(cb);
    if (old) this.cancelDrain(old);
    this.callbacks.set(cb, {
      userMinIntervalMs:
        options?.maxFrequency && options.maxFrequency > 0 ? 1000 / options.maxFrequency : undefined,
      disableAdaptive: options?.disableAdaptive ?? false,
      latestOnly: options?.dispatchMode === 'latest-only',
      lastDeliveredAt: 0,
      held: null,
      drainTimer: null,
    });
  }

  /** Remove `cb`; a frame it held is never delivered. */
  remove(cb: Callback): void {
    const entry = this.callbacks.get(cb);
    if (!entry) return;
    this.cancelDrain(entry);
    this.callbacks.delete(cb);
  }

  get callbackCount(): number {
    return this.callbacks.size;
  }

  /** The breaker has tripped: a transport may skip this topic's frames unread. */
  get paused(): boolean {
    return this.isPaused;
  }

  /**
   * One frame of this topic.
   *
   * @param payload The undecoded payload; `hold` copies it if a callback keeps it.
   * @param label What it arrived as.
   * @param byteSize The payload's size on the wire: the bandwidth reading and the delivered `byteSize`.
   * @param sec The delivered `receiveTime`.
   * @param nsec The delivered `receiveTime`.
   * @param now `Date.now()` at arrival.
   * @param stampNs The server's stamp in Unix nanoseconds, or `null` when the frame has none.
   */
  receive(
    payload: P,
    label: L,
    byteSize: number,
    sec: number,
    nsec: number,
    now: number,
    stampNs: number | null,
  ): void {
    if (this.isPaused) return;
    // Before the caps: the link reading wants every frame that crossed it.
    if (stampNs !== null) recordLinkStamp(this.link, now, stampNs);
    recordBytes(this.bandwidth, now, byteSize, this.options.throttleMode());
    this.breaker.recordObservation(now, this.bandwidth.bytesPerSec, this.maxLagMs());
    // The observation may have tripped the breaker.
    if (this.isPaused) return;
    this.fanOut(payload, label, byteSize, sec, nsec, now);
  }

  /** Hand one admitted frame to each callback, within its caps. */
  private fanOut(
    payload: P,
    label: L,
    byteSize: number,
    sec: number,
    nsec: number,
    now: number,
  ): void {
    let message: RosMessage | null = null;
    // A snapshot: a callback added during this frame waits for the next one.
    for (const [cb, entry] of [...this.callbacks]) {
      // An earlier callback may have removed this one, or disposed the topic.
      if (this.callbacks.get(cb) !== entry) continue;
      const interval = effectiveMinInterval(
        entry.userMinIntervalMs,
        entry.disableAdaptive,
        this.bandwidth,
      );
      if (entry.latestOnly) {
        this.holdNewest(cb, entry, interval, now, {
          payload: this.options.hold(payload),
          label,
          sec,
          nsec,
          byteSize,
        });
        continue;
      }
      if (interval > 0 && now - entry.lastDeliveredAt < interval) continue;
      entry.lastDeliveredAt = now;
      message ??= this.message(payload, label, sec, nsec, byteSize);
      this.call(cb, message);
      // A callback may have paused the topic, or removed itself and others.
      if (this.isPaused) return;
    }
  }

  /** How far the link's delay stands above its floor, from stamped frames; `null` when not known. */
  linkBacklogMs(now: number): number | null {
    if (this.isPaused) return null;
    return readLinkBacklogMs(this.link, now);
  }

  /** Forget the link floor: a re-subscribe may replay latched frames stamped long ago. */
  restartLink(): void {
    this.link = createLinkBacklogTracker();
  }

  stats(): SubscriptionStats {
    return {
      adaptiveMinIntervalMs: this.bandwidth.adaptiveMinIntervalMs,
      bucketLabel: getTrackerBucketLabel(this.bandwidth, this.options.throttleMode()),
      bytesPerSec: this.bandwidth.bytesPerSec,
    };
  }

  breakerState(): CircuitBreakerState {
    return this.breaker.getState();
  }

  breakerNextRetryAt(): number | null {
    return this.breaker.getNextRetryAt();
  }

  breakerRetry(): void {
    this.breaker.retry();
  }

  breakerDisable(): void {
    this.breaker.disable();
  }

  /** The topic is gone: no callback is called again, nothing held is delivered, no timer is left. */
  dispose(): void {
    for (const entry of this.callbacks.values()) this.cancelDrain(entry);
    this.callbacks.clear();
    this.breaker.destroy();
  }

  private onBreakerState(state: CircuitBreakerState): void {
    this.isPaused = state === 'tripped_auto' || state === 'tripped_manual';
    // What a callback held is stale: the topic tripped because it saturated.
    if (this.isPaused) for (const entry of this.callbacks.values()) this.cancelDrain(entry);
    if (state === 'half_open') setTrackerToDeepest(this.bandwidth, this.options.throttleMode());
    this.options.onBreakerStateChange(state);
  }

  /**
   * A `latest-only` callback keeps `held` as its newest frame, unconditionally:
   * a frame inside a closed window replaces the one held. The drain is armed
   * for the moment the window reopens.
   */
  private holdNewest(
    cb: Callback,
    entry: Entry<P, L>,
    interval: number,
    now: number,
    held: Held<P, L>,
  ): void {
    entry.held = held;
    if (entry.drainTimer !== null) return;
    entry.drainTimer = setTimeout(
      () => this.drain(cb, entry),
      Math.max(0, interval - (now - entry.lastDeliveredAt)),
    );
  }

  /** Deliver what `entry` holds, unless its window has since widened. */
  private drain(cb: Callback, entry: Entry<P, L>): void {
    entry.drainTimer = null;
    const held = entry.held;
    if (!held || this.isPaused || this.callbacks.get(cb) !== entry) {
      entry.held = null;
      return;
    }
    // The adaptive interval may have widened since the timer was armed: wait
    // out the rest rather than deliver early on a stale deadline.
    const now = Date.now();
    const remaining =
      effectiveMinInterval(entry.userMinIntervalMs, entry.disableAdaptive, this.bandwidth) -
      (now - entry.lastDeliveredAt);
    if (remaining > 0) {
      entry.drainTimer = setTimeout(() => this.drain(cb, entry), remaining);
      return;
    }
    // Cleared before the call, so a throwing callback never wedges the next frame.
    entry.held = null;
    entry.lastDeliveredAt = now;
    this.call(cb, this.message(held.payload, held.label, held.sec, held.nsec, held.byteSize));
  }

  private message(payload: P, label: L, sec: number, nsec: number, byteSize: number): RosMessage {
    return {
      topic: this.options.topic,
      schemaName: label.schemaName,
      encoding: label.encoding,
      data: this.options.decode(payload, label),
      receiveTime: { sec, nsec },
      byteSize,
    };
  }

  private call(cb: Callback, message: RosMessage): void {
    try {
      cb(message);
    } catch (err) {
      this.options.logError(`Subscriber callback error on ${this.options.topic}:`, err);
    }
  }

  private cancelDrain(entry: Entry<P, L>): void {
    if (entry.drainTimer !== null) clearTimeout(entry.drainTimer);
    entry.drainTimer = null;
    entry.held = null;
  }
}
