import assert from "node:assert/strict";
import test from "node:test";
import {loadModule, plain} from "./helpers.mjs";

const versioning = loadModule("versioning");
const latexModel = loadModule("latex/model");
const latexApi = loadModule("latex/api", {"./model": latexModel});
const metadata = loadModule("metadata");
const A = versioning.VERSION_ATTRS;
const L = versioning.LEGACY_VERSION_ATTRS;

function fixture(initial = {}) {
    const documents = plain(initial);
    const database = {id: "database", keyValues: [{key: {id: "primary", type: "block", name: "Name"}, values: []}]};
    const calls = [];
    let panel;
    let serial = 0;
    let failWrite = false;
    let unusedCalls = 0;
    const unused = [{item: "orphan-av", name: "Old table"}, {item: "database", name: "Metadata"}];
    const removed = [];
    const update = (id, attrs) => {
        for (const [key, value] of Object.entries(attrs)) {
            if (value === null) delete documents[id][key];
            else documents[id][key] = value;
        }
    };
    const fetchSyncPost = async (path, args = {}) => {
        calls.push({path, args: plain(args)});
        let data;
        switch (path) {
            case "/api/attr/getBlockAttrs": data = documents[args.id]; break;
            case "/api/attr/batchGetBlockAttrs": data = Object.fromEntries(args.ids.map(id => [id, documents[id]])); break;
            case "/api/attr/setBlockAttrs": update(args.id, args.attrs); break;
            case "/api/attr/batchSetBlockAttrs": for (const block of args.blockAttrs) update(block.id, block.attrs); break;
            case "/api/query/sql": data = Object.keys(documents).filter(id => documents[id][A.family]).map(id => ({id})); break;
            case "/api/av/getAttributeView": data = {av: database}; break;
            case "/api/av/addAttributeViewKey":
                database.keyValues.push({key: {id: args.keyID, name: args.keyName, type: args.keyType}, values: []});
                break;
            case "/api/av/addAttributeViewBlocks":
                for (const row of args.srcs) {
                    assert.ok(!database.keyValues[0].values.some(value => value.blockID === row.itemID), "duplicate row insert");
                    database.keyValues[0].values.push({blockID: row.itemID, block: {content: row.content}});
                }
                break;
            case "/api/av/setAttributeViewBlockAttr": {
                if (failWrite) return {code: -1, msg: "write failed"};
                const field = database.keyValues.find(item => item.key.id === args.keyID);
                field.values = field.values.filter(value => value.blockID !== args.itemID);
                field.values.push({...plain(args.value), blockID: args.itemID});
                break;
            }
            case "/api/filetree/duplicateDoc":
                documents.copy = {...documents[args.id]};
                data = {id: "copy"};
                break;
            case "/api/ui/reloadFiletree": break;
            case "/api/sqlite/flushTransaction": break;
            case "/api/av/getUnusedAttributeViews": unusedCalls++; data = unused; break;
            case "/api/av/removeUnusedAttributeView": removed.push(args.id); break;
            case "/api/filetree/removeDocByID": delete documents[args.id]; break;
            case "/api/av/removeAttributeViewBlocks":
                for (const field of database.keyValues) field.values = field.values.filter(value => !args.srcIDs.includes(value.blockID));
                break;
            case "/api/block/checkBlockExist": data = args.id in documents; break;
            default: throw new Error(`Unexpected API ${path}`);
        }
        return {code: 0, data: plain(data)};
    };
    const {default: Plugin} = loadModule("index", {
        siyuan: {Plugin: class {}, fetchSyncPost, openTab: () => {}, showMessage: () => {}},
        "./versioning": versioning,
        "./metadata": metadata,
        "./metadata-panel": {openMetadataPanel: options => { panel = options; }},
        "./latex/api": latexApi,
        "./latex/editor": {LatexEditor: class {}},
        "./latex/model": latexModel,
        "./index.scss": {},
    }, {
        MutationObserver: class {},
        fetch: async () => ({status: 202}),
        setTimeout,
        clearTimeout,
        window: {Lute: {NewNodeID: () => `id-${++serial}`}},
        requestAnimationFrame: () => {},
    });
    const plugin = new Plugin();
    plugin.i18n = {};
    plugin.metadata.ensure = async () => ({avID: "database", docID: "database-document"});
    plugin.waitForDocumentSaved = async () => {};
    plugin.refreshHiddenRows = () => {};
    return {plugin, documents, database, calls, panel: () => panel, failWrites: () => { failWrite = true; },
        unusedCalls: () => unusedCalls, removed};
}

