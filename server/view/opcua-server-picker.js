(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory();
    else root.OpcuaServerPicker = factory();
}(typeof window !== "undefined" ? window : this, function () {
    "use strict";

    function array(value) { return Array.isArray(value) ? value : []; }
    function nodeId(config, path) {
        if (typeof config.nodeId === "string" && config.nodeId.trim()) return config.nodeId.trim();
        var ns = Number(config.namespaceId);
        if (!Number.isInteger(ns) || ns < 2) ns = 2;
        var suffix = path.split(".").map(function (segment) {
            return segment.trim().replace(/\s+/g, "_").replace(/[^a-zA-Z0-9._-]/g, "_") || "item";
        }).filter(Boolean).join(".");
        return "ns=" + ns + ";s=" + suffix;
    }
    function idValue(id) { var match = String(id).match(/(?:^|;)[si]=(.+)$/); return match ? match[1] : ""; }
    function rewrite(config, inherited) {
        if (!inherited || !config.nodeId || !inherited.from || !inherited.to) return config;
        var match = String(config.nodeId).match(/^(ns=\d+;[si]=)([\s\S]*)$/);
        if (!match || match[2].indexOf(inherited.from) !== 0) return config;
        return Object.assign({}, config, { nodeId: match[1] + inherited.to + match[2].slice(inherited.from.length) });
    }
    function buildTree(tree) {
        var definitions = array(tree.objectsTypes || tree.objectTypes);
        function children(config, parentPath, inherited, stack) {
            var result = [];
            function branch(item, kind) {
                if (!item || !item.name) return;
                var path = parentPath ? parentPath + "." + item.name : item.name;
                var effective = rewrite(item, inherited);
                var entry = { name: item.name, displayName: item.displayName || item.name, kind: kind,
                    path: path, nodeId: nodeId(effective, path), children: children(item, path, inherited, stack) };
                if (kind === "ObjectType" && item.objectsType && stack.indexOf(item.objectsType) < 0) {
                    var definition = definitions.find(function (d) { return d.name === item.objectsType; });
                    if (definition) {
                        var context = { from: idValue(definition.nodeId || ("ns=2;s=" + definition.name)), to: idValue(entry.nodeId) };
                        entry.children = children(definition, path, context, stack.concat(item.objectsType)).concat(entry.children);
                    }
                }
                result.push(entry);
            }
            array(config.folders).forEach(function (x) { branch(x, "Folder"); });
            array(config.objects).forEach(function (x) { branch(x, "Object"); });
            array(config.objectsTypes || config.objectTypes).forEach(function (x) { branch(x, "ObjectType"); });
            array(config.variables).forEach(function (item) {
                if (!item || !item.name) return;
                var path = parentPath ? parentPath + "." + item.name : item.name;
                result.push({ name: item.name, displayName: item.displayName || item.name, kind: "Variable", path: path,
                    nodeId: nodeId(rewrite(item, inherited), path), dataType: item.type || "", historizing: !!item.historizing, children: [] });
            });
            return result;
        }
        return { name: "Objects", kind: "Root", children: children({ folders: tree.folders, objects: tree.objects }, "", null, []) };
    }
    function open(tree, options) {
        var $ = window.jQuery;
        var state = buildTree(tree);
        var expanded = { root: true };
        var term = "";
        var modal = $("#opcua-server-tag-modal");
        var container = $("#opcua-server-tag-list");
        var search = $("#opcua-server-tag-search");
        var clear = $("#opcua-server-tag-search-clear");
        var selected = options.selected || "";
        function isSelected(item) { return options.isSelected ? options.isSelected(item) : (item.nodeId === selected || item.path === selected); }
        function close() {
            modal.hide();
            $("body").removeClass("opcua-tree-modal-open");
            $(document).off("keydown.opcuaServerPicker");
        }
        function matches(item) {
            return [item.name, item.displayName, item.kind, item.dataType, item.nodeId, item.path, item.historizing ? "historizing" : ""].join(" ").toLowerCase().indexOf(term) !== -1;
        }
        function contains(item) { return matches(item) || item.children.some(contains); }
        function render() {
            var frag = document.createDocumentFragment();
            function row(item, key, depth, ancestorMatch) {
                var matched = matches(item);
                if (term && !ancestorMatch && !contains(item)) return;
                var element = document.createElement("div");
                element.className = "opcua-tree-row" + (item.kind === "Variable" && isSelected(item) ? " is-selected" : "");
                for (var i = 0; i < depth; i++) $("<span class='opcua-tree-indent'>").appendTo(element);
                var toggle = $("<span class='opcua-tree-twisty'>").appendTo(element);
                var isOpen = term ? true : !!expanded[key];
                if (item.children.length) {
                    $("<i>").addClass("fa " + (isOpen ? "fa-caret-down" : "fa-caret-right")).appendTo(toggle);
                    toggle.on("click", function () { expanded[key] = !isOpen; render(); });
                }
                var icons = { Root: "fa-sitemap", Folder: "fa-folder", Object: "fa-cube", ObjectType: "fa-cubes", Variable: "fa-tag" };
                $("<span class='opcua-tree-icon'><i></i></span>").find("i").addClass("fa " + icons[item.kind]).end().appendTo(element);
                $("<span class='opcua-tree-label'>").text(item.displayName).appendTo(element);
                var type = item.kind === "Root" ? "" : item.kind + (item.historizing ? " | Historizing" : "") + (item.dataType ? " | " + item.dataType : "");
                $("<span class='opcua-tree-type'>").text(type).appendTo(element);
                $("<span class='opcua-client-nodeid-label'>").text(item.nodeId || "").appendTo(element);
                if (item.kind === "Variable") {
                    var selectedItem = isSelected(item);
                    var action = $("<div class='opcua-tree-actions'><a href='#' class='editor-button editor-button-small'><i class='fa'></i> <span></span></a></div>");
                    action.find("i").addClass(selectedItem ? "fa-minus" : "fa-plus");
                    action.find("span").text(options.multiple ? (selectedItem ? "Remove" : "Add") : "Select");
                    action.on("click", function (event) { event.preventDefault(); options.select(item); if (options.multiple) render(); else close(); });
                    action.appendTo(element);
                }
                frag.appendChild(element);
                if (isOpen) item.children.forEach(function (child, index) { row(child, key + "." + index, depth + 1, ancestorMatch || (term && matched)); });
            }
            if (term && !contains(state)) {
                $("<div class='opcua-tree-empty'>").text("No items found in the server tree.").appendTo(frag);
            } else if (!state.children.length) {
                $("<div class='opcua-tree-empty'>").text("No items found in the server tree.").appendTo(frag);
            } else row(state, "root", 0, false);
            container.empty().append(frag);
        }
        search.val("").off("input.opcuaServerPicker").on("input.opcuaServerPicker", function () {
            term = String($(this).val() || "").trim().toLowerCase(); clear.toggle(!!term); render();
        });
        clear.hide().off("click.opcuaServerPicker").on("click.opcuaServerPicker", function (event) { event.preventDefault(); search.val("").trigger("input"); });
        $("#opcua-server-tag-close").off("click.opcuaServerPicker").on("click.opcuaServerPicker", function (event) { event.preventDefault(); close(); });
        modal.off("click.opcuaServerPicker").on("click.opcuaServerPicker", function (event) { if (event.target === this) close(); });
        $(document).off("keydown.opcuaServerPicker").on("keydown.opcuaServerPicker", function (event) { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); } });
        render(); modal.show(); $("body").addClass("opcua-tree-modal-open");
        return close;
    }
    return { buildTree: buildTree, open: open };
}));
