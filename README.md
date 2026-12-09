# Node-RED Simple OPC UA

Create and manage OPC UA servers and clients directly in Node-RED. Build a dynamic address space with a visual tree editor, exchange values, browse nodes, and connect OPC UA operations to your flows.

The server supports folders, objects, variables, reusable ObjectTypes, methods, alarms, historical data, and live tree updates. The client can read and write variables, browse servers, call methods, and subscribe to values and events. Both use shared configuration nodes for connections, security, and certificates.

Select multiple tags from a tree, choose where write values come from, and monitor server readiness during startup and address space updates.

### Server editor

![OPC UA server editor](./resources/editorServer.PNG)

### Client editor

![OPC UA client editor](./resources/editorClient.PNG)

## Nodes

| Node | Type | Purpose |
| --- | --- | --- |
| `opcua-server` | Flow node | Reads and writes server variables, updates the tree, and handles server events, methods, history, and sessions. |
| `opcua-server-config` | Configuration node | Owns a shared OPC UA server, its address space, security settings, users, and certificates. |
| `opcua-client` | Flow node | Reads, writes, browses, subscribes, calls methods, and reads history on an OPC UA server. |
| `opcua-client-config` | Configuration node | Manages a shared client connection and session. |

## OPC UA server

Create an `opcua-server-config` from the **Server** field of an `opcua-server` node. Configure the server name, port, security, users, and address space. Multiple `opcua-server` flow nodes can use the same configuration; the server runs in a separate process from Node-RED.

The tree editor supports folders, objects, variables, reusable ObjectTypes, methods, alarms, enumerations, and namespaces. The following is a small example:

```json
{
  "folders": [
    {
      "name": "Factory",
      "variables": [
        { "name": "Speed", "type": "Int32", "value": 0, "access": "readwrite" },
        { "name": "Running", "type": "Boolean", "value": false, "access": "readwrite" }
      ]
    }
  ],
  "objects": [],
  "objectsTypes": [],
  "enumerations": [],
  "nameSpaces": [{ "id": 2, "name": "urn:my:factory" }]
}
```

With generated NodeIds, the example variables are `ns=2;s=Factory.Speed` and `ns=2;s=Factory.Running`. Nodes may also use explicitly configured string or numeric NodeIds.

### Server modes

| Mode | Purpose |
| --- | --- |
| **Read / Write** | Read or write one or more server variables. |
| **Update Tree** | Synchronize the server address space with the tree in `msg.payload`. |
| **Server State** | Emit server lifecycle and readiness changes. |
| **Event / Events Server** | Fire an OPC UA event or stream server read, write, and alarm events. |
| **Status Server / Active Alarms** | Return a server snapshot or the active alarm list. |
| **Get Sessions / Delete Sessions** | List or close client sessions. |
| **Validate Login** | Validate a username and password against the configured server users. |
| **Method Input / Method Output** | Receive OPC UA method calls and return their results through a Node-RED flow. |
| **Read Historizing Input / Output** | Receive history-read requests and return historical samples from a Node-RED flow. |

### Select and read or write variables

In **Read** or **Write** mode, open **Select tag from tree** to add multiple variables. Choose **Identifier** as `NodeId` (default) or `Path`. The selector uses the tree saved in the server configuration; runtime-only tree updates do not change the editor's saved tree.

For **Write**, each selected variable can read its value from a separate `msg`, `flow`, or `global` property. When selected items are configured, an input without a non-empty array in `msg.payload` uses those items. A non-empty array in `msg.payload` takes precedence.

You can also supply an explicit batch. With **Identifier = NodeId**:

```js
// Read
msg.payload = [
    { name: "Speed", path: "ns=2;s=Factory.Speed" },
    { name: "Running", path: "ns=2;s=Factory.Running" }
];
return msg;
```

```js
// Write
msg.payload = [
    { name: "Speed", path: "ns=2;s=Factory.Speed", value: 120 },
    { name: "Running", path: "ns=2;s=Factory.Running", value: true }
];
return msg;
```

With **Identifier = Path**, use logical paths such as `Factory.Speed` in `path`. Successful batch operations return an array with each item's name, identifier, value, and status. The node reports failed items to a Node-RED Catch node.

### Server state and tree updates

A **Server State** node emits messages when its shared server changes state:

```json
{
  "topic": "MyServer",
  "payload": {
    "status": "running",
    "ready": true,
    "server": "MyServer",
    "endpoint": "opc.tcp://hostname:4840/"
  }
}
```

`status` can be `starting`, `updating`, `running`, or `error`. Use a Switch node on `msg.payload.ready` to trigger a flow when the server is ready. Read and write requests sent during startup or an update wait for that operation to finish.

For **Update Tree**, place the complete tree object in `msg.payload`. The update synchronizes the server with that tree: include every node that must remain available, including variables with numeric NodeIds. Nodes omitted from the new tree can be removed.

### Server data types

Built-in variable types include `Int16`, `UInt16`, `Int32`, `UInt32`, `Int64`, `Float`, `Boolean`, `String`, `ByteString`, and `LocalizedText`, as well as configured enumerations. Arrays and matrices are supported for applicable types. For example, `[[1, 2], [3, 4]]` defines a two-dimensional array.

For `Int64`, use a decimal string for values outside JavaScript's safe integer range. Server-node reads return safe values as numbers and larger values as decimal strings to preserve precision. OPC UA protocol values may also use the standard `[high, low]` representation.

### Security and certificates

The server configuration supports anonymous and username/password sessions, user groups, access permissions, security policies and modes, and trusted/rejected client certificate management. Certificates are stored under `simple_opcua/server/<serverName>` relative to the Node-RED flow directory. Use distinct server names for separate certificate stores.

## OPC UA client

Create an `opcua-client-config` from the **Connection** field of an `opcua-client` node. The configuration manages the server endpoint, security, authentication, connection behavior, and shared session. Client certificates are stored under `simple_opcua/client/<clientName>` relative to the Node-RED flow directory.

| Mode | Purpose |
| --- | --- |
| **Read / Write** | Batch read and write selected nodes; write resolves types when needed. |
| **Browse / Browse Recursive** | Browse the server address space from one or more NodeIds. |
| **Method** | Call OPC UA methods. |
| **Subscription** | Subscribe to value changes; sampling and publishing intervals have a 50 ms minimum. |
| **Events** | Subscribe to OPC UA events. |
| **Get Subscription ID** | Return the internal subscription ID. |
| **Read History** | Request historical values for selected nodes and a time range. |

Use the client browse tree to select items. In Write mode, configure a `msg`, `flow`, or `global` source for each selected variable. A non-empty array in `msg.payload` can also supply items directly.

## Support

If you find this project useful, please support its development:

<a href="https://buymeacoffee.com/vitormnm">
    <img src="./resources/bmc-button.svg" alt="Buy Me A Coffee" width="200">
</a>

[@vitormnm](https://vitormiao.com/) · [MIT License](./LICENSE)
