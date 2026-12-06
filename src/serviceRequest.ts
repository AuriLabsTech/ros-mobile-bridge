// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * The empty-request rule every binary service path shares (Foxglove and
 * Zenoh): which requests count as empty, and the bytes an empty one goes out
 * as when no definition of the type is known. One copy, so the transports
 * cannot drift apart. Internal; not exported from the package.
 */

import { fieldlessCdrPayloadCodec } from './cdrPayload';

/**
 * The shortest valid CDR serialization of a ROS 2 message: the 4-byte CDR_LE
 * encapsulation header (`00 01 00 00`) followed by one zero byte.
 *
 * The trailing byte is not padding and not optional. `rosidl` gives a message
 * with no fields a single `uint8 structure_needs_at_least_one_member`, because
 * a zero-size struct is not representable in the C and C++ backends, so an
 * "empty" request such as `std_srvs/srv/Trigger` or `std_srvs/srv/Empty`
 * serializes to five bytes on the wire, never four. Up to 0.1.10 this fallback
 * sent the bare header, which is not a valid serialization of any ROS 2 type:
 * `foxglove_bridge` failed to deserialize it and answered `serviceCallFailure`
 * with "Internal server error: Service failed to send a response", naming a
 * server fault for a client-side encoding bug. Every `Trigger`- and
 * `Empty`-shaped service was uncallable, which covers the ordinary shape of a
 * robot's button actions: dock, undock, reset odometry, clear costmaps.
 *
 * Sent as the entire payload when a service is called with an empty request
 * and no definition of the type is known. When one is, the writer produces
 * these same five bytes for a fieldless type, so the fallback agrees with the
 * definition-driven path rather than approximating it. For a type with fields
 * and no known definition this payload is still short; such a call cannot be
 * encoded without the field layout, and the empty request is documented as a
 * default-construction sentinel rather than a guarantee.
 */
export const EMPTY_REQUEST_CDR: Uint8Array = fieldlessCdrPayloadCodec().encode({});

/**
 * Whether `request` is the "default request" sentinel: `undefined`, `null`,
 * or an object with no own keys. Such a request is encoded from the type's
 * definition, zero-filled, when one is known, and as
 * {@link EMPTY_REQUEST_CDR} when none is. An array is never empty here: it
 * is not a request object.
 */
export function isEmptyRequest(request: unknown): boolean {
  if (request === null || request === undefined) return true;
  if (typeof request !== 'object' || Array.isArray(request)) return false;
  return Object.keys(request as Record<string, unknown>).length === 0;
}
