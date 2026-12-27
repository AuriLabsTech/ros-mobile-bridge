// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * After every integration file the suite looks for processes the file left
 * on a ROS domain other than the fixture's. The cases call the parser that
 * reads what `grep -azH` prints for `/proc/<pid>/environ`, so they need no
 * container.
 */

import { describe, it, expect } from 'vitest';
import { FIXTURE_DOMAIN, otherDomains } from './integration/helpers/fixture';

const line = (pid: number, domain: string) => `/proc/${pid}/environ:ROS_DOMAIN_ID=${domain}\0`;

describe('integration fixture otherDomains', () => {
  it("groups the processes of every domain but the fixture's", () => {
    const out = line(7, FIXTURE_DOMAIN) + line(41, '18') + line(52, '3') + line(43, '18');
    expect(otherDomains(out)).toEqual(
      new Map([
        ['18', ['41', '43']],
        ['3', ['52']],
      ]),
    );
  });

  it('finds none when every process is on the fixture domain', () => {
    expect(otherDomains(line(1, FIXTURE_DOMAIN) + line(7, FIXTURE_DOMAIN)).size).toBe(0);
    expect(otherDomains('').size).toBe(0);
  });

  it('counts an empty domain id as domain 0, as ROS does', () => {
    expect(otherDomains(line(9, ''))).toEqual(new Map([['0', ['9']]]));
  });
});
