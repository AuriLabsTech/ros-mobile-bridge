// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

/**
 * The rules every transport shares for naming a robot's actions and their
 * types (ADR 0041). Foxglove and Zenoh read both from the `send_goal` service
 * an action server offers; rosbridge has its own route to the type, in
 * `rosbridgeActionType.ts`. Internal; not exported from the package.
 */

const SEND_GOAL = '/_action/send_goal';
const SEND_GOAL_TYPE = '_SendGoal';

/** The actions behind a robot's service names: one entry each, sorted. */
export function actionNames(services: Iterable<string>): string[] {
  const names = new Set<string>();
  for (const service of services) {
    if (service.endsWith(SEND_GOAL)) names.add(service.slice(0, -SEND_GOAL.length));
  }
  return [...names].sort();
}

/** The service whose type names the type of `action`. */
export function sendGoalService(action: string): string {
  return `${action}${SEND_GOAL}`;
}

/**
 * The action type behind the type of its `send_goal` service
 * (`my_robot/action/Dock_SendGoal` gives `my_robot/action/Dock`), or `null`
 * for a type that is not one.
 */
export function actionTypeOf(sendGoalType: string): string | null {
  if (!sendGoalType.endsWith(SEND_GOAL_TYPE)) return null;
  return sendGoalType.slice(0, -SEND_GOAL_TYPE.length) || null;
}

/** Whether ROS hides `name`: a part of it starts with an underscore. */
export function isHiddenName(name: string): boolean {
  return name.startsWith('_') || name.includes('/_');
}
