// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * The integration fixture's `stopInBridge` puts a pattern's first character
 * in a character class, so pkill does not match its own shell. A pattern
 * already written that way (`[r]os2 ...`) would be bracketed twice, match
 * only the literal text `[r]os2`, and stop nothing: the processes would run
 * on for the rest of the suite. The cases call the pattern builder
 * `stopInBridge` runs first, so a regression fails here instead of reaching
 * Docker.
 */

import { describe, it, expect } from 'vitest';
import { stopPattern } from './integration/helpers/fixture';

describe('integration fixture stopInBridge pattern', () => {
  it('puts the first character in a class', () => {
    expect(stopPattern('ros2 topic echo /t ')).toBe('[r]os2 topic echo /t ');
  });

  it('matches the process the plain pattern names, not its own command line', () => {
    const re = new RegExp(stopPattern('ros2 topic echo /t '));
    expect(
      re.test('/usr/bin/python3 /opt/ros/jazzy/bin/ros2 topic echo /t geometry_msgs/msg/Twist'),
    ).toBe(true);
    expect(re.test(`pkill -f -- "${stopPattern('ros2 topic echo /t ')}"`)).toBe(false);
  });

  it('refuses a pattern that already starts with a class', () => {
    expect(() => stopPattern('[r]os2 topic echo /t ')).toThrow(/already/);
  });

  it('refuses an empty pattern, which would stop every process', () => {
    expect(() => stopPattern('')).toThrow(/empty/);
  });
});
