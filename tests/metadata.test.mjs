import assert from "node:assert/strict";
import test from "node:test";
import {loadModule, plain} from "./helpers.mjs";

const {MetadataStore, effectiveMetadataValue, inputValue, parseOverrides} = loadModule("metadata", {}, {setTimeout});
const {VERSION_ATTRS, LEGACY_VERSION_ATTRS, migrateVersionAttrs} = loadModule("versioning");

test("legacy technical attributes migrate without overwriting newer internal state or user properties", () => {
    const attrs = {"custom-user-property": "keep", "custom-version-count": "22"};
    for (const [name, key] of Object.entries(LEGACY_VERSION_ATTRS)) attrs[key] = name;
    attrs[VERSION_ATTRS.name] = "newer name";
    const updates = migrateVersionAttrs(attrs);
    assert.equal(updates[LEGACY_VERSION_ATTRS.family], null);
    assert.equal(updates[LEGACY_VERSION_ATTRS.name], null);
    assert.equal(updates[LEGACY_VERSION_ATTRS.active], null);
    assert.equal(updates[VERSION_ATTRS.family], "family");
    assert.equal(updates[VERSION_ATTRS.name], undefined);
    assert.equal(updates[VERSION_ATTRS.active], "active");
    // Shared/local attributes are migrated into the metadata database, not nulled here.
    assert.equal(updates[LEGACY_VERSION_ATTRS.shared], undefined);
    assert.equal(updates[LEGACY_VERSION_ATTRS.local], undefined);
    assert.equal(updates["custom-version-count"], null);
    assert.equal(updates["custom-user-property"], undefined);
    assert.ok(Object.values(VERSION_ATTRS).every(key => !key.includes("custom")));
});

test("inheritance distinguishes absent overrides from explicit empty, zero and false values", () => {
    for (const [type, group, local] of [["text", "group", ""], ["number", "7", "0"], ["checkbox", true, false]]) {
        const field = {id: "field", type};
        const groupValue = {...inputValue(field, group), blockID: "group"};
        const localValue = {...inputValue(field, local), blockID: "version"};
        const database = {keyValues: [{key: field, values: [groupValue, localValue]}]};
        assert.equal(effectiveMetadataValue(database, "field", "group", "version", []), groupValue);
        assert.equal(effectiveMetadataValue(database, "field", "group", "version", ["field"]), localValue);
        groupValue.changed = true;
        assert.equal(effectiveMetadataValue(database, "field", "group", "version", []), groupValue);
    }
});

test("typed fields preserve option colors and date settings and reject invalid numbers", () => {
    assert.deepEqual(plain(inputValue({type: "number"}, "")), {type: "number", number: {content: 0, isNotEmpty: false}});
    assert.throws(() => inputValue({type: "number"}, "not a number"), /invalid_metadata_value/);
    assert.throws(() => inputValue({type: "number"}, "Infinity"), /invalid_metadata_value/);
    assert.deepEqual(plain(inputValue({type: "select", options: [{name: "Done", color: "3"}]}, "Done")), {
        type: "select", mSelect: [{content: "Done", color: "3"}],
    });
    assert.deepEqual(plain(inputValue({type: "mSelect"}, [])), {type: "mSelect", mSelect: []});
    assert.equal(inputValue({type: "date"}, "2026-11-27T12:30", {date: {hasEndDate: true, content2: 42}}).date.content2, 42);
    assert.throws(() => inputValue({type: "date"}, "invalid"), /invalid_metadata_value/);
    assert.throws(() => inputValue({type: "relation"}, "x"), /unsupported_metadata_type/);
    assert.throws(() => parseOverrides("{}"), /invalid_version_attributes/);
});

