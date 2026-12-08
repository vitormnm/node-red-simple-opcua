"use strict";

const {
    DATA_TYPE_MAP,
    StatusCodes,
    Variant,
    VariantArrayType,
    sanitizeNodeIdPath,
    DataType,
    DataValue,
    HistoryReadResult,
    HistoryData,
    coerceNodeId,
    PermissionType,
    resolveNodeId
} = require("./opcua-constants");

const { OpcUaAddressSpaceAlarm } = require("./opcua-address-space-alarm")

const activeReads = new WeakMap();

class OpcUaAddressSpaceBuilder {
    constructor(options) {
        this.namespace = options.namespace;
        this.namespaces = options.namespaces || new Map([[2, this.namespace]]);
        this.server = options.server;
        this.registry = options.registry;
        this.node = options.node;
        this.serverName = options.serverName;
        const hasUsers = Array.isArray(options.users) && options.users.length > 0;
        this.authorizationDisabled = !hasUsers;
        this.users = options.users || [];
        this.nodeEntries = new Map();
        this.variableStore = new Map();
        this.variableNodeIdStore = new Map();
        this.objectTypeStore = new Map();
        this.alarmStore = new Map();
        this.pendingAlarms = [];

        this.addressSpace = options.addressSpace;



        this.addressSpaceAlarm = new OpcUaAddressSpaceAlarm({
            namespace: this.namespace,
            registry: this.registry,
            server: this.server,
            node: this.node
        });
    }

    rebuild(treeConfig) {

        this.sync(treeConfig, { fullReset: true });
    }

    sync(treeConfig, options) {
        if (!this.namespace || !this.server) {
            throw new Error("Address space is not initialized");
        }

        const settings = options || {};
        const desiredEntries = this.collectDesiredEntries(treeConfig);



        if (settings.fullReset) {
            this.clearDynamicNodes();
        }

        const removalRoots = this.collectRemovalRoots(desiredEntries);
        removalRoots.forEach((path) => this.removeSubtree(path));



        this.updateExistingNodes(desiredEntries);
        this.createMissingNodes(desiredEntries);
        this.flushPendingAlarms();

    }



    clearDynamicNodes() {
        const paths = Array.from(this.nodeEntries.keys()).sort(comparePathDepthDesc);

        paths.forEach((path) => this.removeSingleNode(path));
        this.nodeEntries.clear();
        this.variableStore.clear();
        this.variableNodeIdStore.clear();
        this.objectTypeStore.clear();
        if (this.enumerationStore) this.enumerationStore.clear();
        this.alarmStore.clear(); // Adicione esta linha
        this.pendingAlarms = [];
    }

    readValueByPath(path) {
        return this.getVariableRecordByPath(path).getValue();
    }

    readValueByNodeId(nodeId) {
        return this.getVariableRecordByNodeId(nodeId).getValue();
    }

    eventValueByPath(valuePayload) {

        const path = valuePayload.nodePath
        const value = valuePayload.value
        const message = valuePayload.message
        const severity = valuePayload.severity
        if (!this.nodeEntries.has(path)) {
            throw new Error("Unknown path: " + path);
        }

        const entry = this.nodeEntries.get(path);



        entry.node.raiseEvent("BaseEventType", {
            sourceName: {
                dataType: DataType.String,
                value: path
            },
            message: {
                dataType: DataType.LocalizedText,
                value: { text: message }
            },
            severity: {
                dataType: DataType.UInt16,
                value: severity
            }
        });

    }

    writeValueByPath(path, value) {
        return this.getVariableRecordByPath(path).setValue(value);
    }

    writeValueByNodeId(nodeId, value) {
        return this.getVariableRecordByNodeId(nodeId).setValue(value);
    }

    readValue(identifierType, identifier) {
        const record = this.getVariableRecord(identifierType, identifier);
        let val = record.getValue();
        if (record.type === "Int64" || record.type === "UInt64") {
            const convertToNumber = (v) => {
                const num = Number(v);
                // JSON numbers cannot represent every 64-bit integer exactly.
                return Number.isSafeInteger(num) ? num : String(v);
            };
            if (record.isArray) {
                val = this.recursiveMap(val, convertToNumber, record.type);
            } else {
                val = convertToNumber(val);
            }
        }
        return val;
    }

    writeValue(identifierType, identifier, value) {
        return this.getVariableRecord(identifierType, identifier).setValue(value);
    }

    collectDesiredEntries(treeConfig) {
        const desiredEntries = new Map();
        const objectTypeConfigs = this.buildObjectTypeConfigMap(treeConfig);

        (Array.isArray(treeConfig.objectsTypes) ? treeConfig.objectsTypes : []).forEach((objectTypeConfig) => {
            this.collectObjectTypeDefinition(desiredEntries, objectTypeConfig, objectTypeConfigs);
        });

        (Array.isArray(treeConfig.enumerations) ? treeConfig.enumerations : []).forEach((enumerationConfig) => {
            this.collectEnumerationDefinition(desiredEntries, enumerationConfig);
        });

        (Array.isArray(treeConfig.folders) ? treeConfig.folders : []).forEach((folderConfig) => {
            this.collectBranch(desiredEntries, "folder", folderConfig, "", "organizedBy", objectTypeConfigs);
        });

        (Array.isArray(treeConfig.objects) ? treeConfig.objects : []).forEach((objectConfig) => {
            this.collectBranch(desiredEntries, "object", objectConfig, "", "organizedBy", objectTypeConfigs);
        });

        return desiredEntries;
    }

    buildObjectTypeConfigMap(treeConfig) {
        const objectTypeConfigs = new Map();

        (Array.isArray(treeConfig.objectsTypes) ? treeConfig.objectsTypes : []).forEach((objectTypeConfig) => {
            if (objectTypeConfigs.has(objectTypeConfig.name)) {
                throw new Error("Duplicate object type name: " + objectTypeConfig.name);
            }
            objectTypeConfigs.set(objectTypeConfig.name, objectTypeConfig);
        });

        return objectTypeConfigs;
    }

    collectObjectTypeDefinition(desiredEntries, config, objectTypeConfigs) {
        const path = this.buildObjectTypePath(config.name);
        desiredEntries.set(path, this.buildEntryDefinition("objectTypeDefinition", config, path, "", "typeDefinition"));
        this.collectBranchChildren(desiredEntries, config, path, "componentOf", objectTypeConfigs, {
            skipAlarms: true,
            preserveCollectionNames: true,
            typeRootPath: path
        });
    }

    collectEnumerationDefinition(desiredEntries, config) {
        const path = this.buildEnumerationPath(config.name);
        desiredEntries.set(path, this.buildEntryDefinition("enumeration", config, path, "", "typeDefinition"));
    }

    collectBranch(desiredEntries, kind, config, parentPath, relationship, objectTypeConfigs, options) {
        const settings = options || {};
        const path = settings.preserveCollectionNames
            ? this.buildCollectionPath(parentPath, kind === "folder" ? "folders" : "objects", config.name)
            : this.buildPath(parentPath, config.name);
        desiredEntries.set(path, this.buildEntryDefinition(kind, config, path, parentPath, relationship));
        this.collectBranchChildren(
            desiredEntries,
            config,
            path,
            kind === "folder" ? "organizedBy" : "componentOf",
            objectTypeConfigs,
            settings
        );
    }

    collectBranchChildren(desiredEntries, config, path, childRelationship, objectTypeConfigs, options) {
        const settings = options || {};
        const preserveCollectionNames = !!settings.preserveCollectionNames;
        (Array.isArray(config.folders) ? config.folders : []).forEach((folderConfig) => {
            this.collectBranch(
                desiredEntries,
                "folder",
                folderConfig,
                path,
                childRelationship,
                objectTypeConfigs,
                settings
            );
        });

        (Array.isArray(config.objects) ? config.objects : []).forEach((objectConfig) => {
            this.collectBranch(
                desiredEntries,
                "object",
                objectConfig,
                path,
                childRelationship,
                objectTypeConfigs,
                settings
            );
        });

        (Array.isArray(config.variables) ? config.variables : []).forEach((variableConfig) => {
            const childPath = preserveCollectionNames
                ? this.buildCollectionPath(path, "variables", variableConfig.name)
                : this.buildPath(path, variableConfig.name);
            desiredEntries.set(
                childPath,
                this.buildEntryDefinition("variable", variableConfig, childPath, path, "componentOf")
            );
        });

        (Array.isArray(config.methods) ? config.methods : []).forEach((methodConfig) => {
            const childPath = preserveCollectionNames
                ? this.buildCollectionPath(path, "methods", methodConfig.name)
                : this.buildPath(path, methodConfig.name);
            desiredEntries.set(
                childPath,
                this.buildEntryDefinition("method", methodConfig, childPath, path, "componentOf")
            );
        });

        (Array.isArray(config.objectsTypes) ? config.objectsTypes : []).forEach((objectTypeInstanceConfig) => {
            this.collectObjectTypeInstance(
                desiredEntries,
                objectTypeInstanceConfig,
                path,
                childRelationship,
                objectTypeConfigs,
                settings
            );
        });

        if (!settings.skipAlarms) {
            //alarmes
            (Array.isArray(config.alarms) ? config.alarms : []).forEach((alarmConfig) => {
                const childPath = preserveCollectionNames
                    ? this.buildCollectionPath(path, "alarms", alarmConfig.name)
                    : this.buildPath(path, alarmConfig.name);

                desiredEntries.set(
                    childPath,
                    this.buildEntryDefinition("alarm", alarmConfig, childPath, path, "componentOf")
                );
                //this.addAlarmPlaceholder(path, alarmConfig);
            });
        }
    }

    collectObjectTypeInstance(desiredEntries, instanceConfig, parentPath, relationship, objectTypeConfigs, options) {
        const path = this.buildPath(parentPath, instanceConfig.name);
        desiredEntries.set(
            path,
            this.buildEntryDefinition("objectTypeInstance", instanceConfig, path, parentPath, relationship)
        );
        const typeConfig = objectTypeConfigs.get(instanceConfig.objectsType);
        if (typeConfig) {
            const typeNodeId = typeConfig.nodeId || ("ns=2;s=" + typeConfig.name);
            const namespace = this.getNamespaceForConfig(instanceConfig);
            const instanceNodeId = this.resolveNodeId(instanceConfig, path, namespace);
            this.collectInheritedEntries(desiredEntries, typeConfig, path,
                this.extractNodeIdStringValue(typeNodeId), this.extractNodeIdStringValue(instanceNodeId));
        }

        // Children declared directly on the instance are collected separately.
        const instanceOnlyConfig = {
            folders: Array.isArray(instanceConfig.folders) ? instanceConfig.folders : [],
            objects: Array.isArray(instanceConfig.objects) ? instanceConfig.objects : [],
            variables: Array.isArray(instanceConfig.variables) ? instanceConfig.variables : [],
            methods: Array.isArray(instanceConfig.methods) ? instanceConfig.methods : [],
            alarms: Array.isArray(instanceConfig.alarms) ? instanceConfig.alarms : [],
            objectsTypes: Array.isArray(instanceConfig.objectsTypes) ? instanceConfig.objectsTypes : []
        };
        this.collectBranchChildren(desiredEntries, instanceOnlyConfig, path, "componentOf", objectTypeConfigs, Object.assign({}, options, {
            skipAlarms: false,
            preserveCollectionNames: false
        }));
    }

