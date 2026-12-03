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
