// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * REP-2011 type hashes (`RIHS01_...`), the segment of an rmw_zenoh key that
 * names a type's exact definition on Jazzy and later (ADR 0030 decision 7).
 *
 * `jazzy-type-hashes.json` holds the hash of every message type in the
 * bundled standard definitions. Its values are not captures: they were
 * computed by a separate port of `rosidl_generator_type_description`'s hash
 * rules, written in Python. Three of them were also seen on the wire from a
 * Jazzy robot (`std_msgs/msg/String`, `rcl_interfaces/msg/Log` and
 * `rcl_interfaces/msg/ParameterEvent`), and a Jazzy node accepted two more
 * (`sensor_msgs/msg/Range`, `geometry_msgs/msg/PoseStamped`) in a
 * `~/get_type_description` request, which looks a type up by its hash.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { type ReachedText, serviceTypeHash, typeHash } from '../../src/rmwZenoh/typeHash';
import { SchemaSources } from '../../src/schemaSources';

const JAZZY: Record<string, string> = JSON.parse(
  readFileSync(
    fileURLToPath(new URL('../fixtures/rmw-zenoh/jazzy-type-hashes.json', import.meta.url)),
    'utf8',
  ),
);

const NONE = new Map<string, ReachedText>();

describe('typeHash', () => {
  it('gives the three hashes a Jazzy robot put on the wire', () => {
    const sources = new SchemaSources();
    for (const name of [
      'std_msgs/msg/String',
      'rcl_interfaces/msg/Log',
      'rcl_interfaces/msg/ParameterEvent',
    ]) {
      expect(sources.local(name, 'current')?.typeHash?.(), name).toBe(JAZZY[name]);
    }
  });

  it('gives the Jazzy hash of every bundled message type', () => {
    const sources = new SchemaSources();
    const names = Object.keys(JAZZY);
    expect(names).toHaveLength(141);
    for (const name of names) {
      expect(sources.local(name, 'current')?.typeHash?.(), name).toBe(JAZZY[name]);
    }
  });

  it('tells byte from uint8, which the message parser reads alike', () => {
    expect(typeHash('std_msgs/msg/Byte', 'byte data', NONE)).toBe(JAZZY['std_msgs/msg/Byte']);
    expect(typeHash('std_msgs/msg/Byte', 'uint8 data', NONE)).not.toBe(JAZZY['std_msgs/msg/Byte']);
  });

  it('leaves out comments, constants and default values', () => {
    const plain = typeHash('my_robot/msg/Dock', 'int8 mode\nstring name', NONE);
    expect(
      typeHash(
        'my_robot/msg/Dock',
        '# a dock\nint8 MODE_IDLE = 0\nint8 mode 3 # the mode\nstring NAME="dock"\nstring name "home"',
        NONE,
      ),
    ).toBe(plain);
  });

  it('counts field names, which the wire never carries', () => {
    expect(typeHash('my_robot/msg/Dock', 'int8 mode', NONE)).not.toBe(
      typeHash('my_robot/msg/Dock', 'int8 state', NONE),
    );
  });

  it('tells a bounded sequence from an unbounded one, and both from an array', () => {
    const forms = ['int32[] v', 'int32[<=3] v', 'int32[3] v', 'string<=3 v', 'string v'];
    const hashes = new Set(forms.map((f) => typeHash('my_robot/msg/V', f, NONE)));
    expect(hashes.size).toBe(forms.length);
  });

  it('gives a message with no fields the one-member form ROS gives it', () => {
    expect(typeHash('std_msgs/msg/Empty', '', NONE)).toBe(JAZZY['std_msgs/msg/Empty']);
  });

  it('reads a time or duration as the builtin_interfaces type, however it is written', () => {
    const header = JAZZY['std_msgs/msg/Header'];
    expect(
      typeHash('std_msgs/msg/Header', 'builtin_interfaces/Time stamp\nstring frame_id', NONE),
    ).toBe(header);
    expect(typeHash('std_msgs/msg/Header', 'time stamp\nstring frame_id', NONE)).toBe(header);
  });

  it('names a referenced action part with its action kind, as ROS does', () => {
    // The JSON shape is the one the 141 bundled hashes above pin.
    const nested = (name: string): string =>
      `{"type_id": 1, "capacity": 0, "string_capacity": 0, "nested_type_name": "${name}"}`;
    const int32 = '{"type_id": 6, "capacity": 0, "string_capacity": 0, "nested_type_name": ""}';
    const json =
      '{"type_description": {"type_name": "my_pkg/msg/Plan", "fields": [{"name": "goal", ' +
      `"type": ${nested('my_pkg/action/Nav_Goal')}}]}, "referenced_type_descriptions": ` +
      `[{"type_name": "my_pkg/action/Nav_Goal", "fields": [{"name": "order", "type": ${int32}}]}]}`;
    const expected = `RIHS01_${createHash('sha256').update(json).digest('hex')}`;
    const refs = new Map([['my_pkg/Nav_Goal', { body: 'int32 order', kind: 'action' as const }]]);
    expect(typeHash('my_pkg/msg/Plan', 'my_pkg/Nav_Goal goal', refs)).toBe(expected);
  });

  it('gives the message parts of a supplied action a hash, and its service sides none', () => {
    const sources = new SchemaSources({
      'my_pkg/action/Nav': 'int32 order\n---\nbool ok\n---\nfloat32 progress',
    });
    const feedback = sources.local('my_pkg/action/Nav_FeedbackMessage');
    expect(feedback?.typeHash?.()).toBe(
      typeHash(
        'my_pkg/action/Nav_FeedbackMessage',
        'unique_identifier_msgs/UUID goal_id\nmy_pkg/Nav_Feedback feedback',
        new Map([
          ['unique_identifier_msgs/UUID', { body: 'uint8[16] uuid', kind: 'msg' as const }],
          ['my_pkg/Nav_Feedback', { body: 'float32 progress', kind: 'action' as const }],
        ]),
      ),
    );
    expect(sources.local('my_pkg/action/Nav_Goal')?.typeHash).toBeDefined();
    expect(sources.local('my_pkg/action/Nav_SendGoal_Request')?.typeHash).toBeUndefined();
  });

  it('returns null for a type that refers to one it was not given', () => {
    expect(typeHash('my_robot/msg/Dock', 'geometry_msgs/Pose pose', NONE)).toBeNull();
  });
});