    collectInheritedEntries(desiredEntries, config, parentPath, typePrefix, instancePrefix) {
        const collect = (kind, item, relationship) => {
            const path = this.buildPath(parentPath, item.name);
            const rewritten = Object.assign({}, item, {
                nodeId: this.rewriteInheritedNodeId(item.nodeId, typePrefix, instancePrefix)
            });
            if (kind === "alarm") {
                rewritten.variableNodeId = this.rewriteInheritedAlarmVariableRef(
                    item.variableNodeId, typePrefix, instancePrefix, parentPath
                );
            }
            desiredEntries.set(path, this.buildEntryDefinition(kind, rewritten, path, parentPath, relationship));
            if (kind === "folder" || kind === "object") {
                this.collectInheritedEntries(desiredEntries, item, path, typePrefix, instancePrefix);
            }
        };

        (config.variables || []).forEach((item) => collect("variable", item, "componentOf"));
        (config.methods || []).forEach((item) => collect("method", item, "componentOf"));
        (config.folders || []).forEach((item) => collect("folder", item, "componentOf"));
        (config.objects || []).forEach((item) => collect("object", item, "componentOf"));
        (config.alarms || []).forEach((item) => collect("alarm", item, "componentOf"));
    }

    expandObjectTypeInstanceConfig(instanceConfig, objectTypeConfigs, stack) {
        const typeName = instanceConfig.objectsType;
        if (stack.indexOf(typeName) !== -1) {
            throw new Error("Circular object type reference: " + stack.concat(typeName).join(" -> "));
        }

        const baseConfig = objectTypeConfigs.get(typeName);
        if (!baseConfig) {
            throw new Error("Unknown object type: " + typeName);
        }

        return this.mergeObjectTypeConfigs(baseConfig, instanceConfig, objectTypeConfigs, stack.concat(typeName));
    }

    mergeObjectTypeConfigs(baseConfig, instanceConfig, objectTypeConfigs, stack) {
        const merged = {
            name: instanceConfig.name,
            displayName: instanceConfig.displayName || instanceConfig.name,
            description: instanceConfig.description || "",
            folders: this.cloneConfigs(baseConfig.folders),
            objects: this.cloneConfigs(baseConfig.objects),
            variables: this.cloneConfigs(baseConfig.variables),
            methods: this.cloneConfigs(baseConfig.methods),
            alarms: this.cloneConfigs(baseConfig.alarms),
            objectsTypes: []
        };

        const baseInstances = Array.isArray(baseConfig.objectsTypes) ? baseConfig.objectsTypes : [];
        const instanceOverrides = Array.isArray(instanceConfig.objectsTypes) ? instanceConfig.objectsTypes : [];

        merged.objectsTypes = baseInstances
            .map((nestedInstanceConfig) => this.mergeNestedObjectTypeInstance(nestedInstanceConfig, objectTypeConfigs, stack))
            .concat(this.cloneConfigs(instanceOverrides));

        merged.folders = merged.folders.concat(this.cloneConfigs(instanceConfig.folders));
        merged.objects = merged.objects.concat(this.cloneConfigs(instanceConfig.objects));
        merged.variables = merged.variables.concat(this.cloneConfigs(instanceConfig.variables));
        merged.methods = merged.methods.concat(this.cloneConfigs(instanceConfig.methods));
        merged.alarms = merged.alarms.concat(this.cloneConfigs(instanceConfig.alarms));

        return merged;
    }

    mergeNestedObjectTypeInstance(instanceConfig, objectTypeConfigs, stack) {
        const cloned = this.cloneConfig(instanceConfig);
        if (cloned && cloned.objectsType) {
            const typeName = cloned.objectsType;
            if (stack.indexOf(typeName) !== -1) {
                throw new Error("Circular object type reference: " + stack.concat(typeName).join(" -> "));
            }
            if (!objectTypeConfigs.has(typeName)) {
                throw new Error("Unknown object type: " + typeName);
            }
        }
        return cloned;
    }

    cloneConfigs(items) {
        return Array.isArray(items) ? items.map((item) => this.cloneConfig(item)) : [];
    }

    cloneConfig(item) {
        return item ? JSON.parse(JSON.stringify(item)) : item;
    }

    rewriteAlarmVariablePaths(branchConfig, currentPath, rootInstancePath) {
        if (!branchConfig || typeof branchConfig !== "object") {
            return;
        }

        (Array.isArray(branchConfig.alarms) ? branchConfig.alarms : []).forEach((alarmConfig) => {
            const variableNodeId = String(alarmConfig.variableNodeId || "").trim();
            if (!variableNodeId) {
                return;
            }

            if (variableNodeId.indexOf(".") === 0) {
                alarmConfig.variableNodeId = this.resolveObjectTypeRelativeReference(rootInstancePath, variableNodeId);
                return;
            }

            if (variableNodeId.indexOf(currentPath + ".") === 0 || variableNodeId === currentPath) {
                return;
            }

            if (variableNodeId.indexOf(rootInstancePath + ".") === 0 || variableNodeId === rootInstancePath) {
                return;
            }

            if (variableNodeId.indexOf("__objectTypes.") === 0) {
                return;
            }

            alarmConfig.variableNodeId = currentPath + "." + variableNodeId;
        });

        (Array.isArray(branchConfig.folders) ? branchConfig.folders : []).forEach((folderConfig) => {
            this.rewriteAlarmVariablePaths(folderConfig, this.buildPath(currentPath, folderConfig.name), rootInstancePath);
        });

        (Array.isArray(branchConfig.objects) ? branchConfig.objects : []).forEach((objectConfig) => {
            this.rewriteAlarmVariablePaths(objectConfig, this.buildPath(currentPath, objectConfig.name), rootInstancePath);
        });
    }

    buildEntryDefinition(kind, config, path, parentPath, relationship) {
        return {
            kind,
            path,
            parentPath,
            relationship,
            config,
            signature: this.buildSignature(kind, config, parentPath, relationship)
        };
    }

    normalizeAccessPermissions(config) {
        const rawPermissions = config && (config.accessPermission || config.accessPermissions);
        if (!Array.isArray(rawPermissions) || !rawPermissions.length) {
            return ["public"];
        }

        const seen = new Set();
        const normalized = rawPermissions.reduce((result, value) => {
            const permission = String(value || "").trim().toLowerCase();
            if (!permission || seen.has(permission)) {
                return result;
            }
            seen.add(permission);
            result.push(permission);
            return result;
        }, []);

        return normalized.length ? normalized : ["public"];
    }

    resolvePermissionRoleId(permission) {
        const normalized = String(permission || "").trim().toLowerCase();
        if (!normalized) {
            return null;
        }

        const wellKnownRoles = {
            public: ["WellKnownRole_Anonymous", "WellKnownRole_AuthenticatedUser"],
            anonymous: ["WellKnownRole_Anonymous"],
            authenticated: ["WellKnownRole_AuthenticatedUser"],
            authenticateduser: ["WellKnownRole_AuthenticatedUser"],
            operator: ["WellKnownRole_Operator"],
            supervisor: ["WellKnownRole_Supervisor"],
            engineer: ["WellKnownRole_Engineer"],
            engineering: ["WellKnownRole_Engineer"],
            observer: ["WellKnownRole_Observer"],
            admin: ["WellKnownRole_ConfigureAdmin"],
            configureadmin: ["WellKnownRole_ConfigureAdmin"],
            securityadmin: ["WellKnownRole_SecurityAdmin"]
        };

        if (wellKnownRoles[normalized]) {
            return wellKnownRoles[normalized].map((roleId) => resolveNodeId(roleId));
        }

        return [resolveNodeId("ns=1;s=NodeRedRole/" + this.sanitizeRoleSegment(normalized))];
    }

    sanitizeRoleSegment(value) {
        return String(value || "")
            .trim()
            .toLowerCase()
            .replace(/\s+/g, "_")
            .replace(/[^a-z0-9._-]/g, "_");
    }

    buildPermissionMask(kind, config) {
        if (kind === "method") {
            return PermissionType.Browse | PermissionType.Call;
        }

        const basePermissions = PermissionType.Browse | PermissionType.Read;
        if (kind === "alarm") {
            return basePermissions | PermissionType.ReceiveEvents;
        }

        if (kind === "variable" && config && config.access === "readwrite") {
            return basePermissions | PermissionType.Write;
        }

        return basePermissions;
    }

    buildRolePermissions(kind, config) {
        if (this.authorizationDisabled) {
            return undefined;
        }

        const permissions = this.normalizeAccessPermissions(config);
        const permissionMask = this.buildPermissionMask(kind, config);
        const rolePermissions = [];
        const seen = new Set();

        permissions.forEach((permission) => {
            const roleIds = this.resolvePermissionRoleId(permission);
            (roleIds || []).forEach((roleId) => {
                const key = coerceNodeId(roleId).toString();
                if (seen.has(key)) {
                    return;
                }
                seen.add(key);
                rolePermissions.push({
                    roleId,
                    permissions: permissionMask
                });
            });
        });

        return rolePermissions.length ? rolePermissions : undefined;
    }

    buildSignature(kind, config, parentPath, relationship) {
        if (kind === "variable") {
            return JSON.stringify({
                kind,
                parentPath,
                relationship,
                nodeId: config.nodeId || "",
                namespaceId: this.resolveNamespaceId(config),
                displayName: config.displayName || config.name,
                description: config.description || "",
                type: config.type,
                access: config.access,
                isArray: this.isArrayValue(config.value),
                accessPermission: this.normalizeAccessPermissions(config)
            });
        }

        if (kind === "method") {
            return JSON.stringify({
                kind,
                parentPath,
                relationship,
                nodeId: config.nodeId || "",
                namespaceId: this.resolveNamespaceId(config),
                displayName: config.displayName || config.name,
                description: config.description || "",
                accessPermission: this.normalizeAccessPermissions(config),
                inputs: Array.isArray(config.inputs) ? config.inputs : [],
                outputs: Array.isArray(config.outputs) ? config.outputs : []
            });
        }

        if (kind === "objectTypeInstance") {
            return JSON.stringify({
                kind,
                parentPath,
                relationship,
                nodeId: config.nodeId || "",
                namespaceId: this.resolveNamespaceId(config),
                displayName: config.displayName || config.name,
                description: config.description || "",
                accessPermission: this.normalizeAccessPermissions(config),
                objectsType: config.objectsType
            });
        }

        return JSON.stringify({
            kind,
            parentPath,
            relationship,
            nodeId: config.nodeId || "",
            namespaceId: this.resolveNamespaceId(config),
            displayName: config.displayName || config.name,
            description: config.description || "",
            accessPermission: this.normalizeAccessPermissions(config)
        });
    }

