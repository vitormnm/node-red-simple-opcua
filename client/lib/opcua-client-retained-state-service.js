"use strict";

const {
    AttributeIds,
    ClientMonitoredItem,
    ClientSubscription,
    DataType,
    TimestampsToReturn,
    Variant,
    constructEventFilter,
    makeContentFilterElements,
    ofType,
    or
} = require("node-opcua");

const CONTROL_OBJECT_ID = "ns=2;s=NodeRedSimpleOpcUa.Control";
const CONDITION_TYPE_ID = "ns=0;i=2782";
const CONDITION_REFRESH_ID = "ns=0;i=3875";
const SERVER_NODE_ID = "ns=0;i=2253";
const ALARM_CONDITION_TYPE = "ns=0;i=2915";
const REFRESH_START_EVENT_TYPE = "ns=0;i=2787";
const REFRESH_END_EVENT_TYPE = "ns=0;i=2788";
const METHOD_IDS = {
    getAlarms: CONTROL_OBJECT_ID + ".GetActiveAlarms",
    getEvents: CONTROL_OBJECT_ID + ".GetActiveEvents"
};

class OpcUaClientRetainedStateService {
    async execute(node, session, msg) {
        const methodId = node.mode === "getEvents" ? METHOD_IDS.getEvents : METHOD_IDS.getAlarms;
        let events;
        try {
            events = await this.executeInternalMethod(session, methodId);
        } catch (error) {
            if (!this.isUnknownNodeError(error)) {
                throw error;
            }

            events = await this.executeStandardConditionRefresh(session, node.mode, msg || {});
        }
        return this.addEventTypeNames(session, events);
    }

    async addEventTypeNames(session, events) {
        const ids = [...new Set(events.map((event) => event && event.EventType)
            .filter((id) => typeof id === "string" && id.trim()))];
        const names = new Map();
        await Promise.all(ids.map(async (id) => {
            try {
                const result = await session.read({ nodeId: id, attributeId: AttributeIds.DisplayName });
                const value = result && result.value && result.value.value;
                names.set(id, result && result.statusCode && result.statusCode.isGood() && value
                    ? (typeof value === "string" ? value : value.text || null)
                    : null);
            } catch (error) {
                names.set(id, null);
            }
        }));
        return events.map((event) => {
            if (!event || typeof event !== "object" || !event.EventType) return event;
            return Object.assign({}, event, { EventTypeName: names.get(event.EventType) || null });
        });
    }

    async executeInternalMethod(session, methodId) {
        const result = await session.call({ objectId: CONTROL_OBJECT_ID, methodId });

        if (result.statusCode && result.statusCode.name !== "Good") {
            throw new Error(result.statusCode.toString());
        }

        const raw = result.outputArguments && result.outputArguments[0]
            ? result.outputArguments[0].value
            : "[]";
        if (Array.isArray(raw)) return raw;
        if (typeof raw !== "string" || !raw.trim()) return [];

        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
    }

    isUnknownNodeError(error) {
        const text = error && (error.message || error.toString()) || "";
        return /BadNodeIdUnknown|BadMethodInvalid|BadNotImplemented/i.test(text);
    }

    async executeStandardConditionRefresh(session, mode = "getAlarms", msg = {}) {
        const subscription = ClientSubscription.create(session, {
            requestedPublishingInterval: 100,
            requestedLifetimeCount: 60,
            requestedMaxKeepAliveCount: 10,
            maxNotificationsPerPublish: 1000,
            publishingEnabled: true,
            priority: 2
        });

        try {
            await this.waitForEvent(subscription, "started");

            const fields = [
                "EventId", "EventType", "SourceName", "SourceNode", "Message",
                "Severity", "ActiveState", "AckedState", "ConfirmedState", "Time",
                "ConditionId", "Retain", "ReceiveTime"
            ];
            const where = or(ofType(ALARM_CONDITION_TYPE),
                or(ofType(REFRESH_START_EVENT_TYPE), ofType(REFRESH_END_EVENT_TYPE)));
            const eventFilter = mode === "getAlarms"
                ? constructEventFilter(fields, { elements: makeContentFilterElements(where) })
                : constructEventFilter(fields);
            const events = [];
            let refreshFinished = false;
            let refreshStarted = false;

            const monitoredItem = ClientMonitoredItem.create(
                subscription,
                { nodeId: (msg.opcua && (msg.opcua.nodeId || msg.opcua.nodeID)) || SERVER_NODE_ID, attributeId: AttributeIds.EventNotifier },
                { samplingInterval: 0, queueSize: 1000, discardOldest: true, filter: eventFilter },
                TimestampsToReturn.Both
            );

            monitoredItem.on("changed", (eventFields) => {
                const event = {};
                fields.forEach((field, index) => {
                    event[field] = this.normalizeEventValue(eventFields[index]);
                });

                if (event.EventType === REFRESH_END_EVENT_TYPE) {
                    if (!refreshStarted) return;
                    if (mode === "getEvents") events.push(event);
                    refreshFinished = true;
                    return;
                }

                if (event.EventType === REFRESH_START_EVENT_TYPE) {
                    refreshStarted = true;
                    if (mode === "getEvents") events.push(event);
                } else if (refreshStarted && !refreshFinished) {
                    events.push(event);
                }
            });

            await this.waitForEvent(monitoredItem, "initialized");
            const result = await session.call({
                objectId: CONDITION_TYPE_ID,
                methodId: CONDITION_REFRESH_ID,
                inputArguments: [new Variant({ dataType: DataType.UInt32, value: subscription.subscriptionId })]
            });

            if (result.statusCode && result.statusCode.name !== "Good") {
                throw new Error(result.statusCode.toString());
            }

            const deadline = Date.now() + 3000;
            while (!refreshFinished && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 25));
            }

            if (!refreshFinished) {
                throw new Error("ConditionRefresh timed out before RefreshEnd; result may be incomplete");
            }
            return events;
        } finally {
            await subscription.terminate().catch(() => {});
        }
    }

    waitForEvent(target, eventName) {
        return new Promise((resolve, reject) => {
            const onError = (error) => {
                cleanup();
                reject(error instanceof Error ? error : new Error(String(error)));
            };
            const cleanup = () => {
                if (typeof target.removeListener === "function") {
                    target.removeListener(eventName, onEvent);
                    target.removeListener("error", onError);
                }
            };
            const onEvent = () => {
                cleanup();
                resolve();
            };

            target.once(eventName, onEvent);
            target.once("error", onError);
        });
    }

    normalizeEventValue(dataValue) {
        const value = dataValue && dataValue.value !== undefined ? dataValue.value : null;
        if (value && typeof value === "object") {
            if (Object.prototype.hasOwnProperty.call(value, "text")) return value.text;
            if (Buffer.isBuffer(value) || value instanceof Date || Array.isArray(value)) return value;
            if (typeof value.toString === "function") return value.toString();
        }
        return value;
    }
}

module.exports = {
    OpcUaClientRetainedStateService,
    CONTROL_OBJECT_ID,
    METHOD_IDS
};
