"use strict";

function parseSelectedItems(raw) {
    let items;
    try { items = typeof raw === "string" ? JSON.parse(raw || "[]") : raw; } catch (_) { return []; }
    if (!Array.isArray(items)) return [];
    return items.filter(item => item && typeof item === "object" && !Array.isArray(item)).map(item => ({
        name: String(item.name || item.path || item.nodeID || item.nodeId || ""),
        path: String(item.path || "").trim(),
        nodeID: String(item.nodeID || item.nodeId || "").trim(),
        type: item.type || item.dataType || "",
        valueProperty: typeof item.valueProperty === "string" && item.valueProperty.trim() ? item.valueProperty.trim() : "payload",
        valuePropertyType: ["msg", "flow", "global"].includes(item.valuePropertyType) ? item.valuePropertyType : "msg"
    })).filter(item => item.path || item.nodeID);
}

function buildSelectedMessage(node, msg, RED) {
    const items = node.selectedItems;
    if (Array.isArray(msg.payload) && msg.payload.length) {
        if (node.identifierType !== "nodeId") return msg;
        return Object.assign({}, msg, { payload: msg.payload.map(item => item && typeof item === "object" && !item.path && (item.nodeID || item.nodeId) ? Object.assign({}, item, { path: item.nodeID || item.nodeId }) : item) });
    }
    if (!items.length) return msg;
    const payload = items.map(item => {
        const identifier = node.identifierType === "nodeId" ? item.nodeID : item.path;
        if (!identifier) throw new Error("Selected item " + item.name + " is missing its " + (node.identifierType === "nodeId" ? "NodeId" : "path"));
        const result = { name: item.name, path: identifier };
        if (node.mode === "write") {
            let value = item.valuePropertyType === "msg"
                ? RED.util.getMessageProperty(msg, item.valueProperty)
                : node.context()[item.valuePropertyType].get(item.valueProperty);
            if (value === undefined) {
                const fallback = msg.payload;
                if (fallback && typeof fallback === "object" && !Array.isArray(fallback)) {
                    if (Object.prototype.hasOwnProperty.call(fallback, "value")) value = fallback.value;
                    else if (Object.prototype.hasOwnProperty.call(fallback, item.nodeID)) value = fallback[item.nodeID];
                    else if (Object.prototype.hasOwnProperty.call(fallback, item.name)) value = fallback[item.name];
                    else value = fallback;
                } else value = fallback;
            }
            result.value = value;
        }
        return result;
    });
    return Object.assign({}, msg, { payload });
}

module.exports = { parseSelectedItems, buildSelectedMessage };