    collectRemovalRoots(desiredEntries) {
        const candidates = [];

        this.nodeEntries.forEach((entry, path) => {
            const desired = desiredEntries.get(path);

            if (!desired) {
                candidates.push(path);
                return;
            }

            if (entry.kind !== desired.kind || entry.signature !== desired.signature) {
                candidates.push(path);
            }
        });

        return collapsePaths(candidates);
    }

    updateExistingNodes(desiredEntries) {
        desiredEntries.forEach((desired, path) => {
            const existing = this.nodeEntries.get(path);
            if (!existing || existing.kind !== desired.kind) {
                return;
            }

            if (existing.kind === "variable") {
                const record = this.variableStore.get(path);
                if (record) {
                    record.setRuntimeValue(desired.config.value);
                }
            }
            if (existing.kind === "objectTypeDefinition") {
                const typeEntry = this.objectTypeStore.get(desired.config.name);
                if (typeEntry) typeEntry.config = desired.config;
            }
        });
    }

    createMissingNodes(desiredEntries) {
        const ordered = Array.from(desiredEntries.values()).sort(compareEntryCreationOrder);
        ordered.forEach((definition) => {
            if (this.nodeEntries.has(definition.path)) {
                return;
            }

            this.createNode(definition);
        });
    }

    createNode(definition) {
        const parentNode = this.resolveParentNode(definition.parentPath);



        if (definition.kind === "folder") {
            this.addFolder(parentNode, definition.config, definition.parentPath, definition.relationship, definition.path);
            return;
        }

        if (definition.kind === "objectTypeDefinition") {

            this.addObjectTypeDefinition(definition.config);
            return;
        }

        if (definition.kind === "enumeration") {
            this.addEnumerationTypeDefinition(definition.config);
            return;
        }

        if (definition.kind === "object") {
            this.addObject(parentNode, definition.config, definition.parentPath, definition.relationship, definition.path);
            return;
        }

        if (definition.kind === "objectTypeInstance") {
            this.addObjectTypeInstance(parentNode, definition.config, definition.parentPath, definition.relationship, definition.path);
            return;
        }

        if (definition.kind === "alarm") {
            this.addAlarm(parentNode, definition.config, definition.parentPath, definition.relationship, definition.path);
            return;

        }

        if (definition.kind === "variable") {
            this.addVariable(parentNode, definition.config, definition.parentPath, definition.path);
            return;
        }

        if (definition.kind === "method") {
            this.addMethod(parentNode, definition.config, definition.parentPath, definition.path);
        }


    }

    resolveParentNode(parentPath) {
        if (!parentPath) {
            return this.server.engine.addressSpace.rootFolder.objects;
        }

        const parentEntry = this.nodeEntries.get(parentPath);
        if (!parentEntry || !parentEntry.node) {
            throw new Error("Parent node is not available for path: " + parentPath);
        }

        return parentEntry.node;
    }

    removeSubtree(rootPath) {
        const affectedPaths = Array.from(this.nodeEntries.keys())
            .filter((path) => isSamePathOrDescendant(path, rootPath))
            .sort(comparePathDepthDesc);

        affectedPaths.forEach((path) => this.removeSingleNode(path));
    }

    removeSingleNode(path) {
        const entry = this.nodeEntries.get(path);
        if (!entry) {
            return;
        }

        if (entry.kind === "variable") {
            const record = this.variableStore.get(path);
            if (record && record.nodeIdKey) {
                this.variableNodeIdStore.delete(record.nodeIdKey);
            }
            this.variableStore.delete(path);
        }

        if (entry.kind === "objectTypeDefinition") {
            this.objectTypeStore.delete(entry.config.name);
        }

        if (entry.kind === "enumeration" && this.enumerationStore) {
            this.enumerationStore.delete(entry.config.name);
        }

        try {
            entry.namespace.deleteNode(entry.node);

        } catch (error) {
            console.error("error removeSingleNode")
            console.error(error)
            this.node.debug("Ignoring deleteNode error for " + path + ": " + error.message);
        }



        this.nodeEntries.delete(path);
    }

    addObject(parentNode, objectConfig, parentPath, relationship, pathOverride) {
        const namespace = this.getNamespaceForConfig(objectConfig);

        const addressSpace = this.server.engine.addressSpace;
        const serverNode = addressSpace.rootFolder.objects.server;


        const objectName = objectConfig.name;
        const nextPath = pathOverride || this.buildPath(parentPath, objectName);
        const nodeId = this.resolveNodeId(objectConfig, nextPath, namespace);
        const existingNode = addressSpace.findNode(nodeId);
        if (existingNode) {
            this.registerNodeEntry("object", nextPath, parentPath, relationship, objectConfig, existingNode, namespace);
            return;
        }

        const options = {
            browseName: objectConfig.displayName || objectName,
            displayName: objectConfig.displayName || objectName,
            description: objectConfig.description || "",
            nodeId: nodeId,
            rolePermissions: this.buildRolePermissions("object", objectConfig),
            eventNotifier: 1, //enabled_events,
            eventSourceOf: serverNode
        };

        if (relationship === "organizedBy") {
            options.organizedBy = parentNode;
        } else {
            options.componentOf = parentNode;
        }

        if (this.isObjectTypePath(parentPath)) {
            options.modellingRule = "Mandatory";
        }

        const objectNode = namespace.addObject(options);
        this.registerNodeEntry("object", nextPath, parentPath, relationship, objectConfig, objectNode, namespace);
    }

    addObjectTypeDefinition(objectTypeConfig) {
        const namespace = this.getNamespaceForConfig(objectTypeConfig);
        const path = this.buildObjectTypePath(objectTypeConfig.name);
        const nodeId = this.resolveNodeId(objectTypeConfig, path, namespace);
        const addressSpace = this.server.engine.addressSpace;
        const existingNode = addressSpace.findNode(nodeId);
        if (existingNode) {
            this.registerNodeEntry("objectTypeDefinition", path, "", "typeDefinition", objectTypeConfig, existingNode, namespace);
            this.objectTypeStore.set(objectTypeConfig.name, {
                node: existingNode,
                config: objectTypeConfig,
                path: path,
                namespace: namespace
            });
            return;
        }

        const objectTypeNode = namespace.addObjectType({
            browseName: objectTypeConfig.name,
            displayName: objectTypeConfig.displayName || objectTypeConfig.name,
            description: objectTypeConfig.description || "",
            nodeId: nodeId,
            rolePermissions: this.buildRolePermissions("objectTypeDefinition", objectTypeConfig),
            subtypeOf: "BaseObjectType"
        });


        const path2 = this.buildObjectTypePath(objectTypeConfig.name);



        this.registerNodeEntry("objectTypeDefinition", path2, "", "typeDefinition", objectTypeConfig, objectTypeNode, namespace);
        this.objectTypeStore.set(objectTypeConfig.name, {
            node: objectTypeNode,
            config: objectTypeConfig,
            path: path2,
            namespace: namespace
        });
    }

    addEnumerationTypeDefinition(config) {
        const namespace = this.getNamespaceForConfig(config);
        const path = this.buildEnumerationPath(config.name);
        const nodeId = this.resolveNodeId(config, path, namespace);
        const addressSpace = this.server.engine.addressSpace;
        const existingNode = addressSpace.findNode(nodeId);
        if (existingNode) {
            this.registerNodeEntry("enumeration", path, "", "typeDefinition", config, existingNode, namespace);
            if (!this.enumerationStore) this.enumerationStore = new Map();
            this.enumerationStore.set(config.name, {
                node: existingNode,
                config: config,
                path: path,
                namespace: namespace
            });
            return;
        }

        const enumTypeNode = namespace.addEnumerationType({
            browseName: config.displayName || config.name,
            displayName: config.displayName || config.name,
            description: config.description || "",
            nodeId: nodeId,
            enumeration: config.enumeration
        });

        const path2 = this.buildEnumerationPath(config.name);

        this.registerNodeEntry("enumeration", path2, "", "typeDefinition", config, enumTypeNode, namespace);
        if (!this.enumerationStore) this.enumerationStore = new Map();
        this.enumerationStore.set(config.name, {
            node: enumTypeNode,
            config: config,
            path: path2,
            namespace: namespace
        });
    }

    addObjectTypeInstance(parentNode, instanceConfig, parentPath, relationship, pathOverride) {
        const objectTypeEntry = this.objectTypeStore.get(instanceConfig.objectsType);
        if (!objectTypeEntry || !objectTypeEntry.node) {
            throw new Error("Object type is not available for instance " + instanceConfig.name + ": " + instanceConfig.objectsType);
        }

        const addressSpace = this.server.engine.addressSpace;
        const serverNode = addressSpace.rootFolder.objects.server;

        const objectName = instanceConfig.name;
        const nextPath = pathOverride || this.buildPath(parentPath, objectName);
        const namespace = this.getNamespaceForConfig(instanceConfig);
        const nodeId = this.resolveNodeId(instanceConfig, nextPath, namespace);

        const existingNode = addressSpace.findNode(nodeId);
        if (existingNode) {
            this.registerNodeEntry("objectTypeInstance", nextPath, parentPath, relationship, instanceConfig, existingNode, namespace);
            this.createInheritedChildren(existingNode, nextPath, instanceConfig, namespace);
            return;
        }

        const options = {
            browseName: instanceConfig.displayName || objectName,
            displayName: instanceConfig.displayName || objectName,
            description: instanceConfig.description || "",
            nodeId: nodeId,
            rolePermissions: this.buildRolePermissions("objectTypeInstance", instanceConfig),
            typeDefinition: objectTypeEntry.node.nodeId,
            eventNotifier: 1,
            eventSourceOf: serverNode
        };

        if (relationship === "organizedBy") {
            options.organizedBy = parentNode;
        } else {
            options.componentOf = parentNode;
        }

        const objectNode = namespace.addObject(options);

        // Remove automatically instantiated children to let createInheritedChildren 
        // create them with the correct rewritten NodeIds.
        const autoChildren = [];
        if (typeof objectNode.getComponents === "function") autoChildren.push(...objectNode.getComponents());
        if (typeof objectNode.getProperties === "function") autoChildren.push(...objectNode.getProperties());
        if (typeof objectNode.getMethods === "function") autoChildren.push(...objectNode.getMethods());
        for (const child of autoChildren) {
            try {
                addressSpace.deleteNode(child.nodeId);
            } catch (err) {
                // Ignore
            }
        }

        this.registerNodeEntry("objectTypeInstance", nextPath, parentPath, relationship, instanceConfig, objectNode, namespace);

        // Create the inherited children explicitly using the configs that opcua-config.js
        // already rewrote with the correct instance nodeIds (e.g. server1.newObjectType.cmd_on).
        // We do NOT call instantiate() because node-opcua cannot auto-assign nodeIds for the
        // cloned children when the type children already have explicit string nodeIds registered.
        this.createInheritedChildren(objectNode, nextPath, instanceConfig, namespace);
    }

