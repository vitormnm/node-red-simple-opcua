"use strict";

const { coerceNodeId } = require("node-opcua");

const {
    buildVariantFromItem,
    callResultToItemResult,
    ensureArrayPayload,
    getMethodArgumentDefinition,
    normalizeTypeName,
    resolveName,
    resolveMethodObjectId,
    resolveNodeId
} = require("./opcua-client-utils");

const {
    browseNode: browseNodeWithSession,
    browseRecursiveNode,
    ROOT_NODE_ID
} = require("./lib/opcua-client-browser");

const { OpcUaClientReadService } = require("./lib/opcua-client-read-service");
const { OpcUaClientWriteService } = require("./lib/opcua-client-write-service");
const { OpcUaClientMethodService } = require("./lib/opcua-client-method-service");
const { OpcUaClientSubscriptionService } = require("./lib/opcua-client-subscription-service");
const { OpcUaClientSubscriptionIdService } = require("./lib/opcua-client-subscription-id-service");
const { OpcUaClientHistoryService } = require("./lib/opcua-client-history-service");
const { OpcUaClientRetainedStateService } = require("./lib/opcua-client-retained-state-service");
const path = require("path");



module.exports = function (RED) {
    function OpcUaClientNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;

      

        node.name = (config.name || "").trim();
        node.connection = RED.nodes.getNode(config.connection);
        node.mode = config.mode || "read";
        node.selectedItems = parseConfiguredItems(config.selectedItems);
        node.methodItems = parseConfiguredMethodsItems(config.selectedItems);
        node.valueProperty = (config.valueProperty || "payload").trim();
        node.valuePropertyType = config.valuePropertyType || "msg";
        node.samplingInterval = Math.max(Number(config.samplingInterval) || 250, 50);
        node.publishingInterval = Math.max(Number(config.publishingInterval) || 250, 50);
        node.subscriptionMode = config.subscriptionMode || "replace";
        node.historyStartTime = config.historyStartTime || "startTime";
        node.historyStartTimeType = config.historyStartTimeType || "msg";
        node.historyEndTime = config.historyEndTime || "endTime";
        node.historyEndTimeType = config.historyEndTimeType || "msg";
        node.readValuesRecursive = config.readValuesRecursive !== false;
        node.subscription = null;
        node.monitoredItems = [];

        let onConnectionLost;
        let onConnectionReestablished;
        if (node.connection) {
            onConnectionLost = (err) => {
                const errMsg = err?.message || err || "OPC UA connection lost";
                node.status({ fill: "red", shape: "ring", text: "connection lost" });
                
                const msg = {
                    topic: "connection_lost",
                    payload: {
                        status: "connection_lost",
                        error: errMsg
                    }
                };
                
                // Always send to Catch node
                node.error(errMsg, msg);

                // Log to Node-RED debug/system log only if logErrors is checked
                if (node.connection && node.connection.logErrors) {
                    node.error("OPC UA Error: " + errMsg);
                }
            };
            onConnectionReestablished = () => {
                node.status({ fill: "green", shape: "dot", text: "reconnected" });
            };
            node.connection.on("connection_lost", onConnectionLost);
            node.connection.on("connection_reestablished", onConnectionReestablished);
        }

        const itemsResolver = createItemsResolver(RED);
        const readService = new OpcUaClientReadService();
        const writeService = new OpcUaClientWriteService();
        const methodService = new OpcUaClientMethodService();
        const subscriptionService = new OpcUaClientSubscriptionService();
        const subscriptionIdService = new OpcUaClientSubscriptionIdService();
        const historyService = new OpcUaClientHistoryService(RED);
        const retainedStateService = new OpcUaClientRetainedStateService();

        node.on("input", async function (msg, send, done) {
            send = send || function () {
                node.send.apply(node, arguments);
            };

            try {
                if (!node.connection) {
                    throw new Error("No OPC UA client configuration selected");
                }

                if (node.mode === "subscription") {
                    const opcuaMode = msg.opcua && (msg.opcua.subscriptionMode || msg.opcua.mode);
                    if (msg.payload === null || (Array.isArray(msg.payload) && msg.payload.length === 0) || opcuaMode === "clear") {
                        await subscriptionService.stop(node);
                        node.status({ fill: "grey", shape: "ring", text: "subscription stopped" });
                        done();
                        return;
                    }
                    const subscriptionItems = await subscriptionService.startDataSubscription(node, msg, itemsResolver);
                    node.status({ fill: "green", shape: "dot", text: "subscribed " + subscriptionItems.length + " nodes" });
                    done();
                    return;
                }

                if (node.mode === "events") {
                    const opcuaMode = msg.opcua && (msg.opcua.subscriptionMode || msg.opcua.mode);
                    if (msg.payload === null || (Array.isArray(msg.payload) && msg.payload.length === 0) || opcuaMode === "clear") {
                        await subscriptionService.stop(node);
                        node.status({ fill: "grey", shape: "ring", text: "events stopped" });
                        done();
                        return;
                    }
                    const eventsItems = await subscriptionService.startEventSubscription(node, msg, itemsResolver);
                    node.status({ fill: "green", shape: "dot", text: "events " + eventsItems.length + " nodes" });
                    done();
                    return;
                }

                const session = await node.connection.getSession();

                let payload;

                if (node.mode === "read") {
                   
                    payload = await readService.execute(node, msg, session, itemsResolver);
                    node.status({ fill: "green", shape: "dot", text: "read " + payload.length + " nodes" });
                } else if (node.mode === "write") {
                    
                    payload = await writeService.execute(node, msg, session, itemsResolver);
                    node.status({ fill: "green", shape: "dot", text: "write " + payload.length + " nodes" });
                } else if (node.mode === "browse") {
                    payload = await executeBrowse(node, msg, session);
                    node.status({ fill: "green", shape: "dot", text: "browsed " + payload.length + " nodes" });
                } else if (node.mode === "browseRecursive") {
                    payload = await executeBrowseRecursive(node, msg, session);
                    node.status({ fill: "green", shape: "dot", text: "browsed recursive " + payload.length + " nodes" });
                } else if (node.mode === "method") {
                    //payload = await executeMethod(node, msg, session);

                    payload = await methodService.execute(node, msg, session, itemsResolver);
                    node.status({ fill: "green", shape: "dot", text: "called " + payload.length + " methods" });
                } else if (node.mode === "getSubscriptionId") {
                    payload = await subscriptionIdService.execute(node);
                    node.status({ fill: "green", shape: "dot", text: "called getSubscriptionId" });
                } else if (node.mode === "readHistory") {
                    payload = await historyService.execute(node, msg, session);
                    node.status({ fill: "green", shape: "dot", text: "read history " + payload.length + " nodes" });
                } else if (node.mode === "getAlarms" || node.mode === "getEvents") {
                    payload = await retainedStateService.execute(node, session, msg);
                    node.status({ fill: "green", shape: "dot", text: node.mode + " " + payload.length });
                } else {
                    throw new Error("Unsupported OPC UA client mode: " + node.mode);
                }

                msg.payload = payload;
                send(msg);
                done();
            } catch (error) {
                node.status({ fill: "red", shape: "ring", text: node.mode + " failed" });
                
                let errorPayload;
                try {
                    if (node.mode === "read") {
                        const items = itemsResolver.ensureClientItems(node, msg, "OPC UA read");
                        errorPayload = items.map(item => ({
                            name: resolveName(item, resolveNodeId(item)),
                            nodeID: resolveNodeId(item),
                            value: null,
                            type: null,
                            status: error.message || String(error),
                            sourceTimestamp: null,
                            serverTimestamp: null
                        }));
                    } else if (node.mode === "write") {
                        const items = itemsResolver.ensureWriteItems(node, msg);
                        errorPayload = items.map(item => ({
                            name: item.name || resolveNodeId(item),
                            nodeID: resolveNodeId(item),
                            value: null,
                            type: null,
                            status: error.message || String(error),
                            sourceTimestamp: null,
                            serverTimestamp: null
                        }));
                    } else if (node.mode === "browse" || node.mode === "browseRecursive") {
                        const roots = normalizeBrowseRoots(node, msg ? msg.payload : undefined);
                        errorPayload = roots.map(root => ({
                            name: root.name,
                            nodeID: root.nodeID,
                            status: error.message || String(error),
                            results: [],
                            children: []
                        }));
                    } else if (node.mode === "method") {
                        const items = itemsResolver.ensureMethodItems(node, msg);
                        errorPayload = items.map(item => ({
                            name: item.name,
                            nodeID: item.nodeID,
                            status: error.message || String(error),
                            value: null
                        }));
                    } else if (node.mode === "subscription" || node.mode === "events") {
                        const items = itemsResolver.ensureClientItems(node, msg, "OPC UA subscription");
                        errorPayload = items.map(item => ({
                            name: resolveName(item, resolveNodeId(item)),
                            nodeID: resolveNodeId(item),
                            value: null,
                            type: null,
                            status: error.message || String(error),
                            sourceTimestamp: null,
                            serverTimestamp: null
                        }));
                    } else if (node.mode === "readHistory") {
                        let items = [];
                        const payload = msg ? msg.payload : undefined;
                        if (Array.isArray(payload) && payload.length > 0) {
                            items = payload;
                        } else if (payload && typeof payload === "object") {
                            if (Array.isArray(payload.items) && payload.items.length > 0) {
                                items = payload.items;
                            } else if (payload.nodeID || payload.nodeId) {
                                items = [payload];
                            }
                        }
                        if (items.length === 0 && node.selectedItems && node.selectedItems.length > 0) {
                            items = node.selectedItems;
                        }
                        errorPayload = items.map(item => ({
                            name: resolveName(item, resolveNodeId(item)),
                            nodeID: resolveNodeId(item),
                            status: error.message || String(error),
                            continuationPoint: null,
                            history: []
                        }));
                    } else {
                        errorPayload = {
                            status: "error",
                            error: error.message || String(error)
                        };
                    }
                } catch (payloadError) {
                    errorPayload = {
                        status: "error",
                        error: error.message || String(error)
                    };
                }

                const safeClone = {};
                for (const key in msg) {
                    if (msg.hasOwnProperty(key) && key !== "req" && key !== "res" && key !== "payload") {
                        safeClone[key] = msg[key];
                    }
                }
                safeClone.payload = msg.payload;

                if (errorPayload && (Array.isArray(errorPayload) || typeof errorPayload === "object")) {
                    errorPayload.msg = safeClone;
                }

                msg.payload = errorPayload;

                // Always send to Catch node
                node.error(error.message || String(error), msg);

                // Log to Node-RED debug/system log only if logErrors is checked
                if (node.connection && node.connection.logErrors) {
                    node.error("OPC UA Error: " + (error.message || String(error)));
                }

                // Send standard message downstream (only if not a connection error OR emitErrorOnConnectionLoss is true)
                const isConnErr = isConnectionError(error);
                const shouldSendDownstream = !isConnErr || !node.connection || node.connection.emitErrorOnConnectionLoss;

                if (shouldSendDownstream) {
                    send(msg);
                }

                if (done) {
                    done();
                }
            }
        });

        node.on("close", async function (done) {
            if (node.connection) {
                if (onConnectionLost) {
                    node.connection.removeListener("connection_lost", onConnectionLost);
                }
                if (onConnectionReestablished) {
                    node.connection.removeListener("connection_reestablished", onConnectionReestablished);
                }
            }
            try {
                await subscriptionService.stop(node);
                done();
            } catch (error) {
                done(error);
            }
        });
    }

    async function executeBrowse(node, msg, session) {
        const roots = normalizeBrowseRoots(node, msg ? msg.payload : undefined);
        const payload = [];

        let readValuesRecursive = node.readValuesRecursive;
        if (msg && msg.opcua && msg.opcua.readValuesRecursive !== undefined) {
            readValuesRecursive = msg.opcua.readValuesRecursive !== false;
        }

        for (const root of roots) {
            payload.push(await browseNodeWithSession(session, root, { readValuesRecursive }));
        }

        return payload;
    }

    async function executeBrowseRecursive(node, msg, session) {
        const roots = normalizeBrowseRoots(node, msg ? msg.payload : undefined);
        const payload = [];

        let readValuesRecursive = node.readValuesRecursive;
        if (msg && msg.opcua && msg.opcua.readValuesRecursive !== undefined) {
            readValuesRecursive = msg.opcua.readValuesRecursive !== false;
        }

        for (const root of roots) {
            payload.push(await browseRecursiveNode(session, root, { readValuesRecursive }));
        }

        return payload;
    }




    function createItemsResolver(REDRuntime) {
        return {
            ensureClientItems,
            ensureWriteItems,
            ensureMethodItems
        };

        function ensureClientItems(node, msg, contextName) {
            const payload = msg ? msg.payload : undefined;

            if (Array.isArray(payload) && payload.length > 0) {
                return payload;
            }

            if (node.selectedItems.length > 0) {
                return node.selectedItems;
            }

            return ensureArrayPayload(msg, contextName);
        }

        function ensureWriteItems(node, msg) {
            const payload = msg ? msg.payload : undefined;

            if (Array.isArray(payload) && payload.length > 0) {
                return payload;
            }

            if (node.selectedItems.length > 0) {
                const configuredValue = resolveConfiguredWriteValue(node, msg, REDRuntime);
                return node.selectedItems.map((item, index) => ({
                    name: item.name,
                    nodeID: item.nodeID,
                    type: item.dataType,
                    value: resolveWriteValueForItem(node, msg, item, index, configuredValue, REDRuntime)
                }));
            }

            return ensureArrayPayload(msg, "OPC UA write");
        }

        function ensureMethodItems(node, msg) {
            const payload = msg ? msg.payload : undefined;

            if (Array.isArray(payload) && payload.length > 0) {
                return payload;
            }

            if (node.methodItems?.length > 0) {
                return node.methodItems.map(item => ({
                    name: item.name,
                    nodeID: item.nodeID,
                    objectID: item.objectId,
                    inputs: item.inputs.map(input => {
                        const value = resolveConfiguredWriteValue(
                            {
                                ...node,
                                valueProperty: input.valueProperty,
                                valuePropertyType: input.valuePropertyType
                            },
                            msg,
                            REDRuntime
                        );

                        return {
                            name: input.name,
                            type: input.dataType,
                            value
                        };
                    }),
                    outputs: item.outputs || []
                }));
            }

            return ensureArrayPayload(msg, "OPC UA method");
        }
    }

    function normalizeBrowseRoots(node, payload) {
        if (payload === undefined || payload === null) {
            if (node.selectedItems.length > 0) {
                return node.selectedItems.map((item) => ({
                    name: item.name,
                    nodeID: normalizeBrowseNodeId(item.nodeID)
                }));
            }
            return [{ name: "RootFolder", nodeID: ROOT_NODE_ID }];
        }

        if (!Array.isArray(payload)) {
            return node.selectedItems;
        }

        if (!payload.length) {
            return [{ name: "RootFolder", nodeID: ROOT_NODE_ID }];
        }

        return payload.map((item) => {
            if (!item || typeof item !== "object" || Array.isArray(item)) {
                throw new Error("Each browse item must be an object");
            }

            return {
                name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : "",
                nodeID: normalizeBrowseNodeId(item.nodeID || item.nodeId)
            };
        });
    }

    function normalizeBrowseNodeId(nodeId) {
        return coerceNodeId(nodeId).toString();
    }

    function resolveMethodObjectIdFromItem(item) {
        const objectId = item && (item.objectID || item.objectId);
        if (!objectId || !String(objectId).trim()) {
            return "";
        }

        return String(objectId).trim();
    }

    function resolveMethodId(item) {
        const methodId = item && (item.methodID || item.methodId || item.nodeID || item.nodeId);
        if (!methodId || !String(methodId).trim()) {
            throw new Error("Each method item must contain methodId or nodeID");
        }

        return String(methodId).trim();
    }

    function parseConfiguredMethodsItems(rawValue) {
        try {
            if (!rawValue || typeof rawValue !== "string") {
                return [];
            }


            const parsed = JSON.parse(rawValue);
            if (!Array.isArray(parsed)) {
                return [];
            }

            return parsed

        } catch (error) {
            return [];
        }
    }

    function parseConfiguredItems(rawValue) {
        if (!rawValue || typeof rawValue !== "string") {
            return [];
        }

        try {
            const parsed = JSON.parse(rawValue);
            if (!Array.isArray(parsed)) {
                return [];
            }

            return parsed
                .filter((item) => item && typeof item === "object" && !Array.isArray(item))
                .map((item) => ({
                    name: typeof item.name === "string" && item.name.trim()
                        ? item.name.trim()
                        : resolveName(item, item.nodeID || item.nodeId || ""),
                    nodeID: resolveNodeId(item),
                    type: normalizeTypeName(item.type) || normalizeTypeName(item.dataType) || undefined,
                    valueProperty: typeof item.valueProperty === "string" && item.valueProperty.trim()
                        ? item.valueProperty.trim()
                        : "payload",
                    valuePropertyType: item.valuePropertyType === "flow" || item.valuePropertyType === "global"
                        ? item.valuePropertyType
                        : "msg"
                }));
        } catch (error) {
            return [];
        }
    }

    function resolveWriteValueForItem(node, msg, item, index, fallbackConfiguredValue, REDRuntime) {
        const property = item && typeof item.valueProperty === "string" && item.valueProperty.trim()
            ? item.valueProperty.trim()
            : (node.valueProperty || "payload");
        const type = item && (item.valuePropertyType === "msg" || item.valuePropertyType === "flow" || item.valuePropertyType === "global")
            ? item.valuePropertyType
            : (node.valuePropertyType || "msg");

        let value;
        if (type === "msg") {
            value = REDRuntime.util.getMessageProperty(msg, property);
        } else if (type === "flow") {
            value = node.context().flow.get(property);
        } else if (type === "global") {
            value = node.context().global.get(property);
        } else {
            value = REDRuntime.util.getMessageProperty(msg, property);
        }

        if (typeof value !== "undefined") {
            return value;
        }

        return selectWriteValueForItem(fallbackConfiguredValue, item, index);
    }

    function resolveConfiguredWriteValue(node, msg, REDRuntime) {
        const property = node.valueProperty || "payload";
        const type = node.valuePropertyType || "msg";

        if (type === "msg") {
            return REDRuntime.util.getMessageProperty(msg, property);
        }

        if (type === "flow") {
            return node.context().flow.get(property);
        }

        if (type === "global") {
            return node.context().global.get(property);
        }

        return REDRuntime.util.getMessageProperty(msg, property);
    }

    function resolveConfiguredMethodValue(node, msg, REDRuntime) {
        const property = node.valueProperty || "payload";
        const type = node.valuePropertyType || "msg";

        if (type === "msg") {
            return REDRuntime.util.getMessageProperty(msg, property);
        }

        if (type === "flow") {
            return node.context().flow.get(property);
        }

        if (type === "global") {
            return node.context().global.get(property);
        }

        return REDRuntime.util.getMessageProperty(msg, property);
    }

    function selectWriteValueForItem(configuredValue, item, index) {
        if (Array.isArray(configuredValue)) {
            const byName = item && item.name ? configuredValue.find((entry) => entry && entry.name === item.name) : undefined;
            if (byName && Object.prototype.hasOwnProperty.call(byName, "value")) {
                return byName.value;
            }

            const byNodeId = item && item.nodeID ? configuredValue.find((entry) => entry && (entry.nodeID === item.nodeID || entry.nodeId === item.nodeID)) : undefined;
            if (byNodeId && Object.prototype.hasOwnProperty.call(byNodeId, "value")) {
                return byNodeId.value;
            }

            return configuredValue[index];
        }

        if (configuredValue && typeof configuredValue === "object") {
            if (Object.prototype.hasOwnProperty.call(configuredValue, "value")) {
                return configuredValue.value;
            }

            if (item && item.nodeID && Object.prototype.hasOwnProperty.call(configuredValue, item.nodeID)) {
                return configuredValue[item.nodeID];
            }

            if (item && item.name && Object.prototype.hasOwnProperty.call(configuredValue, item.name)) {
                return configuredValue[item.name];
            }
        }

        return configuredValue;
    }

    RED.httpAdmin.get("/opcua-client-resource/style.css", function (req, res) {
        const cssPath = path.join(__dirname, "view", "opcua-client.css");
        res.sendFile(cssPath);
    });

    RED.httpAdmin.get("/opcua-client-resource/script.js", function (req, res) {
        const jsPath = path.join(__dirname, "view", "opcua-client.js");
        res.sendFile(jsPath);
    });


    RED.nodes.registerType("opcua-client", OpcUaClientNode);
};

function isConnectionError(error) {
    if (!error) return false;
    const msg = String(error.message || error).toLowerCase();
    return msg.includes("connection") || 
           msg.includes("timeout") || 
           msg.includes("channel") || 
           msg.includes("session") || 
           msg.includes("closed") || 
           msg.includes("disconnected") || 
           msg.includes("socket") || 
           msg.includes("backoff");
}
