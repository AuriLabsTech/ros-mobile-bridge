// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * The standard definitions a Zenoh client reads when the robot sends no
 * schema text (ADR 0030 decision 7, amendment 7.1): the 14 standard
 * packages, Zenoh only, with the Humble texts where Humble differs.
 */

import { describe, it, expect } from 'vitest';
import { SchemaSources } from '../src/schemaSources';
import { HUMBLE_VARIANTS, STANDARD_DEFINITIONS } from '../src/standardDefinitions';

const fieldsOf = (found: ReturnType<SchemaSources['local']>): string[] =>
  (found?.defs[0]?.definitions ?? [])
    .filter((f) => !f.isConstant)
    .map((f) => `${f.type} ${f.name}`);

describe('SchemaSources.local with the standard definitions', () => {
  it('is not read unless the caller asks for it', () => {
    expect(new SchemaSources().local('geometry_msgs/msg/Twist')).toBeNull();
  });

  it('finds a message with every type it reaches', () => {
    const found = new SchemaSources().local('geometry_msgs/msg/TwistStamped', 'current');
    expect(found?.source).toBe('bundled');
    expect(found?.kind).toBe('msg');
    expect(found?.name).toBe('geometry_msgs/msg/TwistStamped');
    expect(fieldsOf(found)).toEqual(['std_msgs/Header header', 'geometry_msgs/Twist twist']);
    expect(found?.defs.map((d) => d.name)).toEqual(
      expect.arrayContaining(['std_msgs/Header', 'geometry_msgs/Twist', 'geometry_msgs/Vector3']),
    );
  });

  it('gives Humble the Range without variance, and later distros the one with it', () => {
    const sources = new SchemaSources();
    expect(fieldsOf(sources.local('sensor_msgs/msg/Range', 'current'))).toContain(
      'float32 variance',
    );
    expect(fieldsOf(sources.local('sensor_msgs/msg/Range', 'humble'))).not.toContain(
      'float32 variance',
    );
  });

  it('resolves a type that embeds a Humble variant with the Humble text', () => {
    // MarkerArray embeds Marker, whose ARROW_STRIP constant came after Humble.
    const sources = new SchemaSources();
    const markerIn = (variant: 'current' | 'humble') =>
      sources
        .local('visualization_msgs/msg/MarkerArray', variant)
        ?.defs.find((d) => d.name === 'visualization_msgs/Marker')
        ?.definitions.map((f) => f.name);
    expect(markerIn('current')).toContain('ARROW_STRIP');
    expect(markerIn('humble')).not.toContain('ARROW_STRIP');
  });

  it('finds service sides and action parts', () => {
    const sources = new SchemaSources();
    expect(fieldsOf(sources.local('nav_msgs/srv/GetMap_Response', 'current'))).toEqual([
      'nav_msgs/OccupancyGrid map',
    ]);
    expect(sources.local('tf2_msgs/action/LookupTransform_Goal', 'current')?.kind).toBe('action');
  });

  it('lets a supplied schema text win over a standard one', () => {
    const sources = new SchemaSources({ 'geometry_msgs/msg/Twist': 'float64 speed' });
    expect(sources.local('geometry_msgs/msg/Twist', 'current')?.source).toBe('supplied');
  });

  it('reads a supplied text for a type nested inside a standard one', () => {
    const sources = new SchemaSources({
      'std_msgs/msg/Header': 'builtin_interfaces/Time stamp\nstring frame_id\nuint32 seq',
    });
    const header = sources
      .local('geometry_msgs/msg/PoseStamped', 'current')
      ?.defs.find((d) => d.name === 'std_msgs/Header');
    expect(header?.definitions.map((f) => f.name)).toContain('seq');
  });

  it('answers null for a type outside the 14 packages', () => {
    expect(new SchemaSources().local('my_robot/msg/Dock', 'current')).toBeNull();
  });

  it('parses each name once per variant', () => {
    const sources = new SchemaSources();
    const first = sources.local('sensor_msgs/msg/LaserScan', 'current');
    expect(sources.local('sensor_msgs/msg/LaserScan', 'current')).toBe(first);
  });

  it('parses every standard file, on both variants', () => {
    const sources = new SchemaSources();
    const failed: string[] = [];
    for (const variant of ['current', 'humble'] as const) {
      for (const key of Object.keys(STANDARD_DEFINITIONS)) {
        const names = key.includes('/srv/')
          ? [`${key}_Request`, `${key}_Response`]
          : key.includes('/action/')
            ? [`${key}_Goal`, `${key}_Result`, `${key}_Feedback`]
            : [key];
        for (const name of names) {
          if (!sources.local(name, variant)) failed.push(`${variant} ${name}`);
        }
      }
    }
    expect(failed).toEqual([]);
  });

  it('holds the 162 Jazzy files of the 14 packages, the 7 of the description service, and the five Humble variants', () => {
    expect(Object.keys(STANDARD_DEFINITIONS)).toHaveLength(169);
    expect(
      Object.keys(STANDARD_DEFINITIONS).filter((k) => k.startsWith('type_description_interfaces/')),
    ).toHaveLength(7);
    expect(Object.keys(HUMBLE_VARIANTS).sort()).toEqual([
      'rcl_interfaces/msg/Log',
      'sensor_msgs/msg/BatteryState',
      'sensor_msgs/msg/NavSatStatus',
      'sensor_msgs/msg/Range',
      'visualization_msgs/msg/Marker',
    ]);
  });
});