    createInheritedChildren(instanceNode, instancePath, instanceConfig, namespace) {
        const typeEntry = this.objectTypeStore.get(instanceConfig.objectsType);
        if (!typeEntry) return;

        // Extract the type's nodeId value prefix (e.g. "Motor_type2") and the
        // instance's nodeId value prefix (e.g. "server1.newObjectType") so we can
        // rewrite every child nodeId from the type to the instance on-the-fly.
        const typeNodeId = typeEntry.config.nodeId || ("ns=2;s=" + typeEntry.config.name);
        const instanceNodeId = instanceConfig.nodeId || instanceNode.nodeId.toString();
        const typePrefix = this.extractNodeIdStringValue(typeNodeId);
        const instancePrefix = this.extractNodeIdStringValue(instanceNodeId);

        this.createInheritedBranchChildren(typeEntry.config, instanceNode, instancePath, typePrefix, instancePrefix);
    }

    extractNodeIdStringValue(nodeId) {
        const m = String(nodeId || "").match(/(?:^|;)[si]=(.+)$/);
        return m ? m[1] : "";
    }

    rewriteInheritedNodeId(nodeId, typePrefix, instancePrefix) {
        if (!nodeId || !typePrefix || !instancePrefix) return nodeId;
        const m = String(nodeId).match(/^(ns=\d+;[si]=)([\s\S]*)$/);
        if (m && m[2].startsWith(typePrefix)) {
            return m[1] + instancePrefix + m[2].slice(typePrefix.length);
        }
        return nodeId;
    }

    /**
     * Rewrites an alarm variableNodeId from the type to the instance.
     * Handles three formats:
     *   1. Full nodeId: "ns=2;s=motor.status" → "ns=2;s=myserver.motor01.status"
     *   2. Plain type-relative path: "motor.status" → resolved to instance variable path
     *   3. Bare variable name: "status" → resolved relative to instance path
     */
    rewriteInheritedAlarmVariableRef(variableRef, typePrefix, instancePrefix, instancePath) {
        if (!variableRef) return variableRef;
        const ref = String(variableRef).trim();

        // Try full nodeId rewrite first (ns=X;s=...)
        const rewritten = this.rewriteInheritedNodeId(ref, typePrefix, instancePrefix);
        if (rewritten !== ref) {
            return rewritten;
        }

        // Plain path starting with typePrefix (e.g. "motor.status" → "myserver.motor01.status")
        if (typePrefix && instancePrefix && ref.startsWith(typePrefix)) {
            return instancePrefix + ref.slice(typePrefix.length);
        }

        // Bare variable name (e.g. "status") → resolve relative to instance path
        if (ref.indexOf(".") === -1 && instancePath) {
            return this.buildPath(instancePath, ref);
        }

        return ref;
    }

    createInheritedBranchChildren(typeConfig, parentOpcNode, parentPath, typePrefix, instancePrefix) {
        const variables = Array.isArray(typeConfig.variables) ? typeConfig.variables : [];
        const methods = Array.isArray(typeConfig.methods) ? typeConfig.methods : [];
        const folders = Array.isArray(typeConfig.folders) ? typeConfig.folders : [];
        const objects = Array.isArray(typeConfig.objects) ? typeConfig.objects : [];
        const alarms = Array.isArray(typeConfig.alarms) ? typeConfig.alarms : [];

        variables.forEach((varConfig) => {
            const childPath = this.buildPath(parentPath, varConfig.name);
            const rewrittenConfig = Object.assign({}, varConfig, {
                nodeId: this.rewriteInheritedNodeId(varConfig.nodeId, typePrefix, instancePrefix)
            });
            this.addVariable(parentOpcNode, rewrittenConfig, parentPath, childPath);
        });

        methods.forEach((methodConfig) => {
            const childPath = this.buildPath(parentPath, methodConfig.name);
            const rewrittenConfig = Object.assign({}, methodConfig, {
                nodeId: this.rewriteInheritedNodeId(methodConfig.nodeId, typePrefix, instancePrefix)
            });
            this.addMethod(parentOpcNode, rewrittenConfig, parentPath, childPath);
        });

        folders.forEach((folderConfig) => {
            const childPath = this.buildPath(parentPath, folderConfig.name);
            const rewrittenConfig = Object.assign({}, folderConfig, {
                nodeId: this.rewriteInheritedNodeId(folderConfig.nodeId, typePrefix, instancePrefix)
            });
            this.addFolder(parentOpcNode, rewrittenConfig, parentPath, "componentOf", childPath);
            const childNode = this.nodeEntries.get(childPath) && this.nodeEntries.get(childPath).node;
            if (childNode) {
                this.createInheritedBranchChildren(folderConfig, childNode, childPath, typePrefix, instancePrefix);
            }
        });

        objects.forEach((objectConfig) => {
            const childPath = this.buildPath(parentPath, objectConfig.name);
            const rewrittenConfig = Object.assign({}, objectConfig, {
                nodeId: this.rewriteInheritedNodeId(objectConfig.nodeId, typePrefix, instancePrefix)
            });
            this.addObject(parentOpcNode, rewrittenConfig, parentPath, "componentOf", childPath);
            const childNode = this.nodeEntries.get(childPath) && this.nodeEntries.get(childPath).node;
            if (childNode) {
                this.createInheritedBranchChildren(objectConfig, childNode, childPath, typePrefix, instancePrefix);
            }
        });

        alarms.forEach((alarmConfig) => {
            const childPath = this.buildPath(parentPath, alarmConfig.name);
            const rewrittenConfig = Object.assign({}, alarmConfig, {
                nodeId: this.rewriteInheritedNodeId(alarmConfig.nodeId, typePrefix, instancePrefix),
                variableNodeId: this.rewriteInheritedAlarmVariableRef(
                    alarmConfig.variableNodeId, typePrefix, instancePrefix, parentPath
                )
            });
            this.addAlarm(parentOpcNode, rewrittenConfig, parentPath, "componentOf", childPath);
        });
    }

    addAlarm(parentNode, alarmConfig, parentPath, relationship, pathOverride) {



        try {

            const name = alarmConfig.name;
            const variableNodeId = alarmConfig.variableNodeId;
            const objectName = alarmConfig.name;
            const nextPath = pathOverride || this.buildPath(parentPath, objectName);
            const path = pathOverride || this.buildPath(parentPath, name);
            const namespace = this.getNamespaceForConfig(alarmConfig);
            const options = {
                browseName: alarmConfig.displayName || objectName,
                displayName: alarmConfig.displayName || objectName,
                description: alarmConfig.description || "",
                nodeId: this.resolveNodeId(alarmConfig, nextPath, namespace),
                eventNotifier: 1 //enabled_events
            };

            if (relationship === "organizedBy") {
                options.organizedBy = parentNode;
            } else {
                options.componentOf = parentNode;
            }

            const variableToMonitor = this.resolveAlarmVariableRecord(parentPath, parentNode, variableNodeId)

            const sourceName = variableToMonitor.node.displayName[0].text

            const browseName = alarmConfig.displayName || objectName;
            const inputNode = variableToMonitor.node;

            const conditionName = alarmConfig.displayName || objectName
            const nodeId = this.resolveNodeId(alarmConfig, nextPath, namespace)

            const addressSpace = this.server.engine.addressSpace;
            const existingNode = addressSpace.findNode(nodeId);
            if (existingNode) {
                if (alarmConfig.type === "levelAlarm") {
                    const lowLow = existingNode.getPropertyByName("lowLowLimit");
                    if (lowLow) lowLow.setValueFromSource({ dataType: DataType.Int32, value: alarmConfig.lowLowLimit });
                    const low = existingNode.getPropertyByName("lowLimit");
                    if (low) low.setValueFromSource({ dataType: DataType.Int32, value: alarmConfig.lowLimit });
                    const highHigh = existingNode.getPropertyByName("highHighLimit");
                    if (highHigh) highHigh.setValueFromSource({ dataType: DataType.Int32, value: alarmConfig.highHighLimit });
                    const high = existingNode.getPropertyByName("highLimit");
                    if (high) high.setValueFromSource({ dataType: DataType.Int32, value: alarmConfig.highLimit });
                }
                const enabled = existingNode.getPropertyByName("enabled");
                if (enabled) enabled.setValueFromSource({ dataType: DataType.Boolean, value: alarmConfig.enabled });
                existingNode.sourceName.setValueFromSource({ dataType: DataType.String, value: sourceName });
                existingNode.alarmConfig = alarmConfig;

                const alarmRolePermissions = this.buildRolePermissions("alarm", alarmConfig);
                if (alarmRolePermissions) {
                    existingNode.setRolePermissions(alarmRolePermissions);
                }
                existingNode.path = nextPath;

                variableToMonitor.alarm = {
                    node: existingNode,
                    alarmConfig: alarmConfig,
                };
                this.registerNodeEntry("alarm", nextPath, parentPath, relationship, alarmConfig, existingNode, namespace);
                return;
            }

            const alarmNode = this.addressSpaceAlarm.createAlarm(namespace, browseName, parentNode, inputNode, conditionName, nodeId, sourceName, alarmConfig)
            const alarmRolePermissions = this.buildRolePermissions("alarm", alarmConfig);
            if (alarmNode && alarmRolePermissions) {
                alarmNode.setRolePermissions(alarmRolePermissions);
            }
            if (alarmNode) {
                alarmNode.path = nextPath;
            }




            // register alarm
            variableToMonitor.alarm = {
                node: alarmNode,
                alarmConfig: alarmConfig,
            }
            // const alarmNode = this.namespace.instantiateOffNormalAlarm(options);
            this.registerNodeEntry("alarm", nextPath, parentPath, relationship, alarmConfig, alarmNode, namespace);




        } catch (error) {

            if (error && error.message && error.message.indexOf("Unknown alarm variable reference:") === 0) {
                this.queuePendingAlarm(parentNode, alarmConfig, parentPath, relationship);
                return;
            }
            console.error("erro addAlarm")
            console.error(error)
        }


    }

    queuePendingAlarm(parentNode, alarmConfig, parentPath, relationship) {
        const path = this.buildPath(parentPath, alarmConfig.name);
        const alreadyQueued = this.pendingAlarms.some((item) => item.path === path);
        if (alreadyQueued) {
            return;
        }

        this.pendingAlarms.push({
            path: path,
            parentNode: parentNode,
            alarmConfig: this.cloneConfig(alarmConfig),
            parentPath: parentPath,
            relationship: relationship
        });
    }