function document(name, shared = {}, local = {}) {
    return {[A.family]: "group", [A.name]: name, [A.active]: "1", [L.shared]: JSON.stringify(shared), [L.local]: JSON.stringify(local)};
}

async function family(plugin, id = "a") {
    const versions = await plugin.loadFamily("group", true);
    return {groupId: "group", versions, current: versions.find(version => version.id === id)};
}

test("legacy metadata migrates to native rows and preserves divergent shared values as local overrides", async () => {
    const f = fixture({a: document("default", {Status: "Draft"}), b: document("Other", {Status: "Published"}, {Owner: ""})});
    await f.plugin.openAttributesDialog(await family(f.plugin));
    const panel = f.panel();
    const status = f.database.keyValues.find(item => item.key.name === "Status").key.id;
    const owner = f.database.keyValues.find(item => item.key.name === "Owner").key.id;
    assert.equal(metadata.metadataValue(f.database, status, panel.groupRow).text.content, "Draft");
    assert.equal(metadata.metadataValue(f.database, status, "b").text.content, "Published");
    assert.equal(metadata.metadataValue(f.database, owner, "b").text.content, "");
    assert.ok(JSON.parse(f.documents.b[A.overrides]).includes(status));
    for (const attrs of Object.values(f.documents)) {
        assert.equal(attrs[L.shared], undefined);
        assert.equal(attrs[L.local], undefined);
        assert.ok(!Object.keys(attrs).some(key => key.startsWith("custom-version")));
    }
});

test("migration failure retains legacy metadata for retry", async () => {
    const f = fixture({a: document("default", {Status: "Draft"}, {Owner: "Me"})});
    f.failWrites();
    await assert.rejects(f.plugin.openAttributesDialog(await family(f.plugin)), /write failed/);
    assert.equal(f.documents.a[L.shared], '{"Status":"Draft"}');
    assert.equal(f.documents.a[L.local], '{"Owner":"Me"}');
});

test("panel renames versions and removes an override without deleting group or local data", async () => {
    const f = fixture({a: document("default", {Status: "Draft"}, {Status: "Published"})});
    await f.plugin.openAttributesDialog(await family(f.plugin));
    const panel = f.panel();
    const field = f.database.keyValues.find(item => item.key.name === "Status").key;
    await panel.save(" Release ", [], []);
    assert.equal(f.documents.a[A.name], "Release");
    assert.equal(f.documents.a[A.overrides], "[]");
    assert.equal(metadata.effectiveMetadataValue(f.database, field.id, panel.groupRow, "a", []).text.content, "Draft");
    assert.equal(metadata.metadataValue(f.database, field.id, "a").text.content, "Published");
});

test("new versions copy overrides and keep the same immutable group", async () => {
    const f = fixture({a: document("default", {Status: "Draft"}, {Status: "Published"})});
    await f.plugin.createVersion(await family(f.plugin), "Release");
    const field = f.database.keyValues.find(item => item.key.name === "Status").key;
    assert.equal(f.documents.copy[A.family], "group");
    assert.equal(f.documents.copy[A.name], "Release");
    assert.equal(f.documents.copy[A.row], f.documents.a[A.row]);
    assert.equal(f.documents.copy[A.overrides], f.documents.a[A.overrides]);
    assert.equal(metadata.metadataValue(f.database, field.id, "copy").text.content, "Published");
    assert.equal(f.documents.a[A.active], undefined);
    assert.equal(f.documents.copy[A.active], "1");
});

