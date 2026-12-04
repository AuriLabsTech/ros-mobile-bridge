import { afterEach, describe, expect, inject, it } from 'vitest';
import { RosbridgeClient } from '../../src/RosbridgeClient';
import { waitFor } from './helpers/wait';

/**
 * `ProtocolClientOptions.schemaTexts` on rosbridge, against a real rosapi:
 * a supplied text answers only where the robot's own `topics_and_raw_types`
 * does not describe the type.
 */
describe('RosbridgeClient schemaTexts against a real rosapi', () => {
  const clients: RosbridgeClient[] = [];

  afterEach(async () => {
    for (const client of clients.splice(0)) {
      await client.disconnect();
    }
  });

  it('answers a type rosapi does not describe from schemaTexts, and the robot wins for one it does', async () => {
    const client = new RosbridgeClient({
      schemaTexts: {
        'my_robot/msg/Dock': 'int32 bay\nstring name',
        // A wrong text for a type the robot describes: the robot's must win.
        'rcl_interfaces/msg/Log': 'int32 only_field',
      },
    });
    clients.push(client);
    await client.connect(inject('rosbridgeUrl'));

    // Ask until rosapi lists /rosout, so the robot's own text is there to win.
    let log: Awaited<ReturnType<RosbridgeClient['getSchemaDefinition']>> = null;
    await waitFor(
      async () => {
        log = await client.getSchemaDefinition('rcl_interfaces/msg/Log');
        return log !== null && log.types['rcl_interfaces/msg/Log']!.fields.length > 1;
      },
      10_000,
      "rcl_interfaces/msg/Log described from the robot's text",
    );
    expect(log!.types['rcl_interfaces/msg/Log']!.fields.map((f) => f.name)).toContain('stamp');

    const dock = await client.getSchemaDefinition('my_robot/msg/Dock');
    expect(dock?.types['my_robot/msg/Dock']?.fields.map((f) => f.name)).toEqual(['bay', 'name']);
    // rosapi is still answering after the lookups.
    expect((await client.getAvailableTopics()).length).toBeGreaterThan(0);
  });
});
