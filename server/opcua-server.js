"use strict";

module.exports = function (RED) {
    const registry = require("./opcua-server-registry");
    const { parseSelectedItems, buildSelectedMessage } = require("./lib/opcua-server-selection");

    RED.httpAdmin.get("/opcua-server-io/servers", RED.auth.needsPermission("flows.read"), function (req, res) {
        try {
            res.json(registry.listActiveServers());

        } catch (error) {
            res.status(500).json({ error: error.message });
        }
    });


    const path = require("path");
    RED.httpAdmin.get("/opcua-server-resource/picker.js", function (req, res) {
        res.sendFile(path.join(__dirname, "view", "opcua-server-picker.js"));
    });






    function OpcUaServerNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;


        node.name = (config.name || "").trim();
        node.serverRef = (config.serverRef || "").trim();
        node.serverConfig = RED.nodes.getNode(node.serverRef);
        node.mode = config.mode || "read";
        node.identifierType = config.identifierType === "path" ? "path" : "nodeId";
        node.tagPath = (config.tagPath || "").trim();
        node.tagNodeId = (config.tagNodeId || "").trim();
        node.selectedItems = parseSelectedItems(config.selectedItems);
        node.methodName = (config.methodName || "").trim();
        node.intervalMs = normalizeInterval(config.intervalMs);
        node._childListenerAttached = false;
        node._attachedChild = null;
        node._childListenerRetry = null;
        node._pendingDoneCallbacks = new Map();
        node._pendingMessages = new Map();

        if (node.mode === "server-state" && node.serverConfig) {
            let delivered = false;
            node._serverStateHandler = function (state) {
                delivered = true;
                node.status({ fill: state.ready ? "green" : (state.status === "error" ? "red" : "yellow"),
                    shape: state.ready ? "dot" : "ring", text: state.status });
                node.send({ topic: state.server || "", payload: Object.assign({}, state) });
            };
            node.serverConfig.on("opcua-server-state", node._serverStateHandler);
            setImmediate(function () {
                if (!delivered && node._serverStateHandler && node.serverConfig.serverState) {
                    node._serverStateHandler(node.serverConfig.serverState);
                }
            });
        }

        const handler = (msg) => {
            onMessage(msg, node);
        };
        node._messageHandler = handler;

        attachChildListener(node, handler);
        ensureChildListener(node, handler);

        if (node.mode === "method-input") {
            registerMethodInput(node);
        }
        if (node.mode === "read-historizing-input") {
            registerHistorizingInput(node);
        }
        if (node.mode === "events") {
            registerEvents(node, { throwOnError: false, waitForServer: true, timeoutMs: 5000, silentOnError: true });
        }
        if (node.mode === "status") {
            requestSnapshot(node, null, { throwOnError: false, waitForServer: true, timeoutMs: 5000, silentOnError: true });
        }
        if (node.mode === "getSessions") {
            requestSessions(node, null, { throwOnError: false, waitForServer: true, timeoutMs: 5000, silentOnError: true });
        }


        node.on("input", async function (msg, send, done) {
            try {
                send = send || function () {
                    node.send.apply(node, arguments);
                };

                if (msg && msg._msgid) {
                    node._pendingDoneCallbacks.set(msg._msgid, done);
                    node._pendingMessages.set(msg._msgid, msg);
                }

                if (node.mode === "update") {
                    await sendToChild(node, { type: "updateServer", msg: msg, nodeId: node.id }, { waitForServer: true });
                    if (done) done();
                    if (msg && msg._msgid) { node._pendingDoneCallbacks.delete(msg._msgid); node._pendingMessages.delete(msg._msgid); }
                }
                else if (node.mode === "read") {
                    await handleRead(node, msg, send);
                }
                else if (node.mode === "write") {
                    await handleWrite(node, msg, send);
                }
                else if (node.mode === "event") {
                    await handleEvent(node, msg, send);
                }
                else if (node.mode === "activeAlarms") {
                    await handleActiveAlarms(node, msg, send);
                }
                else if (node.mode === "method-output") {
                    await handleMethodOutput(node, msg, send);
                    done();
                    if (msg && msg._msgid) {
                        node._pendingDoneCallbacks.delete(msg._msgid);
                    }
                }
                else if (node.mode === "read-historizing-output") {
                    await handleHistorizingOutput(node, msg, send);
                    done();
                    if (msg && msg._msgid) {
                        node._pendingDoneCallbacks.delete(msg._msgid);
                    }
                }
                else if (node.mode === "events") {
                    await registerEvents(node, { waitForServer: true, timeoutMs: 5000 });
                    done();
                    if (msg && msg._msgid) {
                        node._pendingDoneCallbacks.delete(msg._msgid);
                    }
                }
                else if (node.mode === "status") {
                    await requestSnapshot(node, msg, { waitForServer: true, timeoutMs: 5000 });
                    done();
                    if (msg && msg._msgid) {
                        node._pendingDoneCallbacks.delete(msg._msgid);
                    }
                }
                else if (node.mode === "getSessions") {
                    await requestSessions(node, msg, { waitForServer: true, timeoutMs: 5000 });
                    done();
                    if (msg && msg._msgid) {
                        node._pendingDoneCallbacks.delete(msg._msgid);
                    }
                }
                else if (node.mode === "deleteSessions") {
                    await handleDeleteSessions(node, msg, { waitForServer: true, timeoutMs: 5000 });
                    done();
                    if (msg && msg._msgid) {
                        node._pendingDoneCallbacks.delete(msg._msgid);
                    }
                }
                else if (node.mode === "validateLogin") {
                    await handleValidateLogin(node, msg, { waitForServer: true, timeoutMs: 5000 });
                    done();
                    if (msg && msg._msgid) {
                        node._pendingDoneCallbacks.delete(msg._msgid);
                    }
                }

            } catch (error) {
                node.status({ fill: "red", shape: "ring", text: node.mode + " failed" });
                node.error(error.message || String(error), msg);
                if (done) {
                    done();
                }
                if (msg && msg._msgid) {
                    node._pendingDoneCallbacks.delete(msg._msgid);
                    node._pendingMessages.delete(msg._msgid);
                }
            }
        });

        node.on("close", function () {
            if (node._serverStateHandler && node.serverConfig) {
                node.serverConfig.removeListener("opcua-server-state", node._serverStateHandler);
                node._serverStateHandler = null;
            }
            if (node._childListenerRetry) {
                clearInterval(node._childListenerRetry);
                node._childListenerRetry = null;
            }

            detachChildListener(node, handler);
            node._pendingDoneCallbacks.clear();
            node._pendingMessages.clear();


            if (node.mode === "method-input") {
                registry.unregisterMethodHandler(node.methodName);
            }
            if (node.mode === "read-historizing-input") {
                const tagKey = (node.identifierType === "path" ? node.tagPath : node.tagNodeId) || "*";
                registry.unregisterHistorizingHandler(tagKey);
            }
            if (node.mode === "events") {
                registry.unregisterAccessListener(node.id);
            }
        });
    }

    function resolveConfigChild(node) {
        const config = node.serverConfig;
        const child = config && config.child;
        return child && child.connected && !child.killed ? child : null;
    }

    function restoreBuffers(value) {
        // Formato exato que o Node.js IPC gera ao serializar um Buffer
        if (
            value !== null &&
            typeof value === "object" &&
            value.type === "Buffer" &&
            Array.isArray(value.data)
        ) {
            return Buffer.from(value.data);
        }

        return value;
    }

    function onMessage(msg, node) {
        if (msg.nodeId == node.id) {

            if (msg.type === "status") {

                node.status(msg.data);
            }

            if (msg.type === "send") {
                const data = msg.data;

                if (data && data.payload !== undefined) {
                    data.payload = restoreBuffers(data.payload);
                }

                const originalMsgId = data && data._msgid;
                let actualMsg = data;
                if (originalMsgId && node._pendingMessages.has(originalMsgId)) {
                    actualMsg = node._pendingMessages.get(originalMsgId);
                    actualMsg.payload = data.payload;
                    actualMsg.opcua = data.opcua;
                    actualMsg.topic = data.topic;
                    node._pendingMessages.delete(originalMsgId);
                }

                node.send(actualMsg);

                if (originalMsgId && node._pendingDoneCallbacks.has(originalMsgId)) {
                    const pendingDone = node._pendingDoneCallbacks.get(originalMsgId);
                    pendingDone();
                    node._pendingDoneCallbacks.delete(originalMsgId);
                }
            }

            if (msg.type === "errorUpdateServer") {
                node.status({ fill: "red", shape: "ring", text: "update failed" });
                node.error(msg.data);
            }

            if (msg.type === "error") {
                node.status(msg.data);

                const originalMsgId = msg.originalMsg && msg.originalMsg._msgid;
                let catchMsg = msg.originalMsg || {};
                if (originalMsgId && node._pendingMessages.has(originalMsgId)) {
                    catchMsg = node._pendingMessages.get(originalMsgId);
                    node._pendingMessages.delete(originalMsgId);
                }
                catchMsg.error = msg.error;

                node.error(msg.error, catchMsg);

                if (originalMsgId && node._pendingDoneCallbacks.has(originalMsgId)) {
                    const pendingDone = node._pendingDoneCallbacks.get(originalMsgId);
                    pendingDone();
                    node._pendingDoneCallbacks.delete(originalMsgId);
                }
            }

            if (msg.type === "partialError") {
                // Route failed items to catch node without changing the node status
                const originalMsgId = msg.originalMsg && msg.originalMsg._msgid;
                let catchMsg = msg.originalMsg || {};
                if (originalMsgId && node._pendingMessages.has(originalMsgId)) {
                    catchMsg = node._pendingMessages.get(originalMsgId);
                    node._pendingMessages.delete(originalMsgId);
                }
                catchMsg.payload = msg.failed;
                catchMsg.error = msg.error;

                node.error(msg.error, catchMsg);

                if (originalMsgId && node._pendingDoneCallbacks.has(originalMsgId)) {
                    const pendingDone = node._pendingDoneCallbacks.get(originalMsgId);
                    pendingDone();
                    node._pendingDoneCallbacks.delete(originalMsgId);
                }
            }

            if (msg.type === "sendMethod") {

                node.status({
                    fill: "blue",
                    shape: "dot",
                    text: "method called"
                });

                node.send({
                    topic: msg.data.nodeId,
                    payload: msg.data.inputArguments,
                    opcua: {
                        server: msg.data.serverName,
                        method: msg.data.methodName,
                        data: msg.data,
                        users: Array.isArray(msg.data.users) ? msg.data.users : []
                    },
                    _callId: msg.data.callId
                });
            }

            if (msg.type === "sendHistorizingRead") {

                node.status({
                    fill: "blue",
                    shape: "dot",
                    text: "history read called"
                });

                node.send({
                    topic: msg.data.nodeId,
                    payload: {
                        nodeId: msg.data.nodeId,
                        path: msg.data.tagPath,
                        startTime: msg.data.startTime,
                        endTime: msg.data.endTime,
                        numValuesPerNode: msg.data.numValuesPerNode,
                        returnBounds: msg.data.returnBounds,
                        isReadModified: msg.data.isReadModified
                    },
                    startTime: msg.data.startTime,
                    endTime: msg.data.endTime,
                    opcua: {
                        server: msg.data.serverName,
                        tag: msg.data.tagPath || msg.data.nodeId,
                        nodeId: msg.data.nodeId,
                        tagPath: msg.data.tagPath,
                        historyDetails: {
                            startTime: msg.data.startTime,
                            endTime: msg.data.endTime,
                            numValuesPerNode: msg.data.numValuesPerNode,
                            returnBounds: msg.data.returnBounds,
                            isReadModified: msg.data.isReadModified
                        },
                        users: Array.isArray(msg.data.users) ? msg.data.users : []
                    },
                    _callId: msg.data.callId
                });
            }

        }
    }


    function childControl(node) {

        const child = resolveConfigChild(node)
        child.setMaxListeners(0);

        child.on("message", (msg) => {

            if (msg.type === "sendMethod") {

                node.status({
                    fill: "blue",
                    shape: "dot",
                    text: "method called"
                });

                node.send({
                    topic: msg.data.nodeId,
                    payload: msg.data.inputArguments,
                    opcua: {
                        server: msg.data.serverName,
                        method: msg.data.methodName,
                        data: msg.data,
                        users: Array.isArray(msg.data.users) ? msg.data.users : []
                    },
                    _callId: msg.data.callId
                });
            }
        });


        // if (child && !child._listenerAttached) {
        //     child._listenerAttached = true;

        // }
    }

    async function registerMethodInput(node) {
        await sendToChild(node, {
            type: "registerMethodInput",
            node: {
                methodName: node.methodName
            },
            nodeId: node.id

        }, { throwOnError: false, waitForServer: true, timeoutMs: 5000, silentOnError: true });
    }

    async function registerHistorizingInput(node) {
        await sendToChild(node, {
            type: "registerHistorizingInput",
            node: {
                tagPath: node.identifierType === "path" ? node.tagPath : "",
                tagNodeId: node.identifierType === "nodeId" ? node.tagNodeId : ""
            },
            nodeId: node.id
        }, { throwOnError: false, waitForServer: true, timeoutMs: 5000, silentOnError: true });
    }

    async function registerEvents(node, options) {
        return sendToChild(node, {
            type: "eventsServer",
            node: {
                intervalMs: node.intervalMs
            },
            nodeId: node.id
        }, options);
    }

    async function requestSnapshot(node, msg, options) {
        return sendToChild(node, {
            type: "buildServerSnapshot",
            msg: msg,
            nodeId: node.id
        }, options);
    }

    async function requestSessions(node, msg, options) {
        return sendToChild(node, {
            type: "readActiveSessions",
            msg: msg,
            nodeId: node.id
        }, options);
    }

    async function handleDeleteSessions(node, msg, options) {
        return sendToChild(node, {
            type: "deleteActiveSessions",
            msg: msg,
            nodeId: node.id
        }, options);
    }

    async function handleValidateLogin(node, msg, options) {
        return sendToChild(node, {
            type: "validateLogin",
            msg: msg,
            nodeId: node.id
        }, options);
    }


    async function handleWrite(node, msg) {

        // let serverName = null
        // if (msg.opcua.server === undefined) {
        //     serverName = node.serverRef
        // } else {
        //     serverName = msg.opcua.server
        // }

        await sendToChild(node, {
            type: "writeTagServer",
            msg: buildIoMessage(node, buildSelectedMessage(node, msg, RED)),
            node: node.id,
            nodeId: node.id,
        }, { waitForServer: true, timeoutMs: 5000 });
    }

    async function handleEvent(node, msg) {

        // let serverName = null
        // if (msg.opcua.server === undefined) {
        //     serverName = node.serverRef
        // } else {
        //     serverName = msg.opcua.server
        // }

        await sendToChild(node, {
            type: "writeEventServer",
            msg: msg,
            node: node.id,
            nodeId: node.id,
        }, { waitForServer: true, timeoutMs: 5000 });
    }

    async function handleActiveAlarms(node, msg) {

        // let serverName = null
        // if (msg.opcua.server === undefined) {
        //     serverName = node.serverRef
        // } else {
        //     serverName = msg.opcua.server
        // }

        await sendToChild(node, {
            type: "readActiveAlarms",
            msg: msg,
            node: node.id,
            nodeId: node.id,
        }, { waitForServer: true, timeoutMs: 5000 });
    }


    async function handleRead(node, msg) {
        // const server = resolveRegisteredServer(node, msg, registry);
        msg.opcua = msg.opcua || {};
        // msg.opcua.server = server.name || server.serverName || server.id;

        await sendToChild(node, {
            type: "readTagServer",
            msg: buildIoMessage(node, buildSelectedMessage(node, msg, RED)),
            node: node.id,
            nodeId: node.id,
        }, { waitForServer: true, timeoutMs: 5000 });
    }



    async function handleMethodOutput(node, msg, send) {
        await sendToChild(node, {
            type: "handleMethodOutput",
            msg: msg,
            node: node.id,
            nodeId: node.id,
        }, { waitForServer: true, timeoutMs: 5000 });
    }

    async function handleHistorizingOutput(node, msg, send) {
        await sendToChild(node, {
            type: "handleHistorizingOutput",
            msg: msg,
            node: node.id,
            nodeId: node.id,
        }, { waitForServer: true, timeoutMs: 5000 });
    }

    function buildIoMessage(node, msg) {
        const nextMsg = Object.assign({}, msg);
        nextMsg.opcuaServerIo = {
            identifierType: node.identifierType === "nodeId" ? "nodeId" : "path",
            tagPath: String(node.tagPath || "").trim(),
            tagNodeId: String(node.tagNodeId || "").trim()
        };
        return nextMsg;
    }

    function attachChildListener(node, handler) {
        const child = resolveConfigChild(node);
        if (!child) {
            detachChildListener(node, handler);
            node.status({ fill: "yellow", shape: "ring", text: "waiting for server" });
            return false;
        }

        if (node._attachedChild === child && node._childListenerAttached) {
            return true;
        }

        detachChildListener(node, handler);
        child.on("message", handler);
        child.once("close", function () {
            if (node._attachedChild === child) {
                node._attachedChild = null;
                node._childListenerAttached = false;
                ensureChildListener(node, handler);
            }
        });
        child.once("exit", function () {
            if (node._attachedChild === child) {
                node._attachedChild = null;
                node._childListenerAttached = false;
                ensureChildListener(node, handler);
            }
        });
        child.once("disconnect", function () {
            if (node._attachedChild === child) {
                node._attachedChild = null;
                node._childListenerAttached = false;
                ensureChildListener(node, handler);
            }
        });
        node._attachedChild = child;
        node._childListenerAttached = true;

        if (node.mode === "method-input") {
            registerMethodInput(node);
        }

        if (node.mode === "read-historizing-input") {
            registerHistorizingInput(node);
        }

        if (node.mode === "events") {
            registerEvents(node, { throwOnError: false, silentOnError: true });
        }

        return true;
    }

    function ensureChildListener(node, handler) {
        if (node._childListenerAttached || node._childListenerRetry) {
            return;
        }

        node._childListenerRetry = setInterval(function () {
            if (attachChildListener(node, handler)) {
                clearInterval(node._childListenerRetry);
                node._childListenerRetry = null;
            }
        }, 1000);
    }

    function detachChildListener(node, handler) {
        const child = node._attachedChild;
        if (!child) {
            node._childListenerAttached = false;
            node._attachedChild = null;
            return;
        }

        child.removeListener("message", handler);
        node._childListenerAttached = false;
        node._attachedChild = null;
    }

    function delay(ms) {
        return new Promise(function (resolve) {
            setTimeout(resolve, ms);
        });
    }

    async function waitForChild(node, handler, timeoutMs) {
        var startedAt = Date.now();
        var timeout = timeoutMs || 5000;

        while ((Date.now() - startedAt) < timeout) {
            if (attachChildListener(node, handler)) {
                var child = resolveConfigChild(node);
                if (child) {
                    return child;
                }
            }

            await delay(100);
        }

        return null;
    }

    function normalizeInterval(value) {
        const interval = Number(value);
        if (!Number.isFinite(interval) || interval <= 0) {
            return 500;
        }

        return Math.trunc(interval);
    }

    async function sendToChild(node, payload, options) {
        options = options || {};
        var handler = options.handler || node._messageHandler;
        if (options.ensureListener !== false) {
            attachChildListener(node, handler);
        }

        var child = resolveConfigChild(node);

        if (!child && options.waitForServer) {
            node.status({ fill: "yellow", shape: "ring", text: "waiting for server" });
            child = await waitForChild(node, handler, options.timeoutMs);
        }

        if (!child) {
            const error = new Error("OPC UA server child process is not available for serverRef: " + node.serverRef);
            node.status({ fill: "red", shape: "ring", text: "server unavailable" });
            if (options.throwOnError === false) {
                if (!options.silentOnError) {
                    node.error(error.message);
                }
                return false;
            }
            throw error;
        }

        try {
            child.send(payload);
            if (node.mode !== "method-input") {
                node.status({ fill: "green", shape: "dot", text: "connected" });
            }
            return true;
        } catch (error) {
            node.status({ fill: "red", shape: "ring", text: "ipc unavailable" });
            node._childListenerAttached = false;
            node._attachedChild = null;
            ensureChildListener(node, handler);
            if (options.throwOnError === false) {
                if (!options.silentOnError) {
                    node.error(error.message);
                }
                return false;
            }
            throw error;
        }
    }




    OpcUaServerNode.prototype.sendMethodCall = function (call) {
        const node = this;

        node.status({
            fill: "blue",
            shape: "dot",
            text: "method called"
        });

        node.send({
            payload: call.inputArguments,
            opcua: {
                server: call.serverName,
                method: call.methodName
            },
            _callId: call.callId
        });
    };

    RED.nodes.registerType("opcua-server", OpcUaServerNode);
};