test("a property type change while the panel is open rejects saving before any cell write", async () => {
    const f = fixture({a: document("default", {Status: "Draft"})});
    await f.plugin.openAttributesDialog(await family(f.plugin));
    const panel = f.panel();
    const field = panel.database.keyValues.find(item => item.key.name === "Status").key;
    const previous = metadata.metadataValue(panel.database, field.id, panel.groupRow);
    f.database.keyValues.find(item => item.key.id === field.id).key.type = "number";
    const writesBefore = f.calls.filter(call => call.path === "/api/av/setAttributeViewBlockAttr").length;
    await assert.rejects(panel.save("default", [{field, rowID: panel.groupRow, previous, value: {text: {content: "new"}}}], []), /metadataChanged/);
    assert.equal(f.calls.filter(call => call.path === "/api/av/setAttributeViewBlockAttr").length, writesBefore);
});

test("a version missing from a stale cached family is reloaded instead of reported missing", async () => {
    const f = fixture({a: document("default")});
    await f.plugin.loadFamily("group");
    f.documents.b = {[A.family]: "group", [A.name]: "Release"};
    const found = await f.plugin.familyForDocument("b");
    assert.equal(found.versions.map(version => version.id).sort().join(","), "a,b");
});

test("a freshly created version is part of its family right after creation", async () => {
    const f = fixture({a: document("default")});
    await f.plugin.createVersion(await family(f.plugin), "Release");
    const cached = f.plugin.families.get("group");
    assert.ok(cached.some(version => version.id === "copy"));
    assert.equal(f.plugin.activeByFamily.get("group"), "copy");
});

test("a new page is never versioned automatically", async () => {
    const f = fixture({plain: {}});
    assert.equal(await f.plugin.ensureVersionedDocument("plain"), undefined);
    await f.plugin.handleDocumentReady("plain");
    assert.deepEqual(Object.keys(f.documents.plain), []);
    assert.ok(f.calls.every(call => !/set|add|create/i.test(call.path)));
});

test("first versioning names the current version and the new one", async () => {
    const f = fixture({plain: {}});
    let dialog;
    f.plugin.openVersionNameDialog = (id, family) => { dialog = {id, family}; };
    await f.plugin.startNewVersion("plain");
    assert.equal(dialog.family, undefined, "an unversioned page opens the two-name dialog");
    const family = await f.plugin.initializeVersioning("plain", "Original");
    assert.equal(f.documents.plain[A.name], "Original");
    await f.plugin.createVersion(family, "Draft");
    assert.equal(f.documents.copy[A.family], "plain");
    assert.equal(f.documents.copy[A.name], "Draft");
});

test("database pages can never be versioned", async () => {
    const f = fixture({db: {"document-versions-database": "av"}});
    await assert.rejects(f.plugin.startNewVersion("db"), /databasePageNotVersionable/);
    await assert.rejects(f.plugin.initializeVersioning("db", "x"), /databasePageNotVersionable/);
    assert.equal(f.documents.db[A.family], undefined);
});

test("deleting selected versions keeps the others grouped with a surviving active version", async () => {
    const f = fixture({
        a: {[A.family]: "group", [A.name]: "one", [A.active]: "1"},
        b: {[A.family]: "group", [A.name]: "two"},
        c: {[A.family]: "group", [A.name]: "three"},
    });
    await f.plugin.loadFamily("group", true);
    await f.plugin.deleteVersions("group", ["a"]);
    assert.equal(f.documents.a, undefined);
    assert.ok(f.documents.b && f.documents.c);
    const active = f.plugin.activeByFamily.get("group");
    assert.ok(active === "b" || active === "c");
    assert.equal(f.documents[active][A.active], "1");
    assert.equal(f.plugin.families.get("group").length, 2);
});

function rows(f) {
    return f.database.keyValues[0].values.map(value => value.blockID).sort().join(",");
}

async function versionedGroup() {
    const f = fixture({a: document("one")});
    const created = await family(f.plugin);
    await f.plugin.createVersion(created, "two");
    return f;
}

