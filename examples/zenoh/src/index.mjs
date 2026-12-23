// Minimal Zenoh example for ros-mobile-bridge.
//
// Connects to the rmw_zenohd router of a robot running rmw_zenoh, over the
// router's WebSocket listener: no bridge program runs on the robot. Lists
// the robot's topics, then listens to one topic for a few seconds.
//
// Set ZENOH_HOST (and ZENOH_PORT, ZENOH_DOMAIN, TOPIC if needed) to connect
// to a real router; otherwise the script checks the API surface and exits.

import { ProtocolManager, DEFAULT_PORTS, ZenohClient } from 'ros-mobile-bridge';

console.log('ros-mobile-bridge example: zenoh');
console.log('ZenohClient is a function:', typeof ZenohClient === 'function');
console.log('Default Zenoh port:', DEFAULT_PORTS.zenoh);

const host = process.env.ZENOH_HOST ?? '';
if (!host) {
  console.log('ZENOH_HOST not set: skipping live connect.');
  console.log('Set ZENOH_HOST to the robot running rmw_zenohd with a ws/ listener.');
  console.log('Example complete.');
  process.exit(0);
}

const port = process.env.ZENOH_PORT ? Number(process.env.ZENOH_PORT) : DEFAULT_PORTS.zenoh;
// Leave ZENOH_DOMAIN unset to let the client find the domain the robot's
// nodes are on. Not set is not the same as 0.
const domainId = process.env.ZENOH_DOMAIN ? Number(process.env.ZENOH_DOMAIN) : undefined;
const topic = process.env.TOPIC ?? '/rosout';
const listenMs = 5_000;

const manager = new ProtocolManager();
manager.setClientOptions({
  logger: {
    log: () => {},
    warn: (...args) => console.warn('[lib]', ...args),
    error: (...args) => console.error('[lib]', ...args),
  },
});

try {
  const client = await manager.connect({ protocol: 'zenoh', host, port, domainId });

  // connect() resolves once the router answers. The robot's graph arrives
  // just after, so wait for the first topic list rather than read it now.
  const topics = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      stop();
      resolve(client.getAvailableTopics());
    }, 5_000);
    const stop = client.onTopicsChange((list) => {
      clearTimeout(timer);
      stop();
      resolve(list);
    });
  });
  console.log('Domain in use:', client.getDomainId() ?? 'not known yet');
  console.log(`Topics (${topics.length}):`);
  for (const t of topics) console.log(`  ${t.topic}  ${t.schemaName}`);

  let received = 0;
  const unsubscribe = client.subscribe(topic, () => {
    received += 1;
  });
  await new Promise((resolve) => setTimeout(resolve, listenMs));
  unsubscribe();
  console.log(`Messages on ${topic} in ${listenMs / 1000} s: ${received}`);

  await manager.disconnect();
} catch (err) {
  console.error('Connection failed:', err);
  process.exit(1);
}

console.log('Example complete.');