    flushPendingAlarms() {
        if (!this.pendingAlarms.length) {
            return;
        }

        const pending = this.pendingAlarms.slice();
        this.pendingAlarms = [];

        pending.forEach((item) => {
            if (this.nodeEntries.has(item.path)) {
                return;
            }

            this.addAlarm(item.parentNode, item.alarmConfig, item.parentPath, item.relationship);
        });

        if (this.pendingAlarms.length) {
            const unresolved = this.pendingAlarms.map((item) => item.path).join(", ");
            this.pendingAlarms = [];
            throw new Error("Unresolved alarms after build: " + unresolved);
        }
    }




    addFolder(parentNode, folderConfig, parentPath, relationship, pathOverride) {
        const namespace = this.getNamespaceForConfig(folderConfig);

        const addressSpace = this.server.engine.addressSpace;
        const serverNode = addressSpace.rootFolder.objects.server;

        const folderName = folderConfig.name;
        const nextPath = pathOverride || this.buildPath(parentPath, folderName);
        const nodeId = this.resolveNodeId(folderConfig, nextPath, namespace);
        const existingNode = addressSpace.findNode(nodeId);
        if (existingNode) {
            this.registerNodeEntry("folder", nextPath, parentPath, relationship, folderConfig, existingNode, namespace);
            return;
        }

        const options = {
            browseName: folderConfig.displayName || folderName,
            displayName: folderConfig.displayName || folderName,
            description: folderConfig.description || "",
            nodeId: nodeId,
            rolePermissions: this.buildRolePermissions("folder", folderConfig),
            typeDefinition: "FolderType",
            eventSourceOf: serverNode,
            eventNotifier: 1 //enabled_events
        };

        if (relationship === "organizedBy") {
            options.organizedBy = parentNode;
        } else {
            options.componentOf = parentNode;
        }

        if (this.isObjectTypePath(parentPath)) {
            options.modellingRule = "Mandatory";
        }

        const folderNode = namespace.addObject(options);
        this.registerNodeEntry("folder", nextPath, parentPath, relationship, folderConfig, folderNode, namespace);
    }

    resolveDataType(type) {
        if (DATA_TYPE_MAP[type]) return DATA_TYPE_MAP[type];
        if (this.enumerationStore && this.enumerationStore.has(type)) {
            return this.enumerationStore.get(type).node.nodeId;
        }
        return type;
    }

