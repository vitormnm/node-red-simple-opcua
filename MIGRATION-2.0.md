# Version 2.0 server migration

Version 2.0 has two flow nodes, `opcua-server` and `opcua-client`, and their respective configuration nodes. Existing flows containing `opc-ua-server` or `opcua-server-io` must be migrated before deployment; they are not converted automatically.

1. Create an `opcua-server-config` configuration node and copy the original server settings, security credentials, users, groups, certificates server name, and tree JSON into it. Keep the server name to reuse its existing certificate directory.
2. Replace each `opcua-server-io` with an `opcua-server` node referencing that configuration node. Copy its mode, identifier type, method name, and event interval. Select the tags from the tree; both logical paths and NodeIds are available. Connect the same wires.
3. If the previous `opc-ua-server` received tree updates from a flow, replace it with an `opcua-server` node in **Update Tree** mode referencing the same configuration. Its input accepts the existing tree JSON in `msg.payload` and reports update status on its output.
4. Deploy and check each read, write, method, historical data and event flow. The tag selector uses the saved configuration tree; runtime-only changes to the address space are not reflected in that editor selector.

To wait for the server, add an `opcua-server` node in **Server State** mode and connect it to a Switch node testing `msg.payload.ready`. The node emits `starting`, `updating`, `running`, and `error` states. A `running` message has `ready: true`; use it to trigger operations after the initial startup or a successful tree update. Reads and writes sent while startup or an update is in progress are also held until the operation finishes.

An **Update Tree** message replaces the desired tree, rather than merging it. Include every node that must remain available, including variables with numeric NodeIds, in each tree sent to the server.

Server configurations are associated with flow nodes by Node-RED configuration node ID, so servers with the same display name do not share the routing reference. Servers sharing a name still share their certificate directory; use distinct names when separate certificate stores are needed. Existing administrative certificate and server-list endpoints remain available.
