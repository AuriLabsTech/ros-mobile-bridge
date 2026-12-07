// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * A node's `~/get_type_description` reply read as definitions (ADR 0030
 * decision 7, step 3).
 *
 * `jazzy-type-descriptions.json` holds 12 types as the Jazzy image installs
 * them (`/opt/ros/jazzy/share/<pkg>/<kind>/<Type>.json`): the
 * `type_description_msg` there is the `TypeDescription` message a node's
 * reply carries, and the hash beside it is the one ROS computed at build
 * time. The types were picked for their field kinds: nested, fixed arrays,
 * bounded and unbounded sequences, bounded strings, `byte`, `char`, an
 * empty message and three services.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { MessageDefinition } from '@foxglove/message-definition';
import { describe, expect, it, vi } from 'vitest';
import {
  describedDefinitions,
  type DescribedType,
  RobotAskTimeout,
  RobotDefinitions,
  type TypeDescription,
} from '../../src/rmwZenoh/typeDescription';
import { SchemaSources } from '../../src/schemaSources';

const INSTALLED: Record<string, { hash: string; description: TypeDescription }> = JSON.parse(
  readFileSync(
    fileURLToPath(new URL('../fixtures/rmw-zenoh/jazzy-type-descriptions.json', import.meta.url)),
    'utf8',
  ),
);

/** The fields a decoder reads: constants left out, as a description has none. */
function fieldsOnly(defs: MessageDefinition[]): unknown {
  return defs
    .map((d) => ({
      name: d.name,
      definitions: d.definitions
        .filter((f) => !f.isConstant)
        .map((f) => ({
          name: f.name,
          type: f.type,
          isArray: f.isArray ?? false,
          arrayLength: f.arrayLength,
          arrayUpperBound: f.arrayUpperBound,
          upperBound: f.upperBound,
          isComplex: f.isComplex ?? false,
        })),
    }))
    .sort((a, b) => ((a.name ?? '') < (b.name ?? '') ? -1 : 1));
}

describe('describedDefinitions', () => {
  it('reads every installed description and checks it against the hash ROS computed', () => {
    for (const [name, { hash, description }] of Object.entries(INSTALLED)) {
      const found = describedDefinitions(description, hash);
      expect(found, name).toHaveProperty('sources');
      if (!('sources' in found)) continue;
      if (name.includes('/srv/')) {
        expect(found.sources.local(`${name}_Request`)?.source, name).toBe('robot');
        expect(found.sources.local(`${name}_Response`)?.defs, name).toBeDefined();
      } else {
        expect(found.sources.local(name)?.source, name).toBe('robot');
      }
    }
  });

  it('decodes as the bundled text of the same type does', () => {
    const bundle = new SchemaSources();
    for (const [name, { hash, description }] of Object.entries(INSTALLED)) {
      const found = describedDefinitions(description, hash);
      if (!('sources' in found)) throw new Error(`${name}: ${found.unreadable}`);
      const sides = name.includes('/srv/') ? [`${name}_Request`, `${name}_Response`] : [name];
      for (const side of sides) {
        const bundled = bundle.local(side, 'current');
        if (!bundled) continue; // not one of the bundled packages
        expect(fieldsOnly(found.sources.local(side)!.defs), side).toEqual(fieldsOnly(bundled.defs));
      }
    }
  });

  it('reads an empty message as the fieldless form', () => {
    const { hash, description } = INSTALLED['std_msgs/msg/Empty']!;
    const found = describedDefinitions(description, hash);
    if (!('sources' in found)) throw new Error(found.unreadable);
    expect(found.sources.local('std_msgs/msg/Empty')!.defs[0]!.definitions).toEqual([]);
  });

  it('refuses a description whose hash is not the one asked for', () => {
    const { description } = INSTALLED['geometry_msgs/msg/PoseStamped']!;
    const wrong = `RIHS01_${'0'.repeat(64)}`;
    const found = describedDefinitions(description, wrong);
    expect(found).toHaveProperty('unreadable');
    if (!('unreadable' in found)) return;
    expect(found.unreadable).toContain(wrong);
    expect(found.unreadable).toContain(INSTALLED['geometry_msgs/msg/PoseStamped']!.hash);
  });

  it('refuses a field type a .msg file cannot write, naming the field', () => {
    const description: TypeDescription = {
      type_description: {
        type_name: 'my_pkg/msg/Wide',
        fields: [field('value', 12)], // long double
      },
      referenced_type_descriptions: [],
    };
    const found = describedDefinitions(description, `RIHS01_${'0'.repeat(64)}`);
    expect(found).toEqual({
      unreadable: expect.stringContaining('my_pkg/msg/Wide field "value"'),
    });
  });

  it('refuses an action as a whole: no topic or service carries it', () => {
    const description: TypeDescription = {
      type_description: {
        type_name: 'my_pkg/action/Nav',
        fields: [field('goal', 1, 'my_pkg/action/Nav_Goal')],
      },
      referenced_type_descriptions: [
        { type_name: 'my_pkg/action/Nav_Goal', fields: [field('x', 11)] },
      ],
    };
    const found = describedDefinitions(description, `RIHS01_${'0'.repeat(64)}`);
    expect(found).toEqual({ unreadable: expect.stringContaining('my_pkg/action/Nav is') });
  });

  it('accepts the 64-bit capacities a CDR reader returns as bigint', () => {
    const { hash, description } = INSTALLED['sensor_msgs/msg/CameraInfo']!;
    const asBigint = JSON.parse(JSON.stringify(description), (k, v: unknown) =>
      (k === 'capacity' || k === 'string_capacity') && typeof v === 'number' ? BigInt(v) : v,
    ) as TypeDescription;
    expect(describedDefinitions(asBigint, hash)).toHaveProperty('sources');
  });
});

