import assert from "node:assert/strict";
import test from "node:test";
import {loadModule} from "./helpers.mjs";

const m = loadModule("latex/model");

test("the source round-trips through the page's code block, whatever backticks it holds", () => {
    const source = "\\documentclass{article}\n% ``` and ```` inside\n\\begin{document}x\\end{document}\n";
    const markdown = m.fenceSource(source);
    assert.ok(markdown.startsWith("`````latex\n"));
    const kramdown = `${markdown}\n{: id="20261127-abc" updated="1"}`;
    assert.equal(m.sourceFromKramdown(kramdown), source);
});

test("bibliography form entries produce BibTeX that parses back", () => {
    const entries = [
        {key: "knuth84", type: "book", fields: {author: "Donald {Knuth}", title: "The {TeX}book", year: "1984", publisher: "Addison-Wesley", url: ""}},
        {key: "odd", type: "misc", fields: {title: "Unbalanced } brace {", note: "x"}},
    ];
    const bib = m.toBibtex(entries);
    assert.match(bib, /@book\{knuth84,\n {2}author = \{Donald \{Knuth\}\}/);
    assert.ok(!bib.includes("url ="), "empty fields are omitted");
    const parsed = m.parseBibtex(bib);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].fields.title, "The {TeX}book");
    assert.equal(parsed[0].fields.year, "1984");
});

test("pasted BibTeX in various styles is parsed; comments and strings are skipped", () => {
    const text = `@string{ieee = "IEEE"}
@comment{ignore me}
@Article{lamport94,
  author = "Leslie Lamport",
  title = {{LaTeX}: A Document Preparation System},
  year = 1994,
}
@misc(web, title={A {nested {deep}} title}, url={https://x.y/a,b})`;
    const entries = m.parseBibtex(text);
    assert.equal(entries.map(entry => entry.key).join(","), "lamport94,web");
    assert.equal(entries[0].type, "article");
    assert.equal(entries[0].fields.author, "Leslie Lamport");
    assert.equal(entries[0].fields.year, "1994");
    assert.equal(entries[1].fields.title, "A {nested {deep}} title");
    assert.equal(entries[1].fields.url, "https://x.y/a,b");
});

test("only SiYuan assets referenced by \\includegraphics are collected", () => {
    const source = String.raw`\includegraphics[width=3cm]{assets/a-2026.png}
\includegraphics{figures/local.png}
\includegraphics{ assets/b.pdf }
\includegraphics{assets/../secret.png}
\includegraphics{assets/a-2026.png}`;
    assert.equal(m.assetReferences(source).join(","), "assets/a-2026.png,assets/b.pdf");
});

test("the compile hash changes with the source, bibliography, engine or images", () => {
    const base = m.compileHash("pdflatex", "a", [], []);
    assert.equal(base, m.compileHash("pdflatex", "a", [], []));
    assert.notEqual(base, m.compileHash("xelatex", "a", [], []));
    assert.notEqual(base, m.compileHash("pdflatex", "b", [], []));
    assert.notEqual(base, m.compileHash("pdflatex", "a", [{key: "k", type: "misc", fields: {title: "t"}}], []));
    assert.notEqual(base, m.compileHash("pdflatex", "a", [], ["assets/x.png"]));
});

test("an Overleaf project is flattened into one source, with images and bibliography extracted", () => {
    const texts = {
        "main.tex": String.raw`\documentclass{article}
\graphicspath{{figures/}}
\begin{document}
\input{sections/intro}
% \input{commented}
\includegraphics[width=2cm]{logo}
\bibliography{refs}
\end{document}`,
        "sections/intro.tex": String.raw`\section{Intro} See \cite{k}. \include{sections/more}`,
        "sections/more.tex": "More text.",
        "refs.bib": "@misc{k, title={T}}",
        "custom.sty": "\\ProvidesPackage{custom}",
    };
    const project = m.importProject(texts, ["figures/logo.png", "unused.jpg"]);
    assert.match(project.source, /\\section\{Intro\}/);
    assert.match(project.source, /More text\./);
    assert.match(project.source, /% \\input\{commented\}/, "commented inputs are left alone");
    assert.equal(project.images.join(","), "figures/logo.png");
    assert.equal(project.entries[0].key, "k");
    assert.ok(project.warnings.some(warning => warning.includes("custom.sty")));
    const final = m.applyImportedAssets(project.source, {"figures/logo.png": "assets/logo-2026.png"});
    assert.match(final, /\\includegraphics\[width=2cm\]\{assets\/logo-2026\.png\}/);
});

test("the main file is the one declaring \\documentclass, main.tex first", () => {
    assert.equal(m.findMainFile({"a.tex": "\\documentclass{x}", "main.tex": "\\documentclass{y}", "b.tex": "text"}), "main.tex");
    assert.equal(m.findMainFile({"paper/x.tex": "\\documentclass{x}", "y.tex": "% \\documentclass{x}"}), "paper/x.tex");
    assert.throws(() => m.importProject({"a.tex": "no class"}, []), /no_main_file/);
});
