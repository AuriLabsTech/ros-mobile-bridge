"""The stock rosbridge launch file inside the namespace `robot1`, on port 9091.

rosapiName.test.ts starts it, on a ROS domain of its own: on the fixture's
domain the client would find the other bridge's rosapi at `/rosapi/` first.

The namespace is pushed around the launch file, not passed to it: Humble's has
no `namespace` argument. The two *_in_new_thread arguments are entrypoint.sh's,
for the reason given there.
"""

from ament_index_python.packages import get_package_share_directory
from launch import LaunchDescription
from launch.actions import GroupAction, IncludeLaunchDescription
from launch.launch_description_sources import AnyLaunchDescriptionSource
from launch_ros.actions import PushRosNamespace

STOCK = (
    get_package_share_directory("rosbridge_server")
    + "/launch/rosbridge_websocket_launch.xml"
)


def generate_launch_description():
    return LaunchDescription([
        GroupAction([
            PushRosNamespace("robot1"),
            IncludeLaunchDescription(
                AnyLaunchDescriptionSource(STOCK),
                launch_arguments={
                    "port": "9091",
                    "call_services_in_new_thread": "true",
                    "send_action_goals_in_new_thread": "true",
                }.items(),
            ),
        ])
    ])