/**
 * `jazzy-action-type-descriptions.json` holds a Jazzy node's own replies
 * for the three hidden types of a `tf2_msgs/action/LookupTransform` server
 * (2026-12-07, `rmw_zenoh_cpp`, the hashes from the installed `.json`): a
 * client asks for these, never for the action as a whole.
 */
const ACTION_REPLIES: Record<string, { hash: string; description: TypeDescription }> = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL('../fixtures/rmw-zenoh/jazzy-action-type-descriptions.json', import.meta.url),
    ),
    'utf8',
  ),
);
const LOOKUP = 'tf2_msgs/action/LookupTransform';
/** The same action as a supplied text, to compare against. */
const LOOKUP_SUPPLIED = new SchemaSources({
  [LOOKUP]:
    'string target_frame\nstring source_frame\nbuiltin_interfaces/Time source_time\n' +
    'builtin_interfaces/Duration timeout\nbuiltin_interfaces/Time target_time\n' +
    'string fixed_frame\nbool advanced\n---\n' +
    'geometry_msgs/TransformStamped transform\ntf2_msgs/TF2Error error\n---\n',
  'tf2_msgs/msg/TF2Error': 'uint8 error\nstring error_string',
});

describe('describedDefinitions: an action server node', () => {
  const read = (name: string): SchemaSources => {
    const { hash, description } = ACTION_REPLIES[name]!;
    const found = describedDefinitions(description, hash);
    if (!('sources' in found)) throw new Error(`${name}: ${found.unreadable}`);
    return found.sources;
  };

  it.each([`${LOOKUP}_SendGoal`, `${LOOKUP}_GetResult`])(
    'reads %s as a service, both sides decoding as the supplied action text does',
    (service) => {
      const sources = read(service);
      for (const side of [`${service}_Request`, `${service}_Response`]) {
        const found = sources.local(side, 'current');
        expect(found?.source, side).toBe('robot');
        expect(fieldsOnly(found!.defs), side).toEqual(
          fieldsOnly(LOOKUP_SUPPLIED.local(side, 'current')!.defs),
        );
      }
    },
  );

  it('reads the feedback message, decoding as the supplied action text does', () => {
    const name = `${LOOKUP}_FeedbackMessage`;
    const found = read(name).local(name, 'current');
    expect(found?.source).toBe('robot');
    expect(fieldsOnly(found!.defs)).toEqual(
      fieldsOnly(LOOKUP_SUPPLIED.local(name, 'current')!.defs),
    );
  });

  it('refuses a type that reaches a type no field can hold, naming it', () => {
    const description: TypeDescription = {
      type_description: {
        type_name: 'my_pkg/msg/Plan',
        fields: [field('send', 1, 'my_pkg/action/Nav_SendGoal_Request')],
      },
      referenced_type_descriptions: [
        { type_name: 'my_pkg/action/Nav_SendGoal_Request', fields: [field('x', 11)] },
      ],
    };
    const found = describedDefinitions(description, `RIHS01_${'0'.repeat(64)}`);
    expect(found).toEqual({
      unreadable:
        'my_pkg/msg/Plan reaches my_pkg/action/Nav_SendGoal_Request, which is not a message',
    });
  });

  it("refuses an action part whose hash is not the robot's", () => {
    const { description } = ACTION_REPLIES[`${LOOKUP}_SendGoal`]!;
    const wrong = `RIHS01_${'0'.repeat(64)}`;
    expect(describedDefinitions(description, wrong)).toEqual({
      unreadable: expect.stringContaining(wrong),
    });
  });
});

