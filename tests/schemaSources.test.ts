// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * `SchemaSources.local`: the library-held definitions both clients fall
 * back to when the robot sends no schema text (ADR 0030 amendment 7.1).
 */

import { describe, it, expect } from 'vitest';
import { SchemaSources } from '../src/schemaSources';

describe('SchemaSources.local', () => {
  it('finds a bundled service request side by its 3-part name', () => {
    const found = new SchemaSources().local('rcl_interfaces/srv/GetParameters_Request');
    expect(found?.name).toBe('rcl_interfaces/srv/GetParameters_Request');
    expect(found?.kind).toBe('srv');
    expect(found?.source).toBe('bundled');
    expect(found?.defs[0]?.definitions.map((f) => f.name)).toEqual(['names']);
  });

  it('finds the response side and names it in three parts from a 2-part name', () => {
    const found = new SchemaSources().local('rcl_interfaces/GetParameters_Response');
    expect(found?.name).toBe('rcl_interfaces/srv/GetParameters_Response');
    expect(found?.defs[0]?.definitions.map((f) => f.name)).toEqual(['values']);
  });

  it('does not match a name whose kind is not srv', () => {
    expect(new SchemaSources().local('rcl_interfaces/msg/GetParameters_Request')).toBeNull();
    expect(new SchemaSources().local('action_msgs/action/CancelGoal_Request')).toBeNull();
  });

  it('answers null for a service outside the bundle and for a bare service name', () => {
    const sources = new SchemaSources();
    expect(sources.local('std_srvs/srv/SetBool_Request')).toBeNull();
    expect(sources.local('rcl_interfaces/srv/GetParameters')).toBeNull();
    expect(sources.local('GetParameters_Request')).toBeNull();
  });

  it('parses each name once', () => {
    const sources = new SchemaSources();
    const first = sources.local('action_msgs/srv/CancelGoal_Request');
    expect(sources.local('action_msgs/srv/CancelGoal_Request')).toBe(first);
  });
});

const fieldsOf = (found: ReturnType<SchemaSources['local']>): string[] =>
  (found?.defs[0]?.definitions ?? []).map((f) => `${f.type} ${f.name}`);

