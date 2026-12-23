// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

import type { ProtocolType } from './types';

/**
 * Default WebSocket port for each supported protocol. Useful for consumers
 * building connection-configuration UIs that want a sensible starting
 * value when the user changes protocol.
 *
 * For `zenoh` it is 7448, the port the library's setup instructions give the
 * router's WebSocket listener. It is not 7447: that is the router's TCP
 * port, which a WebSocket cannot reach. Zenoh has no standard WebSocket port.
 */
export const DEFAULT_PORTS: Record<ProtocolType, number> = {
  'foxglove-ws': 8765,
  rosbridge: 9090,
  zenoh: 7448,
};