describe('RobotDefinitions', () => {
  const POSE = INSTALLED['geometry_msgs/msg/PoseStamped']!;
  const reply = (over: Record<string, unknown> = {}) => ({
    successful: true,
    failure_reason: '',
    type_description: POSE.description,
    ...over,
  });

  it('asks a node once per type and hash, by its own service, and keeps the answer', async () => {
    const asked: [string, Record<string, unknown>][] = [];
    let settledCount = 0;
    const robot = new RobotDefinitions(
      async (service, request) => {
        asked.push([service, request]);
        return reply();
      },
      () => {
        // The answer is kept before the waiters are told.
        expect(
          robot.settled('geometry_msgs/msg/PoseStamped', POSE.hash, ['/ns/cam']),
        ).toBeDefined();
        settledCount++;
      },
    );
    expect(robot.settled('geometry_msgs/msg/PoseStamped', POSE.hash, ['/ns/cam'])).toBeUndefined();
    const [a, b] = await Promise.all([
      robot.lookup('geometry_msgs/msg/PoseStamped', POSE.hash, ['/ns/cam']),
      robot.lookup('geometry_msgs/msg/PoseStamped', POSE.hash, ['/ns/cam']),
    ]);
    expect(a).toBe(b);
    expect(asked).toEqual([
      [
        '/ns/cam/get_type_description',
        {
          type_name: 'geometry_msgs/msg/PoseStamped',
          type_hash: POSE.hash,
          include_type_sources: false,
        },
      ],
    ]);
    expect(robot.settled('geometry_msgs/msg/PoseStamped', POSE.hash, ['/ns/cam'])).toBe(a);
    expect(a).toHaveProperty('sources');
    expect(settledCount).toBe(1);
  });

  it('reads a reply of another shape as no description, not a throw', async () => {
    const robot = new RobotDefinitions(async () => ({ successful: true }));
    expect(await robot.lookup('geometry_msgs/msg/PoseStamped', POSE.hash, ['/a'])).toEqual({
      unreadable: expect.stringMatching(/^\/a: /),
    });
  });

  it('goes on to the next node when one fails, and names every reason when all do', async () => {
    const robot = new RobotDefinitions(async (service) => {
      if (service === '/a/get_type_description') throw new Error('Service "/a/..." not available');
      if (service === '/b/get_type_description') {
        return reply({
          successful: false,
          failure_reason: 'Type not currently in use by this node',
        });
      }
      return reply();
    });
    expect(
      await robot.lookup('geometry_msgs/msg/PoseStamped', POSE.hash, ['/a', '/b', '/c']),
    ).toHaveProperty('sources');
    const none = await robot.lookup('geometry_msgs/msg/Other', POSE.hash, ['/a', '/b']);
    expect(none).toEqual({
      unreadable: expect.stringMatching(/\/a: .*not available.*\/b: Type not currently in use/s),
    });
  });

  it('refuses a reply whose description does not hash to the type asked for', async () => {
    const robot = new RobotDefinitions(async () => reply());
    const wrong = `RIHS01_${'1'.repeat(64)}`;
    const answer = await robot.lookup('geometry_msgs/msg/PoseStamped', wrong, ['/a']);
    expect(answer).toEqual({ unreadable: expect.stringContaining(wrong) });
  });

  it('never asks for the type of the service it calls', async () => {
    let asked = 0;
    const robot = new RobotDefinitions(async () => {
      asked++;
      return reply();
    });
    const answer = await robot.lookup(
      'type_description_interfaces/srv/GetTypeDescription',
      POSE.hash,
      ['/a'],
    );
    expect(asked).toBe(0);
    expect(answer).toHaveProperty('unreadable');
  });

  it('asks every node at once, so one that never answers does not hold up the others', async () => {
    const asked: string[] = [];
    const robot = new RobotDefinitions((service) => {
      asked.push(service);
      if (service === '/c/get_type_description') return Promise.resolve(reply());
      return new Promise<Record<string, unknown>>(() => {});
    });
    const answer = robot.lookup('geometry_msgs/msg/PoseStamped', POSE.hash, ['/a', '/b', '/c']);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(asked).toEqual([
      '/a/get_type_description',
      '/b/get_type_description',
      '/c/get_type_description',
    ]);
    expect(await answer).toHaveProperty('sources');
  });

  it('asks a node the earlier lookup of the same type did not ask', async () => {
    const robot = new RobotDefinitions(async (service) => {
      if (service === '/a/get_type_description') throw new Error('Service "/a/..." not available');
      return reply();
    });
    expect(await robot.lookup('geometry_msgs/msg/PoseStamped', POSE.hash, ['/a'])).toHaveProperty(
      'unreadable',
    );
    expect(await robot.lookup('geometry_msgs/msg/PoseStamped', POSE.hash, ['/b'])).toHaveProperty(
      'sources',
    );
  });

  it('a lookup that joins one under way also asks its own nodes that one did not', async () => {
    const asked: string[] = [];
    let failA!: () => void;
    const robot = new RobotDefinitions((service) => {
      asked.push(service);
      if (service === '/a/get_type_description') {
        return new Promise((_, reject) => (failA = () => reject(new Error('timed out'))));
      }
      return Promise.resolve(reply());
    });
    const first = robot.lookup('geometry_msgs/msg/PoseStamped', POSE.hash, ['/a']);
    const joined = robot.lookup('geometry_msgs/msg/PoseStamped', POSE.hash, ['/a', '/b']);
    failA();
    expect(await first).toHaveProperty('unreadable');
    expect(await joined).toHaveProperty('sources');
    expect(asked).toEqual(['/a/get_type_description', '/b/get_type_description']);
  });

  it('names a refusal with no reason as no description', async () => {
    const robot = new RobotDefinitions(async () => ({ successful: false }));
    expect(await robot.lookup('geometry_msgs/msg/PoseStamped', POSE.hash, ['/a'])).toEqual({
      unreadable: '/a: no description',
    });
  });

  it('keeps one answer when a later lookup asks the nodes not asked before', async () => {
    const asked: string[] = [];
    const robot = new RobotDefinitions(async (service) => {
      asked.push(service);
      return { successful: false, failure_reason: 'not in use' };
    });
    await robot.lookup('geometry_msgs/msg/PoseStamped', POSE.hash, ['/a']);
    const both = await robot.lookup('geometry_msgs/msg/PoseStamped', POSE.hash, ['/a', '/b']);
    expect(asked).toEqual(['/a/get_type_description', '/b/get_type_description']);
    expect(both).toEqual({ unreadable: '/a: not in use; /b: not in use' });
    expect(robot.settled('geometry_msgs/msg/PoseStamped', POSE.hash, ['/a', '/b'])).toEqual(both);
  });

  it('asks a node that timed out again only after forgetTimeouts()', async () => {
    let calls = 0;
    const robot = new RobotDefinitions(async () => {
      calls++;
      if (calls === 1) throw new RobotAskTimeout('timed out after 5000ms');
      return reply();
    });
    const first = await robot.lookup('geometry_msgs/msg/PoseStamped', POSE.hash, ['/a']);
    expect(first).toEqual({ unreadable: '/a: timed out after 5000ms' });
    // Kept until the app acts: the client's refresh after an answer must not ask again.
    expect(robot.settled('geometry_msgs/msg/PoseStamped', POSE.hash, ['/a'])).toEqual(first);
    expect(await robot.lookup('geometry_msgs/msg/PoseStamped', POSE.hash, ['/a'])).toEqual(first);
    expect(calls).toBe(1);
    robot.forgetTimeouts();
    expect(robot.settled('geometry_msgs/msg/PoseStamped', POSE.hash, ['/a'])).toBeUndefined();
    expect(await robot.lookup('geometry_msgs/msg/PoseStamped', POSE.hash, ['/a'])).toHaveProperty(
      'sources',
    );
    expect(calls).toBe(2);
  });

  it('answers a lookup whose timed-out node was forgotten while it asked another node', async () => {
    let releaseB!: (r: Record<string, unknown>) => void;
    let aCalls = 0;
    const robot = new RobotDefinitions((service) => {
      if (service === '/a/get_type_description') {
        aCalls++;
        return aCalls === 1
          ? Promise.reject(new RobotAskTimeout('timed out after 5000ms'))
          : Promise.resolve(reply());
      }
      return new Promise<Record<string, unknown>>((resolve) => (releaseB = resolve));
    });
    await robot.lookup('geometry_msgs/msg/PoseStamped', POSE.hash, ['/a']);
    const both = robot.lookup('geometry_msgs/msg/PoseStamped', POSE.hash, ['/a', '/b']);
    robot.forgetTimeouts();
    releaseB({ successful: false, failure_reason: 'not in use' });
    expect(await both).toHaveProperty('sources');
    expect(aCalls).toBe(2);
  });

  it('keeps a refusal and an unavailable service through forgetTimeouts()', async () => {
    let calls = 0;
    const robot = new RobotDefinitions(async (service) => {
      calls++;
      if (service === '/a/get_type_description') throw new Error('Service "/a/..." not available');
      return { successful: false, failure_reason: 'not in use' };
    });
    await robot.lookup('geometry_msgs/msg/PoseStamped', POSE.hash, ['/a', '/b']);
    robot.forgetTimeouts();
    expect(robot.settled('geometry_msgs/msg/PoseStamped', POSE.hash, ['/a', '/b'])).toEqual({
      unreadable: expect.stringContaining('/b: not in use'),
    });
    expect(calls).toBe(2);
  });

  it('keeps no answer that settles after clear()', async () => {
    let release!: (r: Record<string, unknown>) => void;
    const onSettled = vi.fn();
    const robot = new RobotDefinitions(
      () => new Promise<Record<string, unknown>>((resolve) => (release = resolve)),
      onSettled,
    );
    const pending = robot.lookup('geometry_msgs/msg/PoseStamped', POSE.hash, ['/a']);
    robot.clear();
    release(reply());
    await pending;
    expect(robot.settled('geometry_msgs/msg/PoseStamped', POSE.hash, ['/a'])).toBeUndefined();
    expect(onSettled).not.toHaveBeenCalled();
  });
});

function field(name: string, typeId: number, nested = ''): DescribedType['fields'][number] {
  return {
    name,
    type: { type_id: typeId, capacity: 0, string_capacity: 0, nested_type_name: nested },
  };
}