    addVariable(parentNode, variableConfig, parentPath, pathOverride) {
        const namespace = this.getNamespaceForConfig(variableConfig);
        const name = variableConfig.name;
        const type = variableConfig.type;
        const access = variableConfig.access;
        const path = pathOverride || this.buildPath(parentPath, name);
        const nodeId = this.resolveNodeId(variableConfig, path, namespace);
        const browseName = variableConfig.displayName || name;
        let initialValue = variableConfig.value;
        if (browseName === "AcceptAllCertificates" && this.server && this.server.serverCertificateManager) {
            initialValue = this.server.serverCertificateManager.automaticallyAcceptUnknownCertificate;
        }
        
        const dimensions = this.getArrayDimensions(initialValue, type);
        const state = {
            type,
            access,
            isArray: this.isArrayValue(initialValue),
            isMatrix: !!dimensions,
            dimensions: dimensions,
            currentValue: this.coerceValue(initialValue, type, this.isArrayValue(initialValue))
        };

        const addressSpace = this.server.engine.addressSpace;
        const existingNode = addressSpace.findNode(nodeId);
        if (existingNode) {
            this.registerNodeEntry("variable", path, parentPath, "componentOf", variableConfig, existingNode, namespace);
            const record = {
                node: existingNode,
                path: path,
                nodeId: nodeId,
                nodeIdKey: this.normalizeNodeIdKey(nodeId),
                type: state.type,
                isArray: state.isArray,
                isMatrix: state.isMatrix,
                dimensions: state.dimensions,
                getValue: () => state.currentValue,
                setRuntimeValue: (nextValue) => {
                    if (state.isMatrix) {
                        let parsedVal = nextValue;
                        if (typeof nextValue === "string") {
                            const trimmed = nextValue.trim();
                            if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
                                parsedVal = JSON.parse(trimmed);
                            }
                        }
                        const dims = this.getArrayDimensions(parsedVal, state.type);
                        if (dims) {
                            state.dimensions = dims;
                            state.currentValue = this.coerceValue(parsedVal, state.type, true);
                        } else {
                            const coercedFlat = this.coerceValue(parsedVal, state.type, true);
                            state.currentValue = this.reshapeArray(coercedFlat, state.dimensions);
                        }
                    } else {
                        state.currentValue = this.coerceValue(nextValue, state.type, state.isArray);
                    }
                    return state.currentValue;
                },
                setValue: (nextValue) => {
                    if (state.access !== "readwrite") {
                        throw new Error("Tag is read-only: " + path);
                    }

                    if (state.isMatrix) {
                        let parsedVal = nextValue;
                        if (typeof nextValue === "string") {
                            const trimmed = nextValue.trim();
                            if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
                                parsedVal = JSON.parse(trimmed);
                            }
                        }
                        const dims = this.getArrayDimensions(parsedVal, state.type);
                        if (dims) {
                            state.dimensions = dims;
                            state.currentValue = this.coerceValue(parsedVal, state.type, true);
                        } else {
                            const coercedFlat = this.coerceValue(parsedVal, state.type, true);
                            state.currentValue = this.reshapeArray(coercedFlat, state.dimensions);
                        }
                    } else {
                        state.currentValue = this.coerceValue(nextValue, state.type, state.isArray);
                    }

                    const alarm = this.variableStore.get(path).alarm;
                    if (alarm) this.addressSpaceAlarm.checkAlarm(alarm, state.currentValue);

                    return state.currentValue;
                }
            };
            this.variableStore.set(path, record);
            this.variableNodeIdStore.set(record.nodeIdKey, record);
            if (initialValue !== undefined) {
                record.setRuntimeValue(initialValue);
            }
            if (variableConfig.historizing) {
                this.setupHistorizing(existingNode, variableConfig, path, nodeId);
            }
            this.wrapVariableNode(existingNode, path, nodeId, browseName, state);
            return;
        }

        const variableNode = namespace.addVariable({
            componentOf: parentNode,
            browseName,
            displayName: browseName,
            description: variableConfig.description || "",
            nodeId,
            rolePermissions: this.buildRolePermissions("variable", variableConfig),
            dataType: this.resolveDataType(type),
            modellingRule: this.isObjectTypePath(parentPath) ? "Mandatory" : undefined,
            valueRank: state.isMatrix ? state.dimensions.length : (state.isArray ? 1 : -1),
            arrayDimensions: state.isMatrix ? state.dimensions : undefined,
            accessLevel: access === "readwrite" ? "CurrentRead | CurrentWrite" : "CurrentRead",
            userAccessLevel: access === "readwrite" ? "CurrentRead | CurrentWrite" : "CurrentRead",
            minimumSamplingInterval: 500,
            value: {
                get: () => {
                    if (browseName === "AcceptAllCertificates" && this.server && this.server.serverCertificateManager) {
                        state.currentValue = this.server.serverCertificateManager.automaticallyAcceptUnknownCertificate;
                    }

                    let val = state.currentValue;
                    if (state.type === "Int64" || state.type === "UInt64") {
                        const bigIntToInt64Array = (v) => {
                            let bigintVal;
                            try {
                                bigintVal = BigInt(v);
                            } catch (e) {
                                bigintVal = 0n;
                            }
                            const mask = 0xFFFFFFFFFFFFFFFFn;
                            bigintVal = bigintVal & mask;

                            const high = Number(bigintVal >> 32n);
                            const low = Number(bigintVal & 0xFFFFFFFFn);
                            return [high, low];
                        };

                        if (state.isArray) {
                            val = this.recursiveMap(val, bigIntToInt64Array, state.type);
                        } else {
                            val = bigIntToInt64Array(val);
                        }
                    }

                    const variantOptions = {
                        dataType: DATA_TYPE_MAP[state.type] || DataType.Int32,
                        value: val
                    };

                    if (state.isMatrix) {
                        variantOptions.arrayType = VariantArrayType.Matrix;
                        variantOptions.dimensions = state.dimensions;
                        variantOptions.value = this.flattenMatrix(val, state.type);
                    } else if (state.type !== "ByteString" && this.isArrayValue(state.currentValue)) {
                        variantOptions.arrayType = VariantArrayType.Array;
                    } else if (state.type === "Int64" || state.type === "UInt64") {
                        variantOptions.arrayType = VariantArrayType.Scalar;
                    }

                    return new Variant(variantOptions);
                },
                set: (variant) => {
                    if (state.access !== "readwrite") {
                        return StatusCodes.BadNotWritable;
                    }

                    try {
                        let nextValue = variant.value;
                        if (state.isMatrix) {
                            const dims = variant.dimensions || state.dimensions;
                            state.dimensions = dims;
                            const coercedFlat = this.coerceValue(nextValue, state.type, true);
                            state.currentValue = this.reshapeArray(coercedFlat, dims);
                        } else {
                            state.currentValue = this.coerceValue(nextValue, state.type, state.isArray);
                        }

                        if (browseName === "AcceptAllCertificates" && this.server && this.server.serverCertificateManager) {
                            this.server.serverCertificateManager.automaticallyAcceptUnknownCertificate = !!state.currentValue;
                            console.log(`AcceptAllCertificates updated by client to: ${state.currentValue}`);
                            console.log(`Server Certificate Manager automaticallyAcceptUnknownCertificate is now: ${this.server.serverCertificateManager.automaticallyAcceptUnknownCertificate}`);
                        }

                        const record = this.variableStore.get(path);
                        const alarm = record ? record.alarm : null;
                        if (alarm) {
                            this.addressSpaceAlarm.checkAlarm(alarm, variant.value);
                        }

                        return StatusCodes.Good;
                    } catch (error) {
                        console.error("addVariable")
                        console.error(error)
                        return StatusCodes.BadTypeMismatch;
                    }
                }
            }
        });

        this.registerNodeEntry("variable", path, parentPath, "componentOf", variableConfig, variableNode, namespace);
        const record = {
            node: variableNode,
            path: path,
            nodeId: nodeId,
            nodeIdKey: this.normalizeNodeIdKey(nodeId),
            type: state.type,
            isArray: state.isArray,
            isMatrix: state.isMatrix,
            dimensions: state.dimensions,
            getValue: () => state.currentValue,
            setRuntimeValue: (nextValue) => {
                if (state.isMatrix) {
                    let parsedVal = nextValue;
                    if (typeof nextValue === "string") {
                        const trimmed = nextValue.trim();
                        if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
                            parsedVal = JSON.parse(trimmed);
                        }
                    }
                    const dims = this.getArrayDimensions(parsedVal, state.type);
                    if (dims) {
                        state.dimensions = dims;
                        state.currentValue = this.coerceValue(parsedVal, state.type, true);
                    } else {
                        const coercedFlat = this.coerceValue(parsedVal, state.type, true);
                        state.currentValue = this.reshapeArray(coercedFlat, state.dimensions);
                    }
                } else {
                    state.currentValue = this.coerceValue(nextValue, state.type, state.isArray);
                }
                return state.currentValue;
            },
            setValue: (nextValue) => {
                if (state.access !== "readwrite") {
                    throw new Error("Tag is read-only: " + path);
                }

                if (state.isMatrix) {
                    let parsedVal = nextValue;
                    if (typeof nextValue === "string") {
                        const trimmed = nextValue.trim();
                        if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
                            parsedVal = JSON.parse(trimmed);
                        }
                    }
                    const dims = this.getArrayDimensions(parsedVal, state.type);
                    if (dims) {
                        state.dimensions = dims;
                        state.currentValue = this.coerceValue(parsedVal, state.type, true);
                    } else {
                        const coercedFlat = this.coerceValue(parsedVal, state.type, true);
                        state.currentValue = this.reshapeArray(coercedFlat, state.dimensions);
                    }
                } else {
                    state.currentValue = this.coerceValue(nextValue, state.type, state.isArray);
                }

                const alarm = this.variableStore.get(path).alarm
                this.addressSpaceAlarm.checkAlarm(alarm, state.currentValue)

                return state.currentValue;
            }
        };
        this.variableStore.set(path, record);
        this.variableNodeIdStore.set(record.nodeIdKey, record);
        if (variableConfig.historizing) {
            this.setupHistorizing(variableNode, variableConfig, path, nodeId);
        }
        this.wrapVariableNode(variableNode, path, nodeId, browseName, state);
    }

    setupHistorizing(variableNode, variableConfig, path, nodeId) {
        if (!variableConfig || !variableConfig.historizing) {
            return;
        }

        try {
            const addressSpace = this.server.engine.addressSpace;
            if (!variableNode.$historicalDataConfiguration && !variableNode.historizing) {
                addressSpace.installHistoricalDataNode(variableNode);
            }
        } catch (e) {
            // Node might already have historical configuration or partial installation
        }

        variableNode.historizing = true;
        variableNode.accessLevel = (variableNode.accessLevel || 0) | 0x01 | 0x04;
        if (variableNode.userAccessLevel !== undefined) {
            variableNode.userAccessLevel = (variableNode.userAccessLevel || 0) | 0x01 | 0x04;
        }

        variableNode._historyRead = (context, historyReadDetails, indexRange, dataEncoding, continuationData, callback) => {
            const callId = Date.now() + "_" + Math.random();
            const username = (context && context.session && context.session.userIdentityToken && context.session.userIdentityToken.userName)
                ? context.session.userIdentityToken.userName
                : "anonymous";

            const startTime = (historyReadDetails && historyReadDetails.startTime) ? historyReadDetails.startTime : null;
            const endTime = (historyReadDetails && historyReadDetails.endTime) ? historyReadDetails.endTime : null;
            const numValuesPerNode = (historyReadDetails && historyReadDetails.numValuesPerNode !== undefined) ? historyReadDetails.numValuesPerNode : 0;
            const returnBounds = (historyReadDetails && historyReadDetails.returnBounds !== undefined) ? !!historyReadDetails.returnBounds : false;
            const isReadModified = (historyReadDetails && historyReadDetails.isReadModified !== undefined) ? !!historyReadDetails.isReadModified : false;

            const nodeIdStr = (typeof nodeId === "string") ? nodeId : (nodeId ? nodeId.toString() : "");

            this.registry.emitHistorizingRead({
                serverName: this.serverName,
                nodeId: nodeIdStr,
                tagPath: path,
                callId,
                startTime,
                endTime,
                numValuesPerNode,
                returnBounds,
                isReadModified,
                users: [{ name: username, groups: this.getUserGroups(username) }]
            });

            this.registry.waitForHistorizingResponse(callId)
                .then((payload) => {
                    let items = [];
                    if (Array.isArray(payload)) {
                        items = payload;
                    } else if (payload && Array.isArray(payload.history)) {
                        items = payload.history;
                    } else if (payload && Array.isArray(payload.data)) {
                        items = payload.data;
                    }

                    const dataValues = [];
                    const record = this.variableStore.get(path) || this.variableNodeIdStore.get(this.normalizeNodeIdKey(nodeId));
                    const varType = (record && record.type) || variableConfig.type || "Float";
                    const isArray = record ? record.isArray : false;
                    const dataType = DATA_TYPE_MAP[varType] || DataType.Float;

                    for (const item of items) {
                        if (!item || typeof item !== "object") continue;

                        let timestamp = new Date();
                        if (item.timestamp) {
                            timestamp = new Date(item.timestamp);
                            if (Number.isNaN(timestamp.getTime())) {
                                timestamp = new Date();
                            }
                        } else if (item.sourceTimestamp) {
                            timestamp = new Date(item.sourceTimestamp);
                            if (Number.isNaN(timestamp.getTime())) {
                                timestamp = new Date();
                            }
                        }

                        let sc = StatusCodes.Good;
                        if (item.statusCode) {
                            if (typeof item.statusCode === "string") {
                                sc = StatusCodes[item.statusCode] || StatusCodes.Good;
                            } else if (typeof item.statusCode === "number") {
                                sc = StatusCodes.makeStatusCode(item.statusCode);
                            } else if (item.statusCode && typeof item.statusCode.value !== "undefined") {
                                sc = item.statusCode;
                            }
                        } else if (item.status) {
                            if (typeof item.status === "string") {
                                sc = StatusCodes[item.status] || StatusCodes.Good;
                            }
                        }

                        const coercedValue = this.coerceValue(item.value, varType, isArray);
                        const variantOptions = {
                            dataType: dataType,
                            value: coercedValue
                        };
                        if (isArray) {
                            variantOptions.arrayType = VariantArrayType.Array;
                        }

                        dataValues.push(new DataValue({
                            value: new Variant(variantOptions),
                            statusCode: sc,
                            sourceTimestamp: timestamp,
                            sourcePicoseconds: 0,
                            serverTimestamp: timestamp,
                            serverPicoseconds: 0
                        }));
                    }

                    callback(null, new HistoryReadResult({
                        statusCode: StatusCodes.Good,
                        historyData: new HistoryData({ dataValues })
                    }));
                })
                .catch(() => {
                    callback(null, new HistoryReadResult({
                        statusCode: StatusCodes.BadInternalError
                    }));
                });
        };
    }





    addMethod(parentNode, methodConfig, parentPath, pathOverride) {
        const namespace = this.getNamespaceForConfig(methodConfig);
        const methodName = methodConfig.name;
        const path = pathOverride || this.buildPath(parentPath, methodName);
        const nodeId = this.resolveNodeId(methodConfig, path, namespace);

        const addressSpace = this.server.engine.addressSpace;
        const existingNode = addressSpace.findNode(nodeId);
        if (existingNode) {
            existingNode.bindMethod((inputArguments, context, callback) => {
                const callId = Date.now() + "_" + Math.random();
                const username = (context && context.session && context.session.userIdentityToken && context.session.userIdentityToken.userName)
                    ? context.session.userIdentityToken.userName
                    : "anonymous";

                this.registry.emitMethodCall({
                    methodName: methodConfig.name,
                    nodeId: nodeId,
                    callId,
                    inputArguments,
                    outputArguments: methodConfig.outputs.map((arg) => ({
                        name: arg.name,
                        description: { text: arg.description || "" },
                        dataType: DATA_TYPE_MAP[arg.type]
                    })),
                    serverName: this.serverName,
                    users: [{ name: username, groups: this.getUserGroups(username) }]
                });

                this.registry.waitForMethodResponse(callId)
                    .then((outputs) => {
                        callback(null, {
                            statusCode: StatusCodes.Good,
                            outputArguments: outputs.map((output) => new Variant(output))
                        });
                    })
                    .catch(() => {
                        callback(null, {
                            statusCode: StatusCodes.BadInternalError
                        });
                    });
            });

            this.registerNodeEntry("method", path, parentPath, "componentOf", methodConfig, existingNode, namespace);
            return;
        }

        const methodNode = namespace.addMethod(parentNode, {
            browseName: methodConfig.displayName || methodName,
            displayName: methodConfig.displayName || methodName,
            description: { text: methodConfig.description || "" },
            nodeId: nodeId,
            rolePermissions: this.buildRolePermissions("method", methodConfig),
            modellingRule: this.isObjectTypePath(parentPath) ? "Mandatory" : undefined,
            inputArguments: methodConfig.inputs.map((arg) => ({
                name: arg.name,
                description: { text: arg.description || "" },
                dataType: DATA_TYPE_MAP[arg.type]
            })),
            outputArguments: methodConfig.outputs.map((arg) => ({
                name: arg.name,
                description: { text: arg.description || "" },
                dataType: DATA_TYPE_MAP[arg.type]
            }))
        });

        methodNode.bindMethod((inputArguments, context, callback) => {
            const callId = Date.now() + "_" + Math.random();
            const username = (context && context.session && context.session.userIdentityToken && context.session.userIdentityToken.userName)
                ? context.session.userIdentityToken.userName
                : "anonymous";

            this.registry.emitMethodCall({
                methodName: methodConfig.name,
                nodeId: nodeId,
                callId,
                inputArguments,
                outputArguments: methodConfig.outputs.map((arg) => ({
                    name: arg.name,
                    description: { text: arg.description || "" },
                    dataType: DATA_TYPE_MAP[arg.type]
                })),
                serverName: this.serverName,
                users: [{ name: username, groups: this.getUserGroups(username) }]
            });

            this.registry.waitForMethodResponse(callId)
                .then((outputs) => {
                    callback(null, {
                        statusCode: StatusCodes.Good,
                        outputArguments: outputs.map((output) => new Variant(output))
                    });
                })
                .catch(() => {
                    callback(null, {
                        statusCode: StatusCodes.BadInternalError
                    });
                });
        });

        this.registerNodeEntry("method", path, parentPath, "componentOf", methodConfig, methodNode, namespace);
    }

    addAlarmPlaceholder(parentPath, alarmConfig) {
        const path = this.buildPath(parentPath, alarmConfig.name);
        this.node.debug("Alarm definition received but not implemented yet: " + path + " (" + alarmConfig.type + ")");
    }

    registerNodeEntry(kind, path, parentPath, relationship, config, node, namespace) {
        this.nodeEntries.set(path, {
            kind,
            path,
            parentPath,
            relationship,
            config,
            signature: this.buildSignature(kind, config, parentPath, relationship),
            node,
            namespace
        });
    }

    buildPath(parentPath, name) {
        return parentPath ? parentPath + "." + name : name;
    }

    buildObjectTypePath(name) {
        return "__objectTypes." + name;
    }

    buildEnumerationPath(name) {
        return "__enumerations." + name;
    }

    buildCollectionPath(parentPath, collectionName, name) {

        // return parentPath ? parentPath + "." + collectionName + "." + name : collectionName + "." + name;
        //change nodeId path
        return parentPath ? parentPath + "." + name : name + "." + name;

    }

    isObjectTypePath(path) {
        return String(path || "").indexOf("__objectTypes.") === 0;
    }

    buildStableNodeId(path, namespace) {
        return "ns=" + namespace.index + ";s=" + sanitizeNodeIdPath(path);
    }

    resolveNodeId(config, path, namespace) {
        const customNodeId = config && typeof config.nodeId === "string" ? config.nodeId.trim() : "";
        return customNodeId || this.buildStableNodeId(path, namespace);
    }

    resolveNamespaceId(config) {
        const namespaceId = config && config.namespaceId !== undefined ? Number(config.namespaceId) : 2;
        return Number.isInteger(namespaceId) && namespaceId >= 2 ? namespaceId : 2;
    }

    getNamespaceForConfig(config) {
        const namespaceId = this.resolveNamespaceId(config);
        if (!this.namespaces.has(namespaceId)) {
            throw new Error("Namespace " + namespaceId + " is not available");
        }

        return this.namespaces.get(namespaceId);
    }

    emitTagAccess(operation, details) {
        let val = details.value;
        if (details.dataType === "Int64" || details.dataType === "UInt64") {
            const convertToNumber = (v) => {
                const num = Number(v);
                return Number.isFinite(num) ? num : v;
            };
            const isArray = this.isArrayValue(val);
            if (isArray) {
                const items = this.extractArrayItems(val);
                val = Array.isArray(items) ? items.map(convertToNumber) : convertToNumber(val);
            } else {
                val = convertToNumber(val);
            }
        }

        this.registry.emitTagAccess({
            operation,
            serverId: this.node.id,
            serverNodeName: this.node.name || "",
            serverName: this.serverName,
            timestamp: new Date().toISOString(),
            path: details.path,
            nodeID: details.nodeID,
            browseName: details.browseName,
            dataType: details.dataType,
            value: val
        });
    }

    getUserGroups(username) {
        const normalized = String(username || "").trim();
        if (!normalized || normalized.toLowerCase() === "anonymous") {
            return [];
        }
        const user = this.users.find(u => u && u.username === normalized);
        if (!user) {
            return [];
        }
        return typeof user.group === "string"
            ? user.group.split(",").map(g => g.trim()).filter(Boolean)
            : Array.isArray(user.group)
                ? user.group
                : [];
    }

    emitTagAccessWithContext(operation, details, context) {
        let val = details.value;
        if (details.dataType === "Int64" || details.dataType === "UInt64") {
            const convertToNumber = (v) => {
                const num = Number(v);
                return Number.isFinite(num) ? num : v;
            };
            const isArray = this.isArrayValue(val);
            if (isArray) {
                const items = this.extractArrayItems(val);
                val = Array.isArray(items) ? items.map(convertToNumber) : convertToNumber(val);
            } else {
                val = convertToNumber(val);
            }
        }

        const users = [];
        if (context && context.session) {
            const session = context.session;
            const username = (session.userIdentityToken && session.userIdentityToken.userName)
                ? session.userIdentityToken.userName
                : "anonymous";
            const groups = this.getUserGroups(username);
            users.push({
                name: username,
                groups: groups
            });
        } else {
            users.push({
                name: "anonymous",
                groups: []
            });
        }

        this.registry.emitTagAccess({
            operation,
            serverId: this.node.id,
            serverNodeName: this.node.name || "",
            serverName: this.serverName,
            timestamp: new Date().toISOString(),
            path: details.path,
            nodeID: details.nodeID,
            browseName: details.browseName,
            dataType: details.dataType,
            value: val,
            users: users
        });
    }

    updateUsers(users) {
        this.users = Array.isArray(users) ? users : [];
    }

    wrapVariableNode(variableNode, path, nodeId, browseName, state) {
        // Guard: only wrap once per node instance — re-sync must not double-wrap
        if (variableNode._opcuaWrapped) {
            return;
        }
        variableNode._opcuaWrapped = true;
        const self = this;

        const originalReadValue = variableNode.readValue;
        variableNode.readValue = function(...args) {
            const context = args[0];
            const hasActiveAsync = context && typeof context === "object" && activeReads.has(context);
            try {
                const dataValue = originalReadValue.apply(this, args);
                if (!hasActiveAsync && dataValue && dataValue.statusCode.isGoodish()) {
                    self.emitTagAccessWithContext("read", {
                        path,
                        nodeID: nodeId,
                        browseName,
                        dataType: state.type,
                        value: (dataValue.value) ? dataValue.value.value : null
                    }, context);
                }
                return dataValue;
            } finally {
                // no-op
            }
        };

        const originalReadValueAsync = variableNode.readValueAsync;
        variableNode.readValueAsync = function(...args) {
            let callback = null;
            if (args.length > 0 && typeof args[args.length - 1] === "function") {
                callback = args[args.length - 1];
            }

            const context = args[0];

            if (context && typeof context === "object") {
                activeReads.set(context, true);
            }

            if (callback) {
                args[args.length - 1] = function(err, dataValue) {
                    if (context && typeof context === "object") {
                        activeReads.delete(context);
                    }
                    if (!err && dataValue && dataValue.statusCode.isGoodish()) {
                        self.emitTagAccessWithContext("read", {
                            path,
                            nodeID: nodeId,
                            browseName,
                            dataType: state.type,
                            value: (dataValue.value) ? dataValue.value.value : null
                        }, context);
                    }
                    callback(err, dataValue);
                };
                try {
                    return originalReadValueAsync.apply(this, args);
                } catch (e) {
                    if (context && typeof context === "object") {
                        activeReads.delete(context);
                    }
                    throw e;
                }
            } else {
                try {
                    const promise = originalReadValueAsync.apply(this, args);
                    if (promise && typeof promise.then === "function") {
                        return promise.then((dataValue) => {
                            if (context && typeof context === "object") {
                                activeReads.delete(context);
                            }
                            if (dataValue && dataValue.statusCode.isGoodish()) {
                                self.emitTagAccessWithContext("read", {
                                    path,
                                    nodeID: nodeId,
                                    browseName,
                                    dataType: state.type,
                                    value: (dataValue.value) ? dataValue.value.value : null
                                }, context);
                            }
                            return dataValue;
                        }, (err) => {
                            if (context && typeof context === "object") {
                                activeReads.delete(context);
                            }
                            throw err;
                        });
                    }
                    if (context && typeof context === "object") {
                        activeReads.delete(context);
                    }
                    return promise;
                } catch (e) {
                    if (context && typeof context === "object") {
                        activeReads.delete(context);
                    }
                    throw e;
                }
            }
        };

        const originalWriteValue = variableNode.writeValue;
        variableNode.writeValue = function(...args) {
            let callback = null;
            if (args.length > 0 && typeof args[args.length - 1] === "function") {
                callback = args[args.length - 1];
            }

            const context = args[0];
            const dataValue = args[1];

            const prevContext = self.registry.activeWriteContext;
            self.registry.activeWriteContext = context;

            if (callback) {
                args[args.length - 1] = function(err, statusCode) {
                    self.registry.activeWriteContext = prevContext;
                    if (!err && statusCode && statusCode.isGoodish()) {
                        self.emitTagAccessWithContext("write", {
                            path,
                            nodeID: nodeId,
                            browseName,
                            dataType: state.type,
                            value: (dataValue && dataValue.value) ? dataValue.value.value : null
                        }, context);
                    }
                    callback(err, statusCode);
                };
                try {
                    return originalWriteValue.apply(this, args);
                } catch (err) {
                    self.registry.activeWriteContext = prevContext;
                    throw err;
                }
            } else {
                try {
                    return originalWriteValue.apply(this, args).then((statusCode) => {
                        self.registry.activeWriteContext = prevContext;
                        if (statusCode && statusCode.isGoodish()) {
                            self.emitTagAccessWithContext("write", {
                                path,
                                nodeID: nodeId,
                                browseName,
                                dataType: state.type,
                                value: (dataValue && dataValue.value) ? dataValue.value.value : null
                            }, context);
                        }
                        return statusCode;
                    }).catch((err) => {
                        self.registry.activeWriteContext = prevContext;
                        throw err;
                    });
                } catch (err) {
                    self.registry.activeWriteContext = prevContext;
                    throw err;
                }
            }
        };
    }

    getVariableRecord(identifierType, identifier) {
        if (identifierType === "nodeId") {
            return this.getVariableRecordByNodeId(identifier);
        }

        return this.getVariableRecordByPath(identifier);
    }

    getVariableRecordByPath(path) {
        if (!this.variableStore.has(path)) {
            throw new Error("Unknown path: " + path);
        }

        return this.variableStore.get(path);
    }

    getVariableRecordByNodeId(nodeId) {
        const key = this.normalizeNodeIdKey(nodeId);
        if (!this.variableNodeIdStore.has(key)) {
            throw new Error("Unknown nodeId: " + nodeId);
        }

        return this.variableNodeIdStore.get(key);
    }

    normalizeNodeIdKey(nodeId) {
        return coerceNodeId(nodeId).toString();
    }

    resolveAlarmVariableRecord(parentPath, parentNode, variableNodeId) {
        const reference = String(variableNodeId || "").trim();
        if (!reference) {
            throw new Error("Alarm variableNodeId is required");
        }

        if (reference.indexOf(".") === 0) {
            const relativeReference = this.resolveObjectTypeRelativeReference(parentPath, reference);
            if (this.variableStore.has(relativeReference)) {
                return this.variableStore.get(relativeReference);
            }
        }

        if (this.variableStore.has(reference)) {
            return this.variableStore.get(reference);
        }

        try {
            return this.getVariableRecordByNodeId(reference);
        } catch (error) {
            // ignore and continue with path heuristics
        }

        const stringNodeIdPath = this.extractStringNodeIdPath(reference);
        if (stringNodeIdPath) {
            if (this.variableStore.has(stringNodeIdPath)) {
                return this.variableStore.get(stringNodeIdPath);
            }

            const relativeStringNodeIdPath = this.buildPath(parentPath, stringNodeIdPath);
            if (this.variableStore.has(relativeStringNodeIdPath)) {
                return this.variableStore.get(relativeStringNodeIdPath);
            }
        }

        const relativePath = this.buildPath(parentPath, reference);
        if (this.variableStore.has(relativePath)) {
            return this.variableStore.get(relativePath);
        }

        const suffixMatches = Array.from(this.variableStore.entries())
            .filter(([path]) => {
                return path === reference ||
                    path.indexOf("." + reference) !== -1 ||
                    (stringNodeIdPath && (path === stringNodeIdPath || path.indexOf("." + stringNodeIdPath) !== -1));
            });

        if (suffixMatches.length === 1) {
            return suffixMatches[0][1];
        }

        throw new Error("Unknown alarm variable reference: " + reference);
    }

    extractStringNodeIdPath(reference) {
        const match = /^ns=\d+;s=(.+)$/.exec(String(reference || "").trim());
        return match ? match[1] : "";
    }

    resolveObjectTypeRelativeReference(rootInstancePath, reference) {
        const tokens = String(reference || "")
            .trim()
            .replace(/^\.+/, "")
            .split(".")
            .filter((token) => token !== "")
            .map((token) => this.normalizeCollectionToken(token));

        if (!tokens.length) {
            return rootInstancePath;
        }

        return rootInstancePath + "." + tokens.join(".");
    }

    normalizeCollectionToken(token) {
        const normalized = String(token || "").trim().toLowerCase();
        const aliases = {
            variaveis: "variables",
            variables: "variables",
            objetos: "objects",
            objects: "objects",
            pastas: "folders",
            folders: "folders",
            metodos: "methods",
            methods: "methods",
            alarmes: "alarms",
            alarms: "alarms",
            objecttypes: "objectsTypes",
            objectstypes: "objectsTypes",
            tiposobjetos: "objectsTypes"
        };

        return aliases[normalized] || token;
    }

    coerceValue(value, type, expectArray) {
        // ByteString nunca e array - Buffer/Uint8Array tratados diretamente
        if (type === "ByteString") {
            return this.coerceScalarValue(value, type);
        }

        if (expectArray) {
            const items = this.extractArrayItems(value);
            if (!items) {
                throw new Error("Expected array value for type " + type);
            }

            return this.recursiveMap(items, (item) => this.coerceScalarValue(item, type), type);
        }

        if (typeof value === "string") {
            const trimmed = value.trim();
            if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
                try {
                    const parsed = JSON.parse(trimmed);
                    if (Array.isArray(parsed)) {
                        throw new Error("Expected scalar value for type " + type + " but received array");
                    }
                } catch (error) {
                    if (error.message.indexOf("Expected scalar value") === 0) {
                        throw error;
                    }

                    throw new Error("Invalid array value for type " + type + ": " + error.message);
                }
            }
        }

        if (this.extractArrayItems(value)) {
            if ((type === "Int64" || type === "UInt64") && Array.isArray(value) && value.length === 2 && typeof value[0] === "number" && typeof value[1] === "number") {
                // Do not throw, this is a standard scalar Int64/UInt64 represented as [high, low]
            } else {
                throw new Error("Expected scalar value for type " + type + " but received array");
            }
        }

        return this.coerceScalarValue(value, type);
    }

    coerceScalarValue(value, type) {

        if (type === "Int16") {
            const parsed = Number(value);
            if (!Number.isFinite(parsed)) {
                return 0;
            }
            return Math.trunc(parsed);
        }


        if (type === "Int32") {
            const parsed = Number(value);
            if (!Number.isFinite(parsed)) {
                return 0;
            }
            return Math.trunc(parsed);
        }

        if (type === "Int64") {
            const minVal = -9223372036854775808n;
            const maxVal = 9223372036854775807n;
            if (Array.isArray(value) && value.length === 2) {
                try {
                    const h = BigInt(value[0]);
                    const l = BigInt(value[1]);
                    const signMask = 1n << 31n;
                    const shiftHigh = 1n << 32n;
                    let bigintVal;
                    if ((h & signMask) === signMask) {
                        bigintVal = (h & ~signMask) * shiftHigh + l - 0x8000000000000000n;
                    } else {
                        bigintVal = h * shiftHigh + l;
                    }
                    if (bigintVal < minVal) bigintVal = minVal;
                    else if (bigintVal > maxVal) bigintVal = maxVal;
                    return String(bigintVal);
                } catch (error) {
                    return "0";
                }
            }
            try {
                let bigintVal = BigInt(value);
                if (bigintVal < minVal) bigintVal = minVal;
                else if (bigintVal > maxVal) bigintVal = maxVal;
                return String(bigintVal);
            } catch (error) {
                const parsed = Number(value);
                if (Number.isFinite(parsed)) {
                    try {
                        let bigintVal = BigInt(Math.trunc(parsed));
                        if (bigintVal < minVal) bigintVal = minVal;
                        else if (bigintVal > maxVal) bigintVal = maxVal;
                        return String(bigintVal);
                    } catch (e2) {
                        return "0";
                    }
                }
                return "0";
            }
        }

        if (type === "UInt64") {
            const minVal = 0n;
            const maxVal = 18446744073709551615n;
            if (Array.isArray(value) && value.length === 2) {
                try {
                    const h = BigInt(value[0]);
                    const l = BigInt(value[1]);
                    const shiftHigh = 1n << 32n;
                    let bigintVal = h * shiftHigh + l;
                    if (bigintVal < minVal) bigintVal = minVal;
                    else if (bigintVal > maxVal) bigintVal = maxVal;
                    return String(bigintVal);
                } catch (error) {
                    return "0";
                }
            }
            try {
                let bigintVal = BigInt(value);
                if (bigintVal < minVal) bigintVal = minVal;
                else if (bigintVal > maxVal) bigintVal = maxVal;
                return String(bigintVal);
            } catch (error) {
                const parsed = Number(value);
                if (Number.isFinite(parsed)) {
                    try {
                        let bigintVal = BigInt(Math.trunc(parsed));
                        if (bigintVal < minVal) bigintVal = minVal;
                        else if (bigintVal > maxVal) bigintVal = maxVal;
                        return String(bigintVal);
                    } catch (e2) {
                        return "0";
                    }
                }
                return "0";
            }
        }

        if (type === "Float") {
            const parsed = Number(value);
            if (!Number.isFinite(parsed)) {
                return 0;
            }
            return parsed;
        }

        if (type === "Boolean") {
            if (typeof value === "string") {
                const normalized = value.trim().toLowerCase();
                if (normalized === "false" || normalized === "0" || normalized === "") {
                    return false;
                }
                if (normalized === "true" || normalized === "1") {
                    return true;
                }
            }

            return Boolean(value);
        }

        if (type === "ByteString") {
            if (Buffer.isBuffer(value)) {
                return value;
            }
            if (value instanceof Uint8Array) {
                return Buffer.from(value);
            }
            if (typeof value === "string") {
                return Buffer.from(value, "base64");
            }
            if (Array.isArray(value)) {
                return Buffer.from(value);
            }
            return Buffer.alloc(0);
        }

        return value === undefined || value === null ? "" : String(value);
    }

    isArrayValue(value) {
        return this.extractArrayItems(value) !== null;
    }

    extractArrayItems(value) {
        if (Array.isArray(value)) {
            return value;
        }

        if (typeof value === "string") {
            const trimmed = value.trim();
            if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
                const parsed = JSON.parse(trimmed);
                return Array.isArray(parsed) ? parsed : null;
            }
            return null;
        }

        if (ArrayBuffer.isView(value)) {
            return Array.from(value);
        }

        return null;
    }

    getArrayDimensions(value, type) {
        const arr = this.extractArrayItems(value);
        if (!arr) {
            return null;
        }

        // Standard check: is it an Int64/UInt64 scalar represented as [high, low]?
        if ((type === "Int64" || type === "UInt64") && arr.length === 2 && typeof arr[0] === "number" && typeof arr[1] === "number") {
            return null;
        }

        const hasNestedArray = arr.some(item => {
            if (Array.isArray(item)) {
                if ((type === "Int64" || type === "UInt64") && item.length === 2 && typeof item[0] === "number" && typeof item[1] === "number") {
                    return false;
                }
                return true;
            }
            return false;
        });

        if (!hasNestedArray) {
            return null;
        }

        const dimensions = [];
        let current = arr;
        while (Array.isArray(current)) {
            if ((type === "Int64" || type === "UInt64") && current.length === 2 && typeof current[0] === "number" && typeof current[1] === "number") {
                break;
            }
            dimensions.push(current.length);
            if (current.length === 0) {
                break;
            }
            current = current[0];
        }
        return dimensions;
    }

    flattenMatrix(value, type) {
        const arr = this.extractArrayItems(value);
        if (!arr) {
            return value;
        }
        if ((type === "Int64" || type === "UInt64") && arr.length === 2 && typeof arr[0] === "number" && typeof arr[1] === "number") {
            return [arr];
        }

        const flat = [];
        const recurse = (a) => {
            for (const item of a) {
                if (Array.isArray(item)) {
                    if ((type === "Int64" || type === "UInt64") && item.length === 2 && typeof item[0] === "number" && typeof item[1] === "number") {
                        flat.push(item);
                    } else {
                        recurse(item);
                    }
                } else {
                    flat.push(item);
                }
            }
        };
        recurse(arr);
        return flat;
    }

    reshapeArray(flatArray, dimensions) {
        if (!dimensions || dimensions.length <= 1) {
            return flatArray;
        }

        const reshape = (arr, dims, offset) => {
            const size = dims[0];
            if (dims.length === 1) {
                return {
                    result: arr.slice(offset, offset + size),
                    nextOffset: offset + size
                };
            }

            const result = [];
            let currentOffset = offset;
            for (let i = 0; i < size; i++) {
                const step = reshape(arr, dims.slice(1), currentOffset);
                result.push(step.result);
                currentOffset = step.nextOffset;
            }
            return {
                result: result,
                nextOffset: currentOffset
            };
        };

        return reshape(flatArray, dimensions, 0).result;
    }

    recursiveMap(val, fn, type) {
        if (Array.isArray(val)) {
            if ((type === "Int64" || type === "UInt64") && val.length === 2 && typeof val[0] === "number" && typeof val[1] === "number") {
                return fn(val);
            }
            return val.map(item => this.recursiveMap(item, fn, type));
        }
        return fn(val);
    }
}

