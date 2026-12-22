"use strict";

const servers = new Map();
const methodHandlers = new Map();
const pendingCalls = new Map();
const accessListeners = new Map();
const childs = new Map();
const activeAlarms = new Map();
const retainedEvents = new Map();
const historizingHandlers = new Map();
const pendingHistorizingCalls = new Map();

const serversNames = new Map(); //get serve name for opcua-server-io

function registerServer(node) {
    servers.set(node.id, node);
}

function registerServerNames(node, serverName) {
    serversNames.set(node, serverName || node);
}


function registerChild(serverName, child) {
    if (!serverName || !child) {
        return;
    }

    childs.set(serverName, child);

    const cleanup = () => {
        if (childs.get(serverName) === child) {
            childs.delete(serverName);
        }
    };

    child.once("exit", cleanup);
    child.once("close", cleanup);
    child.once("disconnect", cleanup);
}

function unregisterServer(nodeId) {
    servers.delete(nodeId);
    activeAlarms.delete(nodeId);
    retainedEvents.delete(nodeId);
}

function unregisterServerNames(name) {
    serversNames.delete(name);
}


function resolveServer(reference) {
    const activeServers = Array.from(servers.values()).filter((node) => node && node.server);

    if (!reference) {
        if (activeServers.length === 1) {
            return activeServers[0];
        }
        return null;
    }

    const normalizedReference = String(reference).trim();
    return activeServers.find((node) =>
        node.id === normalizedReference ||
        node.name === normalizedReference ||
        node.serverName === normalizedReference
    ) || null;
}

function listActiveServers() {
    return Array.from(serversNames.values())

    // return Array.from(servers.values())
    //     .filter((node) => node && node.server)
    //     .map((node) => ({
    //         id: node.id,
    //         name: node.name || "",
    //         serverName: node.serverName || "",
    //         label: node.name || node.serverName || node.id,
    //         value: node.serverName || node.name || node.id
    //     }));
}

function resolveChild(serverName) {
    const child = childs.get(serverName);

    if (!child) {
        return null;
    }

    if (child.killed || child.exitCode !== null || child.channel === null || !child.connected) {
        childs.delete(serverName);
        return null;
    }

    return child;
}

function unregisterChild(serverName, child) {
    if (!serverName) {
        return;
    }

    if (child) {
        if (childs.get(serverName) === child) {
            childs.delete(serverName);
        }
        return;
    }

    childs.delete(serverName);
}

function registerMethodHandler(methodName, nodeId) {
    methodHandlers.set(methodName, nodeId);
}

function unregisterMethodHandler(methodName) {
    methodHandlers.delete(methodName);
}

function emitMethodCall(call) {
    const nodeId = methodHandlers.get(call.methodName);

    process.send({
        type: "sendMethod",
        data: call,
        nodeId: nodeId
    });
    //handler.sendMethodCall(call);
}

function waitForMethodResponse(callId) {
    return new Promise((resolve, reject) => {
        pendingCalls.set(callId, { resolve, reject });

        setTimeout(() => {
            if (pendingCalls.has(callId)) {
                pendingCalls.delete(callId);
                reject(new Error("Timeout waiting method response"));
            }
        }, 10000);
    });
}

function resolveMethodCall(callId, payload) {
    const pending = pendingCalls.get(callId);

    if (!pending) {
        return;
    }

    pending.resolve(payload);
    pendingCalls.delete(callId);
}

function registerHistorizingHandler(tagKey, nodeId) {
    historizingHandlers.set(tagKey || "*", nodeId);
}

function unregisterHistorizingHandler(tagKey) {
    historizingHandlers.delete(tagKey || "*");
}

function emitHistorizingRead(request) {
    let nodeId = null;
    if (request.nodeId && historizingHandlers.has(request.nodeId)) {
        nodeId = historizingHandlers.get(request.nodeId);
    } else if (request.tagPath && historizingHandlers.has(request.tagPath)) {
        nodeId = historizingHandlers.get(request.tagPath);
    } else if (historizingHandlers.has("*")) {
        nodeId = historizingHandlers.get("*");
    }

    if (!nodeId) {
        const pending = pendingHistorizingCalls.get(request.callId);
        if (pending) {
            pending.reject(new Error("No handler registered for historizing read of " + (request.nodeId || request.tagPath)));
            pendingHistorizingCalls.delete(request.callId);
        }
        return;
    }

    process.send({
        type: "sendHistorizingRead",
        data: request,
        nodeId: nodeId
    });
}

function waitForHistorizingResponse(callId) {
    return new Promise((resolve, reject) => {
        pendingHistorizingCalls.set(callId, { resolve, reject });

        setTimeout(() => {
            if (pendingHistorizingCalls.has(callId)) {
                pendingHistorizingCalls.delete(callId);
                reject(new Error("Timeout waiting historizing response"));
            }
        }, 10000);
    });
}

function resolveHistorizingResponse(callId, payload) {
    const pending = pendingHistorizingCalls.get(callId);

    if (!pending) {
        return;
    }

    pending.resolve(payload);
    pendingHistorizingCalls.delete(callId);
}

function registerAccessListener(listenerId, node) {
    accessListeners.set(listenerId, node);
}

// function registerActiveAlarms(alarm, node) {

// const lista = activeAlarms.get(node.id) ?? [];
// lista.push(alarm);
// activeAlarms.set(node.id, lista);


// }

