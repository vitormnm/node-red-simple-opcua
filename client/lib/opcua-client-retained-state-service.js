"use strict";

const CONTROL_OBJECT_ID = "ns=2;s=NodeRedSimpleOpcUa.Control";
const METHOD_IDS = {
    getAlarms: CONTROL_OBJECT_ID + ".GetActiveAlarms",
    getEvents: CONTROL_OBJECT_ID + ".GetActiveEvents"
};

class OpcUaClientRetainedStateService {
    async execute(node, session) {
        const methodId = node.mode === "getEvents" ? METHOD_IDS.getEvents : METHOD_IDS.getAlarms;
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
}

module.exports = {
    OpcUaClientRetainedStateService,
    CONTROL_OBJECT_ID,
    METHOD_IDS
};
