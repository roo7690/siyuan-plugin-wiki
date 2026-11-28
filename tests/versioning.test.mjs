import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import {runInNewContext} from "node:vm";
import ts from "typescript";

const source = readFileSync(new URL("../src/versioning.ts", import.meta.url), "utf8");
const code = ts.transpileModule(source, {
    compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2015},
}).outputText;
const exports = {};
runInNewContext(code, {exports});

const {assertUniqueVersionName, escapeHtml, normalizeVersionName, parseAttributeValues} =
    exports;
const parseToHostObject = value => JSON.parse(JSON.stringify(parseAttributeValues(value)));

test("version names are trimmed and validated", () => {
    assert.equal(normalizeVersionName("  Release  "), "Release");
    assert.throws(() => normalizeVersionName("  "), {message: "invalid_version_name"});
    assert.throws(() => normalizeVersionName(`x${"a".repeat(64)}`), {message: "invalid_version_name"});
    assert.throws(() => normalizeVersionName("bad\nname"), {message: "invalid_version_name"});
});

test("version names are unique without preventing the current name from being retained", () => {
    const versions = [{id: "a", name: "default"}, {id: "b", name: "Draft"}];
    assert.throws(() => assertUniqueVersionName("draft", versions), {message: "duplicate_version_name"});
    assert.doesNotThrow(() => assertUniqueVersionName("Draft", versions, "b"));
    assert.doesNotThrow(() => assertUniqueVersionName("Published", versions));
});

test("version names are escaped before they are inserted into SiYuan menu HTML", () => {
    assert.equal(
        escapeHtml("<img src=x onerror=\"run()\"> & 'x'"),
        "&lt;img src=x onerror=&quot;run()&quot;&gt; &amp; &#39;x&#39;",
    );
});

test("version attribute JSON accepts only string values and non-empty keys", () => {
    assert.deepEqual(parseToHostObject('{"region":"FR","empty":""}'), {region: "FR", empty: ""});
    assert.throws(() => parseAttributeValues("[]"), {message: "invalid_version_attributes"});
    assert.throws(() => parseAttributeValues('{"enabled":true}'), {message: "invalid_version_attributes"});
    assert.throws(() => parseAttributeValues('{"__proto__":"unsafe"}'), {message: "invalid_version_attributes"});
});