function registerActiveAlarms(alarm, message, severity, retain, node) {


    const alarmNodeId = alarm.nodeId.toString();
    const lista = activeAlarms.get(node.id) ?? [];

    // remove antigo se já existir
    const novaLista = lista.filter(
        x => x.alarm.nodeId.toString() !== alarmNodeId
    );

    const isActive = alarm.activeState && alarm.activeState.id
        ? alarm.activeState.id.readValue().value.value
        : true;

    if (retain && isActive) {
        // adiciona novo
        novaLista.push({
            alarm,
            message,
            severity,
            retain,
            activeState: isActive
        });
    }

    // atualiza o map (com ou sem o alarme)
    activeAlarms.set(node.id, novaLista);
}

function getActiveAlarms(node) {
    try {
        var lista = activeAlarms.get(node.id) ?? [];
        var saida = []

        lista.forEach(element => {
            const alarmNode = element.alarm
            const readProperty = (name, fallback) => {
                try {
                    const property = alarmNode && alarmNode.getPropertyByName
                        ? alarmNode.getPropertyByName(name)
                        : null;
                    return property ? property.readValue().value.value : fallback;
                } catch (error) {
                    return fallback;
                }
            };
            const readState = (stateName, fallback) => {
                try {
                    const state = alarmNode && alarmNode[stateName];
                    return state && state.id ? state.id.readValue().value.value : fallback;
                } catch (error) {
                    return fallback;
                }
            };

            const ConditionName = readProperty("ConditionName", alarmNode && alarmNode.browseName
                ? alarmNode.browseName.name
                : "");
            const SourceName = readProperty("SourceName", "");
            const isActive = readState("activeState", element.activeState !== false);
            const isAcked = readState("ackedState", false);
            const ConfirmedState = readState("confirmedState", false);

            if (!isActive) return;
            saida.push({
                activeState: isActive,
                message: element.message,
                severity: element.severity,
                retain: element.retain,
                sourceName: SourceName,
                conditionName: ConditionName,
                ConfirmedState: ConfirmedState,
                ackedState: isAcked,
                alarmNode: {
                    nodeId: alarmNode.nodeId,
                    browseName: alarmNode.browseName,
                    displayName: alarmNode.displayName,
                    description: alarmNode.description,
                    nodeClass: alarmNode.nodeClass,
                    typeDefinition: alarmNode.typeDefinition
                },
                alarm: alarmNode
            })
        });


        //  return activeAlarms.get(node.id) ?? [];
        return saida


    } catch (error) {
        console.error("getActiveAlarms")
        console.error(error)
        return [];
    }

}

function serializeAlarmNode(alarmNode) {
    if (!alarmNode) return null;

    return {
        nodeId: alarmNode.nodeId && alarmNode.nodeId.toString
            ? alarmNode.nodeId.toString()
            : alarmNode.nodeId,
        browseName: alarmNode.browseName && alarmNode.browseName.name
            ? alarmNode.browseName.name
            : alarmNode.browseName,
        displayName: alarmNode.displayName && alarmNode.displayName.text
            ? alarmNode.displayName.text
            : alarmNode.displayName,
        description: alarmNode.description && alarmNode.description.text
            ? alarmNode.description.text
            : alarmNode.description,
        nodeClass: alarmNode.nodeClass,
        typeDefinition: alarmNode.typeDefinition && alarmNode.typeDefinition.toString
            ? alarmNode.typeDefinition.toString()
            : alarmNode.typeDefinition
    };
}

function getActiveAlarmsSnapshot(node) {
    return getActiveAlarms(node).map((alarm) => {
        const snapshot = Object.assign({}, alarm, {
            alarmNode: serializeAlarmNode(alarm.alarmNode)
        });
        delete snapshot.alarm;
        return snapshot;
    });
}

function registerRetainedEvent(event) {
    if (!event || !event.serverId || !event.nodeID) return;

    const serverEvents = retainedEvents.get(event.serverId) || new Map();
    const key = String(event.operation || "event") + ":" + String(event.nodeID);
    serverEvents.set(key, Object.assign({}, event));
    retainedEvents.set(event.serverId, serverEvents);
}

function getRetainedEvents(node) {
    const serverEvents = retainedEvents.get(node && node.id);
    if (!serverEvents) return [];

    return Array.from(serverEvents.values()).map((event) => Object.assign({}, event, {
        alarmNode: serializeAlarmNode(event.alarmNode)
    }));
}

function unregisterAccessListener(listenerId) {
    accessListeners.delete(listenerId);
}

function emitTagAccess(event) {
    registerRetainedEvent(event);

    accessListeners.forEach((listener) => {
        if (!listener || typeof listener.enqueueAccessEvent !== "function") {
            return;
        }

        listener.enqueueAccessEvent(event);
    });
}

module.exports = {
    registerServer,
    registerServerNames,
    registerChild,
    unregisterChild,
    resolveChild,
    unregisterServer,
    unregisterServerNames,
    resolveServer,
    listActiveServers,
    registerMethodHandler,
    unregisterMethodHandler,
    emitMethodCall,
    waitForMethodResponse,
    resolveMethodCall,
    registerHistorizingHandler,
    unregisterHistorizingHandler,
    emitHistorizingRead,
    waitForHistorizingResponse,
    resolveHistorizingResponse,
    registerAccessListener,
    unregisterAccessListener,
    emitTagAccess,
    registerActiveAlarms,
    getActiveAlarms,
    getActiveAlarmsSnapshot,
    getRetainedEvents,
};
