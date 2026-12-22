"use strict";

const {
    DATA_TYPE_MAP,
    StatusCodes,
    Variant,
    VariantArrayType,
    sanitizeNodeIdPath,
    DataType,
    coerceNodeId
} = require("./opcua-constants");


const { OpcUaAddressSpaceAlarm } = require("./opcua-address-space-alarm")


class OpcUaServerMethods {

    constructor(options) {
        this.addressSpace = options.addressSpace
        this.node = options.node
        this.registry = options.registry


        //Use OpcUaAddressSpaceAlarm to set an alarm message to be stored in the history.
        this.addressSpaceAlarm = new OpcUaAddressSpaceAlarm({
            registry: this.registry,
            node: this.node
        })


    }


    start() {
        this.acknowledgeTypeMethod()
        this.confirmTypeMethod()
        this.conditionRefreshMethod()
        this.addCommentMethod()
        this.retainedStateMethods()
    }

    confirmTypeMethod() {
        const confirmTypeMethod = this.addressSpace.findNode("ns=0;i=9113");
        confirmTypeMethod.bindMethod(
            (inputArguments, context, callback) => {
                const eventId = inputArguments[0].value;
                const comment = inputArguments[1].value;
                const alarm = context.object;

                // severity atual
                const severity = alarm.severity.readValue().value.value;

                // message atual
                const message = alarm.message.readValue().value.value.text;


                if (alarm.activeState.getValue()) {

                    alarm.confirmedState.setValue(true);


                    this.addressSpaceAlarm.raiseNewConditionAlarm(alarm, message, severity, true)
                    alarm.raiseNewCondition({
                        message: message,
                        severity: severity,
                        retain: true
                    });


                } else {
                    alarm.confirmedState.setValue(true);
                    this.addressSpaceAlarm.raiseNewConditionAlarm(alarm, message, severity, false)
                }




                callback(null, {
                    statusCode: StatusCodes.Good,
                    outputArguments: []
                });
            }
        );

    }

    addCommentMethod() {
        const addCommentMethod = this.addressSpace.findNode("ns=0;i=9029");
        addCommentMethod.bindMethod(
            (inputArguments, context, callback) => {
                const eventId = inputArguments[0].value;
                const comment = inputArguments[1].value;
                const alarm = context.object;

                // alarm.addComment(eventId, comment, context.session);
                alarm.comment.setValueFromSource({
                    value: comment,
                    dataType: DataType.LocalizedText
                });
                callback(null, {
                    statusCode: StatusCodes.Good,
                    outputArguments: []
                });
            }
        );
    }

    acknowledgeTypeMethod() {
        const acknowledgeTypeMethod = this.addressSpace.findNode("ns=0;i=9111");

        acknowledgeTypeMethod.bindMethod(
            (inputArguments, context, callback) => {
                const eventId = inputArguments[0].value;
                const comment = inputArguments[1].value;
                
                

                const alarm = context.object;
                // severity atual
                const severity = alarm.severity.readValue().value.value;

                // message atual
                const message = alarm.message.readValue().value.value.text;

                alarm.ackedState.setValue(true);


                alarm.confirmedState.setValue(false);
                // IMPORTANTE: Para o cliente "ver", o alarme precisa gerar um evento de mudança




                this.addressSpaceAlarm.raiseNewConditionAlarm(alarm, message, severity, true)

                callback(null, {
                    statusCode: StatusCodes.Good,
                    outputArguments: []
                });
            }
        );

    }


    conditionRefreshMethod() {
        const conditionType = this.addressSpace.findObjectType("ConditionType");

        const conditionRefreshMethod = conditionType.getMethodByName("ConditionRefresh");

        conditionRefreshMethod.bindMethod(
            (inputArguments, context, callback) => {

                var ActiveAlarms = this.registry.getActiveAlarms(this.node)


                ActiveAlarms.forEach(element => {
                    const alarmNode = element.alarm || element.alarmNode

                    alarmNode.raiseNewCondition({
                        message: element.message,
                        severity: element.severity,
                        retain: element.retain
                    });

                });
                

                // for (const [, state] of retainedAlarms) {
                //     const alarm = state.alarm;

                //     alarm.raiseNewCondition({
                //         message: state.message,
                //         severity: state.severity,
                //         retain: state.retain
                //     });
                // }

                callback(null, {
                    statusCode: StatusCodes.Good,
                    outputArguments: [{
                        dataType: DataType.String,
                        value: JSON.stringify(this.registry.getActiveAlarmsSnapshot(this.node))
                    }]
                });


                // reenviar alarmes ativos
                // aqui você percorre seus alarmes e dispara eventos novamente

            }
        );
    }

    retainedStateMethods() {
        const namespace = this.addressSpace.getNamespace(2);
        const controlNodeId = "ns=2;s=NodeRedSimpleOpcUa.Control";
        const controlNode = namespace.addObject({
            organizedBy: this.addressSpace.rootFolder.objects,
            browseName: "NodeRedSimpleOpcUaControl",
            displayName: "Node-RED Simple OPC UA Control",
            nodeId: controlNodeId
        });

        const addSnapshotMethod = (name, handler) => {
            const method = namespace.addMethod(controlNode, {
                browseName: name,
                displayName: name,
                nodeId: controlNodeId + "." + name,
                outputArguments: [{
                    name: "json",
                    description: { text: "JSON snapshot" },
                    dataType: DataType.String
                }]
            });

            method.bindMethod((inputArguments, context, callback) => {
                try {
                    callback(null, {
                        statusCode: StatusCodes.Good,
                        outputArguments: [{
                            dataType: DataType.String,
                            value: JSON.stringify(handler())
                        }]
                    });
                } catch (error) {
                    callback(null, { statusCode: StatusCodes.BadInternalError });
                }
            });
        };

        addSnapshotMethod("GetActiveAlarms", () => {
            const alarms = this.registry.getActiveAlarms(this.node);
            alarms.forEach((alarm) => {
                alarm.alarm.raiseNewCondition({
                    message: alarm.message,
                    severity: alarm.severity,
                    retain: alarm.retain
                });
            });
            return this.registry.getActiveAlarmsSnapshot(this.node);
        });

        addSnapshotMethod("GetActiveEvents", () => this.registry.getRetainedEvents(this.node));
    }


}

module.exports = { OpcUaServerMethods }