test("database initialization creates one native database without a host page and resumes the same identity", async () => {
    let location;
    const calls = [];
    const request = async (path, data) => {
        calls.push({path, data: plain(data)});
        if (path === "/api/query/sql") return [{box: "notebook"}];
        if (path === "/api/av/addAttributeViewKey") return {code: 0};
        if (path === "/api/av/getAttributeView") return {av: {id: "av-id", keyValues: []}};
        return {code: 0};
    };
    const store = new MetadataStore(request, async () => location, async value => { location = value; }, () => "av-id");
    // ensure creates the avID but does not create a host page
    const first = await store.ensure("doc", "Metadata");
    assert.equal(first.avID, "av-id");
    assert.equal(first.docID, undefined);
    // idempotent: same identity reused, avID created once
    const second = await store.ensure("doc2", "Metadata");
    assert.equal(first, second);
    assert.equal(first.docID, undefined);
    assert.equal(calls.filter(call => call.path === "/api/query/sql").length, 1);
    assert.ok(calls.some(call => call.path === "/api/av/addAttributeViewKey"), "default keys ensured");
    // the host page is created separately by ensureHostPage and can fail
    let failPage = true;
    const pageRequest = async path => {
        if (path === "/api/filetree/createDocWithMd") {
            if (failPage) throw new Error("temporary failure");
            return "database-document";
        }
        return {code: 0};
    };
    const pageStore = new MetadataStore(pageRequest, async () => ({avID: "av-id", notebook: "nb", path: "/p"}), async () => {}, () => "av-id");
    await assert.rejects(pageStore.ensureHostPage({avID: "av-id", notebook: "nb", path: "/p"}), /temporary failure/);
    failPage = false;
    const page = await pageStore.ensureHostPage({avID: "av-id", notebook: "nb", path: "/p"});
    assert.equal(page.docID, "database-document");
});

test("existing inaccessible databases are never recreated", async () => {
    const calls = [];
    const store = new MetadataStore(async path => {
        calls.push(path);
        throw new Error("notebook closed");
    }, async () => ({avID: "av", docID: "doc"}), async () => assert.fail("unexpected save"), () => assert.fail("unexpected ID"));
    await assert.rejects(store.ensure("doc", "Metadata"), /notebook closed/);
    assert.deepEqual(calls, ["/api/av/getAttributeView"]);
});

test("database items are detached and cell writes use item IDs rather than bound block IDs", async () => {
    const calls = [];
    const store = new MetadataStore(async (path, data) => calls.push({path, data: plain(data)}));
    const database = {keyValues: [{key: {type: "block"}, values: [{blockID: "row", block: {id: "different-document"}}]}]};
    await store.ensureRow({avID: "av"}, database, "row", "Existing");
    assert.equal(calls.length, 0);
    await store.ensureRow({avID: "av"}, database, "new-row", "New version");
    assert.deepEqual(calls[0].data.srcs, [{id: "new-row", itemID: "new-row", isDetached: true, content: "New version"}]);
    await store.write("av", "row", "field", {text: {content: "value"}});
    assert.equal(calls[1].data.itemID, "row");
    assert.equal(calls[1].data.rowID, undefined);
});

test("databases are listed by name and host document, deduplicated, without exposing avIDs as labels", async () => {
    const metadata = loadModule("metadata");
    const request = async (path, args) => {
        if (path === "/api/sqlite/flushTransaction") return undefined;
        if (path === "/api/query/sql") return [
            {root_id: "doc1", box: "nb", hpath: "/Projects/Tasks", markdown: '<div data-type="NodeAttributeView" data-av-id="av1"></div>'},
            {root_id: "doc1", box: "nb", hpath: "/Projects/Tasks", markdown: '<div data-av-id="av1"></div>'},
            {root_id: "doc2", box: "nb", hpath: "/Reading list", markdown: '<div data-av-id="av2"></div>'},
        ];
        if (path === "/api/av/getAttributeView") return {av: {id: args.id, name: args.id === "av1" ? "Tasks DB" : "", keyValues: []}};
        throw new Error(`Unexpected API ${path}`);
    };
    const store = new metadata.MetadataStore(request, async () => undefined, async () => {}, () => "id");
    const list = await store.list();
    assert.equal(list.length, 2);
    assert.equal(metadata.databaseDisplayName(list[0], "?"), "Tasks DB");
    assert.equal(metadata.databaseDisplayName(list[1], "?"), "Reading list");
    assert.equal(metadata.databaseDisplayName({name: "", hPath: ""}, "Untitled"), "Untitled");
});
