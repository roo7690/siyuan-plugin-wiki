import assert from "node:assert/strict";
import test from "node:test";
import {loadModule} from "./helpers.mjs";

const model = loadModule("latex/model");
const globals = {btoa, atob, TextEncoder, TextDecoder, fetch: async () => ({status: 202, ok: true})};
const {LatexApi} = loadModule("latex/api", {"./model": model}, globals);

function harness(responses = {}) {
    const calls = [];
    const request = async (path, data) => {
        calls.push({path, data: JSON.parse(JSON.stringify(data ?? null))});
        if (path in responses) return typeof responses[path] === "function" ? responses[path](data) : responses[path];
        throw new Error(`Unexpected API ${path}`);
    };
    const settings = {url: "http://latex:8080/", token: "secret"};
    return {calls, settings, api: new LatexApi(request, "/data/storage/petal/wiki", () => settings)};
}

test("loading a page without its code block creates it", async () => {
    const {api, calls} = harness({
        "/api/attr/getBlockAttrs": {[model.LATEX_ATTRS.engine]: "xelatex", [model.LATEX_ATTRS.bib]: '[{"key":"k","type":"misc","fields":{"title":"T"}}]'},
        "/api/block/getChildBlocks": [],
        "/api/block/appendBlock": [{doOperations: [{id: "block-1"}]}],
    });
    const page = await api.load("doc");
    assert.equal(page.blockID, "block-1");
    assert.equal(page.engine, "xelatex");
    assert.equal(page.entries[0].key, "k");
    assert.match(calls.find(call => call.path === "/api/block/appendBlock").data.data, /^```latex\n/);
});

test("loading reads the source from the existing code block", async () => {
    const {api} = harness({
        "/api/attr/getBlockAttrs": {},
        "/api/block/getChildBlocks": [{id: "p", type: "p"}, {id: "c1", type: "c"}],
        "/api/block/getBlockKramdown": {kramdown: "```latex\n\\documentclass{article}\n```\n{: id=\"c1\"}"},
    });
    const page = await api.load("doc");
    assert.equal(page.blockID, "c1");
    assert.equal(page.source, "\\documentclass{article}\n");
    assert.equal(page.engine, "pdflatex");
});

test("compilation goes through the kernel proxy with the token and decodes the PDF", async () => {
    const pdf = Buffer.from("%PDF-1.5 fake").toString("base64");
    const {api, calls} = harness({
        "/api/network/forwardProxy": {status: 200, body: JSON.stringify({ok: true, pdf, log: "ok", errors: [], durationMs: 1234})},
    });
    const page = {engine: "pdflatex", source: "\\documentclass{article}", entries: [{key: "k", type: "misc", fields: {title: "T"}}]};
    const result = await api.compile(page);
    assert.equal(result.ok, true);
    assert.equal(Buffer.from(result.pdf).toString(), "%PDF-1.5 fake");
    assert.equal(result.hash, api.hash(page));
    const proxied = calls[0].data;
    assert.equal(proxied.url, "http://latex:8080/compile");
    assert.equal(proxied.headers[0].Authorization, "Bearer secret");
    assert.equal(proxied.payload.main, "main.tex");
    assert.equal(proxied.payload.files.map(file => file.path).join(","), "main.tex,references.bib");
});

test("service errors are reported clearly", async () => {
    const unauthorized = harness({"/api/network/forwardProxy": {status: 401, body: "{\"error\":\"unauthorized\"}"}});
    await assert.rejects(unauthorized.api.compile({engine: "pdflatex", source: "x", entries: []}), /latexUnauthorized/);
    const failing = harness({"/api/network/forwardProxy": {status: 400, body: "{\"error\":\"invalid path: ../x\"}"}});
    await assert.rejects(failing.api.compile({engine: "pdflatex", source: "x", entries: []}), /invalid path/);
    const unset = harness();
    unset.settings.url = "";
    await assert.rejects(unset.api.compile({engine: "pdflatex", source: "x", entries: []}), /latexNotConfigured/);
});

test("a missing SiYuan asset stops the compilation with its path", async () => {
    const {api} = harness({"/api/network/forwardProxy": {status: 200, body: "{}"}});
    await assert.rejects(api.compile({engine: "pdflatex", source: "\\includegraphics{assets/missing.png}", entries: []}), /latexAssetMissing:assets\/missing.png/);
});