/**
 * `jazzy-service-hashes.json` holds the hash ROS's own generator wrote for
 * every bundled service type and the two `std_srvs` types the integration
 * robot serves, read from the `.json` files a Jazzy install carries
 * (`share/<pkg>/srv/<Type>.json`). The integration suite checks the same
 * rules against the hashes in a Jazzy robot's `SS` tokens.
 */
const JAZZY_SERVICES: Record<string, string> = JSON.parse(
  readFileSync(
    fileURLToPath(new URL('../fixtures/rmw-zenoh/jazzy-service-hashes.json', import.meta.url)),
    'utf8',
  ),
);

describe('serviceTypeHash', () => {
  it("gives ROS's hash of a service from its two sides", () => {
    expect(
      serviceTypeHash('std_srvs/srv/SetBool', 'bool data', 'bool success\nstring message', NONE),
    ).toBe(JAZZY_SERVICES['std_srvs/srv/SetBool']);
    expect(serviceTypeHash('std_srvs/srv/Trigger', '', 'bool success\nstring message', NONE)).toBe(
      JAZZY_SERVICES['std_srvs/srv/Trigger'],
    );
  });

  it('counts both sides: a change in the response changes the hash', () => {
    expect(
      serviceTypeHash('std_srvs/srv/SetBool', 'bool data', 'bool success\nstring note', NONE),
    ).not.toBe(JAZZY_SERVICES['std_srvs/srv/SetBool']);
  });

  it('returns null for a side that refers to a type it was not given', () => {
    expect(serviceTypeHash('my_robot/srv/Go', 'geometry_msgs/Pose pose', '', NONE)).toBeNull();
  });

  it('gives the Jazzy hash of every bundled service, through the lookup a call makes', () => {
    const sources = new SchemaSources();
    const bundled = Object.keys(JAZZY_SERVICES).filter((n) => !n.startsWith('std_srvs/'));
    expect(bundled).toHaveLength(17);
    for (const name of bundled) {
      for (const side of ['Request', 'Response']) {
        const hash = JAZZY_SERVICES[name]!;
        const found = sources.local(
          `${name}_${side}`,
          'current',
          (f) => f.serviceTypeHash?.() === hash,
        );
        expect(found?.serviceTypeHash?.(), `${name}_${side}`).toBe(hash);
      }
    }
  });

  it('gives a supplied service the hash of its text, on both sides', () => {
    const sources = new SchemaSources({
      'std_srvs/srv/SetBool': '# set it\nbool data # the value\n---\nbool success\nstring message',
    });
    for (const side of ['Request', 'Response']) {
      expect(sources.local(`std_srvs/srv/SetBool_${side}`)?.serviceTypeHash?.()).toBe(
        JAZZY_SERVICES['std_srvs/srv/SetBool'],
      );
    }
  });

  it('hashes a supplied service whose other side refers to a standard type', () => {
    const sources = new SchemaSources({
      'my_robot/srv/Go': 'string name\n---\ngeometry_msgs/Pose pose',
      'my_robot/action/Nav': 'geometry_msgs/Pose target\n---\nbool ok\n---\nfloat32 progress',
    });
    for (const [request, response] of [
      ['my_robot/srv/Go_Request', 'my_robot/srv/Go_Response'],
      ['my_robot/action/Nav_SendGoal_Request', 'my_robot/action/Nav_SendGoal_Response'],
    ] as const) {
      const fromResponse = sources.local(response, 'current')?.serviceTypeHash?.();
      expect(fromResponse, response).toMatch(/^RIHS01_[0-9a-f]{64}$/);
      expect(sources.local(request, 'current')?.serviceTypeHash?.(), request).toBe(fromResponse);
    }
    // Without the standard texts (Foxglove, rosbridge) the side still reads.
    expect(sources.local('my_robot/srv/Go_Request')?.defs).toBeDefined();
  });

  it('reads the types a supplied service refers to from the other supplied texts', () => {
    const sources = new SchemaSources({
      'my_robot/msg/Mode': 'uint8 id',
      'my_robot/srv/Set': 'Mode mode\n---\nbool ok',
    });
    expect(sources.local('my_robot/srv/Set_Response')?.serviceTypeHash?.()).toBe(
      serviceTypeHash(
        'my_robot/srv/Set',
        'my_robot/Mode mode',
        'bool ok',
        new Map([['my_robot/Mode', { body: 'uint8 id', kind: 'msg' as const }]]),
      ),
    );
  });
});