test("deleting a version removes its metadata row from the group database, and only rows present", async () => {
    const f = await versionedGroup();
    const groupRow = f.documents.a[A.row];
    assert.equal(rows(f), ["a", "copy", groupRow].sort().join(","));
    await f.plugin.deleteVersions("group", ["copy"]);
    assert.equal(rows(f), ["a", groupRow].sort().join(","));
    const removals = f.calls.filter(call => call.path === "/api/av/removeAttributeViewBlocks");
    assert.equal(removals.length, 1);
    assert.equal(removals[0].args.srcIDs.join(","), "copy");
});

test("deleting the last versions also removes the group row", async () => {
    const f = await versionedGroup();
    await f.plugin.deleteVersions("group", ["a", "copy"]);
    assert.equal(rows(f), "");
});

test("a native deletion (event from the kernel) also cleans the metadata rows", async () => {
    const f = await versionedGroup();
    const groupRow = f.documents.a[A.row];
    await f.plugin.loadFamily("group", true);
    delete f.documents.copy;
    await f.plugin.handleRemovedDocuments(["copy"]);
    assert.equal(rows(f), ["a", groupRow].sort().join(","));
    assert.equal(f.plugin.families.get("group").length, 1);
});

test("a versioned sub-page deleted with its parent is cleaned even if the event omits it", async () => {
    const f = await versionedGroup();
    await f.plugin.loadFamily("group", true);
    delete f.documents.a;
    delete f.documents.copy;
    await f.plugin.handleRemovedDocuments(["parent"]);
    assert.equal(rows(f), "");
    assert.equal(f.plugin.families.has("group"), false);
});

test("database renames and creations in kernel transactions refresh the database explorer", () => {
    const f = fixture({});
    const touches = data => f.plugin.touchesDatabases(data);
    assert.equal(touches([{doOperations: [{action: "setAttrViewName", id: "av", data: "Tasks"}]}]), true);
    assert.equal(touches([{doOperations: [{action: "insert", data: '<div data-type="NodeAttributeView" data-av-id="av"></div>'}]}]), true);
    assert.equal(touches([{doOperations: [{action: "delete", id: "b"}], undoOperations: [{action: "insert", data: '<div data-type="NodeAttributeView"></div>'}]}]), true);
    assert.equal(touches([{doOperations: [{action: "update", data: "<p>text</p>"}]}]), false);
    assert.equal(touches(null), false);
});

test("databases placed in no page are listed once, and SiYuan's costly scan is cached", async () => {
    const f = fixture({});
    const first = await f.plugin.listDatabases({includeUnused: true});
    const orphan = first.find(item => item.avID === "orphan-av");
    assert.equal(orphan.orphan, true);
    assert.equal(orphan.name, "Old table");
    assert.equal(first.filter(item => item.avID === "orphan-av").length, 1);
    await f.plugin.listDatabases({includeUnused: true});
    assert.equal(f.unusedCalls(), 1, "second listing reuses the cached scan");
    await f.plugin.listDatabases({includeUnused: true, forceUnused: true});
    assert.equal(f.unusedCalls(), 2);
    assert.equal((await f.plugin.listDatabases()).some(item => item.orphan), false, "the default listing skips the scan");
});

test("a database used by the plugin is never deleted, even when SiYuan reports it unused", async () => {
    const f = fixture({a: {[A.family]: "a", [A.name]: "one", [A.database]: "database"}});
    await f.plugin.getAttrs("a");
    assert.ok((await f.plugin.pluginDatabaseIDs()).has("database"));
    await assert.rejects(f.plugin.deleteUnusedDatabase({avID: "database", name: "Metadata", orphan: true}, "Metadata"), /databaseUsedByPlugin/);
    assert.equal(f.removed.length, 0);
});

test("read-only sessions interpret legacy version attributes without writing", async () => {
    const f = fixture({a: {"custom-version-group": "group", "custom-version": "Original"}});
    f.plugin.readOnly = true;
    const version = await f.plugin.ensureVersionedDocument("a");
    assert.equal(version.name, "Original");
    assert.ok(f.calls.every(call => !/set|add|create/i.test(call.path)));
    assert.equal(f.documents.a["custom-version"], "Original");
});