function collapsePaths(paths) {
    return Array.from(new Set(paths))
        .sort(comparePathDepthAsc)
        .filter((path, index, ordered) => {
            for (let current = 0; current < index; current += 1) {
                if (isSamePathOrDescendant(path, ordered[current])) {
                    return false;
                }
            }
            return true;
        });
}

function isSamePathOrDescendant(path, rootPath) {
    return path === rootPath || path.indexOf(rootPath + ".") === 0;
}

function comparePathDepthAsc(left, right) {
    return pathDepth(left) - pathDepth(right);
}

function comparePathDepthDesc(left, right) {
    return pathDepth(right) - pathDepth(left);
}

function pathDepth(path) {
    return String(path || "").split(".").length;
}

function compareEntryCreationOrder(left, right) {
    const depthDelta = pathDepth(left.path) - pathDepth(right.path);
    if (depthDelta !== 0) {
        return depthDelta;
    }

    return kindRank(left.kind) - kindRank(right.kind);
}

function kindRank(kind) {
    if (kind === "objectTypeDefinition" || kind === "enumeration") {
        return -1;
    }
    if (kind === "folder") {
        return 0;
    }
    if (kind === "object") {
        return 1;
    }
    if (kind === "objectTypeInstance") {
        return 1;
    }
    if (kind === "variable") {
        return 2;
    }
    if (kind === "method") {
        return 3;
    }
    if (kind === "alarm") {
        return 4;
    }
    return 10;
}

module.exports = {
    OpcUaAddressSpaceBuilder
};