describe('SchemaSources.local with supplied schema texts', () => {
  const POINT = 'float64 x\nfloat64 y\nfloat64 z';

  it('answers a supplied message type', () => {
    const sources = new SchemaSources({ 'my_robot/msg/Dock': 'bool fast\nint32 bay' });
    const found = sources.local('my_robot/msg/Dock');
    expect(found).toMatchObject({ name: 'my_robot/msg/Dock', kind: 'msg', source: 'supplied' });
    expect(fieldsOf(found)).toEqual(['bool fast', 'int32 bay']);
  });

  it('resolves a nested type from another supplied text', () => {
    const sources = new SchemaSources({
      'my_robot/msg/Dock': 'geometry_msgs/Point target\nbool fast',
      'geometry_msgs/msg/Point': POINT,
    });
    const found = sources.local('my_robot/msg/Dock');
    expect(fieldsOf(found)).toEqual(['geometry_msgs/Point target', 'bool fast']);
    const point = found?.defs.find((d) => d.name === 'geometry_msgs/Point');
    expect(point?.definitions.map((f) => f.name)).toEqual(['x', 'y', 'z']);
  });

  it('reads a text with Windows line endings as it reads the same text with \\n', () => {
    const sources = new SchemaSources({
      'my_robot/msg/Dock': 'Point target\r\nbool fast\r\n',
      'my_robot/msg/Point': 'float64 x\r\nfloat64 y\r\n',
      'my_robot/srv/StartDock': 'Point at\r\n---\r\nbool ok\r\n',
    });
    const found = sources.local('my_robot/msg/Dock');
    expect(fieldsOf(found)).toEqual(['my_robot/Point target', 'bool fast']);
    const point = found?.defs.find((d) => d.name === 'my_robot/Point');
    expect(point?.definitions.map((f) => f.name)).toEqual(['x', 'y']);
    expect(fieldsOf(sources.local('my_robot/srv/StartDock_Request'))).toEqual([
      'my_robot/Point at',
    ]);
    expect(fieldsOf(sources.local('my_robot/srv/StartDock_Response'))).toEqual(['bool ok']);
  });

  it('names the right line when it refuses a text with Windows line endings', () => {
    expect(() => new SchemaSources({ 'my_robot/msg/Dock': 'bool a\r\nfloat65 b\r\n' })).toThrow(
      /"my_robot\/msg\/Dock", line 2/,
    );
    expect(() => new SchemaSources({ 'my_robot/msg/Dock': 'bool a\r\n---\r\nbool b' })).toThrow(
      /"my_robot\/msg\/Dock", line 2: a message has no "---" line/,
    );
  });

  it('gives both sides of a supplied service, by 3-part and 2-part name', () => {
    const sources = new SchemaSources({ 'my_robot/srv/StartDock': 'int32 bay\n---\nbool ok' });
    expect(sources.local('my_robot/srv/StartDock_Request')).toMatchObject({ kind: 'srv' });
    expect(fieldsOf(sources.local('my_robot/srv/StartDock_Request'))).toEqual(['int32 bay']);
    expect(fieldsOf(sources.local('my_robot/StartDock_Response'))).toEqual(['bool ok']);
    expect(sources.local('my_robot/StartDock_Response')?.name).toBe(
      'my_robot/srv/StartDock_Response',
    );
  });

  it('gives an action its three parts and the types ROS 2 derives from them', () => {
    const sources = new SchemaSources({
      'my_robot/action/Dock': 'int32 bay\n---\nbool ok\n---\nfloat32 progress',
    });
    expect(fieldsOf(sources.local('my_robot/action/Dock_Goal'))).toEqual(['int32 bay']);
    expect(fieldsOf(sources.local('my_robot/action/Dock_Result'))).toEqual(['bool ok']);
    expect(fieldsOf(sources.local('my_robot/action/Dock_Feedback'))).toEqual(['float32 progress']);
    expect(fieldsOf(sources.local('my_robot/action/Dock_SendGoal_Request'))).toEqual([
      'unique_identifier_msgs/UUID goal_id',
      'my_robot/Dock_Goal goal',
    ]);
    expect(fieldsOf(sources.local('my_robot/action/Dock_SendGoal_Response'))).toEqual([
      'bool accepted',
      'time stamp',
    ]);
    expect(fieldsOf(sources.local('my_robot/action/Dock_GetResult_Request'))).toEqual([
      'unique_identifier_msgs/UUID goal_id',
    ]);
    expect(fieldsOf(sources.local('my_robot/action/Dock_GetResult_Response'))).toEqual([
      'int8 status',
      'my_robot/Dock_Result result',
    ]);
    expect(fieldsOf(sources.local('my_robot/action/Dock_FeedbackMessage'))).toEqual([
      'unique_identifier_msgs/UUID goal_id',
      'my_robot/Dock_Feedback feedback',
    ]);
  });

  it('reads a supplied text before the bundle', () => {
    const sources = new SchemaSources({
      'rcl_interfaces/srv/GetParameters': 'string[] names\nbool extra\n---\nbool ok',
    });
    const found = sources.local('rcl_interfaces/srv/GetParameters_Request');
    expect(found?.source).toBe('supplied');
    expect(fieldsOf(found)).toEqual(['string names', 'bool extra']);
  });

  it('does not match a supplied name under another kind', () => {
    const sources = new SchemaSources({ 'my_robot/msg/Dock': 'bool fast' });
    expect(sources.local('my_robot/srv/Dock')).toBeNull();
    expect(sources.local('my_robot/Dock')?.name).toBe('my_robot/msg/Dock');
  });

  describe('refuses at construction', () => {
    const build = (texts: Record<string, string>) => () => new SchemaSources(texts);

    it('a key that is not a 3-part msg, srv or action name', () => {
      expect(build({ 'my_robot/Dock': 'bool fast' })).toThrow(TypeError);
      expect(build({ 'my_robot/Dock': 'bool fast' })).toThrow(/"my_robot\/Dock".*3-part/);
      expect(build({ 'my_robot/idl/Dock': 'bool fast' })).toThrow(/"my_robot\/idl\/Dock"/);
    });

    it('a line that does not parse, naming the key and the line', () => {
      expect(build({ 'my_robot/msg/Dock': 'bool fast\nthis is not valid\nint32 bay' })).toThrow(
        /"my_robot\/msg\/Dock", line 2/,
      );
    });

    it('a misspelt primitive, with a hint', () => {
      expect(build({ 'my_robot/msg/Dock': 'bool fast\nfloat65 speed' })).toThrow(
        /"my_robot\/msg\/Dock", line 2.*"float65".*capital letter/,
      );
    });

    it('a line counted across the whole service file', () => {
      expect(
        build({ 'my_robot/srv/StartDock': 'int32 bay\n---\nbool ok\nnot valid here' }),
      ).toThrow(/"my_robot\/srv\/StartDock", line 4/);
    });

    it('a service without exactly one --- line', () => {
      expect(build({ 'my_robot/srv/StartDock': 'int32 bay' })).toThrow(/one "---" line/);
      expect(build({ 'my_robot/srv/StartDock': 'int32 a\n---\nint32 b\n---\nint32 c' })).toThrow(
        /one "---" line/,
      );
    });

    it('a --- line in a message, naming the line', () => {
      expect(build({ 'my_robot/msg/Dock': 'int32 a\n---\nint32 b' })).toThrow(
        /"my_robot\/msg\/Dock", line 2.*message/,
      );
    });

    it('an action without exactly two --- lines', () => {
      expect(build({ 'my_robot/action/Dock': 'int32 bay\n---\nbool ok' })).toThrow(
        /two "---" lines/,
      );
    });
  });

  describe('resolving the types a text refers to, as ROS does', () => {
    it('resolves a reference written in three parts', () => {
      const sources = new SchemaSources({
        'my_robot/msg/Dock': 'geometry_msgs/msg/Point target',
        'geometry_msgs/msg/Point': POINT,
      });
      const found = sources.local('my_robot/msg/Dock');
      expect(found?.defs.find((d) => d.name === 'geometry_msgs/Point')).toBeDefined();
    });

    it("reads a short name in the file's own package", () => {
      const sources = new SchemaSources({
        'my_robot/msg/Dock': 'int32 x',
        'other/msg/Dock': 'int32 y',
        'my_robot/srv/StartDock': 'Dock dock\n---\nbool ok',
      });
      const found = sources.local('my_robot/srv/StartDock_Request');
      expect(fieldsOf(found)).toEqual(['my_robot/Dock dock']);
      const dock = found?.defs.find((d) => d.name === 'my_robot/Dock');
      expect(dock?.definitions.map((f) => f.name)).toEqual(['x']);
    });

    it('does not read a short name from another package', () => {
      const warnings: string[] = [];
      const sources = new SchemaSources(
        { 'other/msg/Dock': 'int32 y', 'my_robot/srv/StartDock': 'Dock dock\n---\nbool ok' },
        (line) => warnings.push(line),
      );
      expect(sources.local('my_robot/srv/StartDock_Request')).toBeNull();
      expect(warnings[0]).toMatch(/my_robot\/Dock/);
    });

    it('reads Header as std_msgs/Header', () => {
      const sources = new SchemaSources({
        'my_robot/msg/Stamped': 'Header header\nint32 v',
        'std_msgs/msg/Header': 'builtin_interfaces/Time stamp\nstring frame_id',
      });
      expect(fieldsOf(sources.local('my_robot/msg/Stamped'))).toEqual([
        'std_msgs/Header header',
        'int32 v',
      ]);
    });

    it('keeps a type that does not need the missing one', () => {
      const sources = new SchemaSources(
        { 'my_robot/msg/Dock': 'geometry_msgs/Point target', 'my_robot/srv/Ping': '---\nbool ok' },
        () => {},
      );
      expect(fieldsOf(sources.local('my_robot/srv/Ping_Response'))).toEqual(['bool ok']);
      expect(sources.local('my_robot/msg/Dock')).toBeNull();
    });

    it('names a missing type in the form it was written, qualified', () => {
      const warnings: string[] = [];
      const sources = new SchemaSources(
        { 'my_robot/msg/Dock': 'geometry_msgs/msg/Point target' },
        (line) => warnings.push(line),
      );
      sources.local('my_robot/msg/Dock');
      expect(warnings[0]).toMatch(/refers to "geometry_msgs\/msg\/Point"/);
    });

    it('refuses a message and an action part that share a name, naming both keys', () => {
      expect(
        () =>
          new SchemaSources({
            'my_robot/msg/Nav_Goal': 'float64 a',
            'my_robot/action/Nav': 'float64 b\n---\nbool ok\n---\nfloat32 p',
          }),
      ).toThrow(/"my_robot\/msg\/Nav_Goal".*"my_robot\/action\/Nav"/);
    });

    it('matches a 2-part service side only to a service or action type', () => {
      const sources = new SchemaSources({
        'rcl_interfaces/msg/GetParameters_Request': 'int32 z',
      });
      expect(sources.local('rcl_interfaces/GetParameters_Request')?.source).toBe('bundled');
    });
  });

  describe('a type supplied nowhere', () => {
    it('is not refused at construction', () => {
      expect(
        () => new SchemaSources({ 'my_robot/msg/Dock': 'geometry_msgs/Point p' }),
      ).not.toThrow();
    });

    it('answers as if nothing were supplied and warns once naming it', () => {
      const warnings: string[] = [];
      const sources = new SchemaSources(
        { 'my_robot/msg/Dock': 'geometry_msgs/Point target' },
        (line) => warnings.push(line),
      );
      expect(sources.local('my_robot/msg/Dock')).toBeNull();
      expect(sources.local('my_robot/msg/Dock')).toBeNull();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(/my_robot\/msg\/Dock.*geometry_msgs\/Point/);
    });

    it('falls through to the bundle for a bundled name', () => {
      const sources = new SchemaSources(
        { 'rcl_interfaces/srv/GetParameters': 'my_pkg/Missing m\n---\nbool ok' },
        () => {},
      );
      expect(sources.local('rcl_interfaces/srv/GetParameters_Request')?.source).toBe('bundled');
    });
  });
});
