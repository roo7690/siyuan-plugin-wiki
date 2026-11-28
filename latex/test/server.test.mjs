import assert from "node:assert/strict";
import test from "node:test";
import {compile, createService, parseErrors, safePath} from "../server.mjs";

test("paths stay inside the project", () => {
    assert.equal(safePath("assets/a.png"), "assets/a.png");
    for (const bad of ["/etc/passwd", "../x.tex", "a/../../x", ".latexmkrc", "a/.hidden", "", "a\\b"]) {
        assert.throws(() => safePath(bad), /invalid path/, bad);
    }
});

test("errors are parsed with file and line", () => {
    const errors = parseErrors("./main.tex:12: Undefined control sequence.\nl.12 \\foo\n");
    assert.equal(errors[0].file, "main.tex");
    assert.equal(errors[0].line, 12);
    assert.match(errors[0].message, /Undefined control sequence/);
});

const DOC = String.raw`\documentclass{article}
\begin{document}
Hello \cite{knuth}.
\bibliographystyle{plain}
\bibliography{references}
\end{document}
`;

test("a project with a bibliography compiles to a PDF", {timeout: 120000}, async () => {
    const result = await compile({
        engine: "pdflatex", main: "main.tex", files: [
            {path: "main.tex", content: DOC},
            {path: "references.bib", content: "@book{knuth, author={Donald Knuth}, title={The TeXbook}, year={1984}, publisher={Addison-Wesley}}"},
        ],
    });
    assert.equal(result.ok, true, result.log.slice(-2000));
    assert.ok(Buffer.from(result.pdf, "base64").subarray(0, 5).toString() === "%PDF-");
});

test("a LaTeX error is reported with its line and no PDF", {timeout: 120000}, async () => {
    const result = await compile({main: "main.tex", files: [{path: "main.tex", content: "\\documentclass{article}\n\\begin{document}\n\\undefinedmacro\n\\end{document}\n"}]});
    assert.equal(result.ok, false);
    assert.equal(result.pdf, null);
    assert.equal(result.errors[0].line, 3);
});

test("shell escape is disabled", {timeout: 120000}, async () => {
    const result = await compile({main: "main.tex", files: [{path: "main.tex", content: "\\documentclass{article}\n\\begin{document}\n\\immediate\\write18{touch pwned}\nok\n\\end{document}\n"}]});
    assert.equal(result.ok, true);
    assert.match(result.log, /runsystem\(touch pwned\)\.\.\.disabled/);
});

test("the HTTP service requires the token and rejects bad input", async () => {
    const server = createService({token: "secret"}).listen(0);
    const {port} = server.address();
    try {
        const url = `http://127.0.0.1:${port}`;
        assert.equal((await fetch(`${url}/health`)).status, 200);
        assert.equal((await fetch(`${url}/compile`, {method: "POST", body: "{}"})).status, 401);
        const bad = await fetch(`${url}/compile`, {method: "POST", headers: {authorization: "Bearer secret"}, body: JSON.stringify({files: [{path: "../x.tex", content: ""}]})});
        assert.equal(bad.status, 400);
    } finally {
        server.close();
    }
});

test("the standalone compose embeds the current server verbatim", async () => {
    const {execFileSync} = await import("node:child_process");
    const {readFileSync} = await import("node:fs");
    execFileSync(process.execPath, [new URL("../build-standalone.mjs", import.meta.url).pathname]);
    const compose = readFileSync(new URL("../docker-compose.standalone.yml", import.meta.url), "utf8");
    const block = /dockerfile_inline: \|\n([\s\S]*?)\n {4}image:/.exec(compose)[1];
    // YAML block scalar (8-space indent) then Compose interpolation ("$$" -> "$").
    const dockerfile = block.split("\n").map(line => line.slice(8)).join("\n").replace(/\$\$/g, "$");
    const embedded = /COPY <<'WIKI_LATEX_SERVER_EOF' \/app\/server.mjs\n([\s\S]*?)\nWIKI_LATEX_SERVER_EOF/.exec(dockerfile)[1];
    assert.equal(embedded, readFileSync(new URL("../server.mjs", import.meta.url), "utf8").replace(/\n$/, ""));
    assert.match(dockerfile, /^FROM texlive\/texlive:\$\{TEXLIVE_TAG\}$/m);
    assert.doesNotMatch(compose.replace(/\$\$/g, ""), /\$(?!\{(TEXLIVE_TAG|LATEX_TOKEN|LATEX_TIMEOUT_MS|LATEX_CONCURRENCY|SIYUAN_NETWORK)|\(openssl|LATEX_TOKEN")/, "only Compose variables are interpolated");
});
