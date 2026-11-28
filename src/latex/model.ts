/**
 * Pure model of a "PDF (LaTeX)" page: one semantic block whose hidden project is
 * main.tex (the page's code block), references.bib (generated from a form) and
 * SiYuan assets referenced by \includegraphics.
 */

export const LATEX_ATTRS = {
    page: "wiki-latex",
    engine: "wiki-latex-engine",
    bib: "wiki-latex-bib",
} as const;

export const ENGINES = ["pdflatex", "xelatex", "lualatex"] as const;
export type Engine = typeof ENGINES[number];

export const MAIN_FILE = "main.tex";
export const BIB_FILE = "references.bib";
export const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "pdf", "eps"];

export const DEFAULT_SOURCE = String.raw`\documentclass[11pt]{article}
\usepackage[utf8]{inputenc}
\usepackage[T1]{fontenc}
\usepackage{graphicx}
\usepackage{hyperref}

\title{Untitled}
\author{}
\date{\today}

\begin{document}
\maketitle

\section{Introduction}
Write here. Cite with \verb|\cite{key}| and insert images from SiYuan assets.

% Entries of the bibliography form are compiled as references.bib:
% \bibliographystyle{plain}
% \bibliography{references}
\end{document}
`;

export function isEngine(value: unknown): value is Engine {
    return typeof value === "string" && (ENGINES as readonly string[]).includes(value);
}

/* ------------------------------------------------------------------ code block */

/** Markdown of the page's single code block. The fence outgrows any backtick run of the source. */
export function fenceSource(source: string): string {
    const longest = Math.max(2, ...Array.from(source.matchAll(/`+/g), match => match[0].length));
    const fence = "`".repeat(longest + 1);
    return `${fence}latex\n${source.replace(/\n$/, "")}\n${fence}`;
}

/** Source of a code block from its kramdown (fences and trailing IAL removed). */
export function sourceFromKramdown(kramdown: string): string {
    const lines = kramdown.replace(/\r\n/g, "\n").split("\n");
    while (lines.length && /^\s*\{:.*\}\s*$/.test(lines[lines.length - 1])) lines.pop();
    const open = /^(\s*)(`{3,}|~{3,})/.exec(lines[0] || "");
    if (!open) return kramdown;
    const fence = open[2];
    let end = lines.length - 1;
    while (end > 0 && !lines[end].trim().startsWith(fence[0].repeat(fence.length))) end--;
    return lines.slice(1, end > 0 ? end : lines.length).join("\n") + "\n";
}

/* ---------------------------------------------------------------- bibliography */

export interface BibEntry {
    key: string;
    type: string;
    fields: Record<string, string>;
}

/** Entry types offered by the form, with their fields (required first). */
export const BIB_TYPES: Record<string, string[]> = {
    article: ["author", "title", "journal", "year", "volume", "number", "pages", "doi", "url"],
    book: ["author", "title", "publisher", "year", "edition", "address", "isbn", "doi", "url"],
    inproceedings: ["author", "title", "booktitle", "year", "pages", "publisher", "doi", "url"],
    incollection: ["author", "title", "booktitle", "publisher", "year", "editor", "pages", "doi"],
    phdthesis: ["author", "title", "school", "year", "url"],
    mastersthesis: ["author", "title", "school", "year", "url"],
    techreport: ["author", "title", "institution", "year", "number", "url"],
    online: ["author", "title", "url", "year", "urldate"],
    misc: ["author", "title", "howpublished", "year", "url"],
};
export const BIB_EXTRA_FIELDS = ["note"];

export function isValidBibKey(key: string): boolean {
    return /^[A-Za-z0-9_:.\-+/]+$/.test(key);
}

export function parseBibEntries(value: string | undefined): BibEntry[] {
    if (!value) return [];
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) throw new Error("invalid_bibliography");
    return parsed.filter((entry): entry is BibEntry =>
        Boolean(entry) && typeof entry.key === "string" && typeof entry.type === "string" &&
        Boolean(entry.fields) && typeof entry.fields === "object"
    ).map(entry => ({
        key: entry.key,
        type: entry.type,
        fields: Object.fromEntries(Object.entries(entry.fields).filter(([, field]) => typeof field === "string")) as Record<string, string>,
    }));
}

/** Braces must stay balanced inside a {value}; unbalanced ones are escaped. */
function bibValue(value: string): string {
    let depth = 0;
    let out = "";
    for (const char of value) {
        if (char === "{") depth++;
        if (char === "}") {
            if (depth === 0) {
                out += "\\}";
                continue;
            }
            depth--;
        }
        out += char;
    }
    return out + "}".repeat(depth);
}

export function toBibtex(entries: BibEntry[]): string {
    return entries.map(entry => {
        const fields = Object.entries(entry.fields)
            .filter(([, value]) => value.trim())
            .map(([name, value]) => `  ${name} = {${bibValue(value.trim())}}`);
        return `@${entry.type}{${entry.key},\n${fields.join(",\n")}\n}`;
    }).join("\n\n") + (entries.length ? "\n" : "");
}

/** Lenient BibTeX parser for pasted entries and Overleaf .bib files. */
export function parseBibtex(text: string): BibEntry[] {
    const entries: BibEntry[] = [];
    let index = 0;
    while ((index = text.indexOf("@", index)) >= 0) {
        const head = /^@\s*([A-Za-z]+)\s*([{(])/.exec(text.slice(index));
        if (!head) {
            index++;
            continue;
        }
        const type = head[1].toLowerCase();
        const close = head[2] === "{" ? "}" : ")";
        let cursor = index + head[0].length;
        if (["comment", "preamble", "string"].includes(type)) {
            index = skipBalanced(text, cursor - 1);
            continue;
        }
        const keyEnd = text.indexOf(",", cursor);
        if (keyEnd < 0) break;
        const key = text.slice(cursor, keyEnd).trim();
        cursor = keyEnd + 1;
        const fields: Record<string, string> = {};
        for (;;) {
            const name = /^\s*([A-Za-z][\w-]*)\s*=\s*/.exec(text.slice(cursor));
            if (!name) break;
            cursor += name[0].length;
            let value: string;
            if (text[cursor] === "{") {
                const end = skipBalanced(text, cursor);
                value = text.slice(cursor + 1, end - 1);
                cursor = end;
            } else if (text[cursor] === "\"") {
                let end = cursor + 1;
                let depth = 0;
                while (end < text.length && !(text[end] === "\"" && depth === 0)) {
                    if (text[end] === "{") depth++;
                    if (text[end] === "}") depth--;
                    end++;
                }
                value = text.slice(cursor + 1, end);
                cursor = end + 1;
            } else {
                const bare = /^[^,}\s)]+/.exec(text.slice(cursor));
                value = bare ? bare[0] : "";
                cursor += value.length;
            }
            fields[name[1].toLowerCase()] = value.replace(/\s+/g, " ").trim();
            const separator = /^\s*,?/.exec(text.slice(cursor));
            cursor += separator ? separator[0].length : 0;
        }
        const end = text.indexOf(close, cursor);
        index = end < 0 ? text.length : end + 1;
        if (key && isValidBibKey(key)) entries.push({key, type, fields});
    }
    return entries;
}

function skipBalanced(text: string, open: number): number {
    let depth = 0;
    for (let index = open; index < text.length; index++) {
        if (text[index] === "{" || text[index] === "(") depth++;
        else if (text[index] === "}" || text[index] === ")") {
            depth--;
            if (depth === 0) return index + 1;
        }
    }
    return text.length;
}

/** Merge entries by key; later entries replace earlier ones. */
export function mergeBibEntries(current: BibEntry[], added: BibEntry[]): BibEntry[] {
    const byKey = new Map(current.map(entry => [entry.key, entry]));
    for (const entry of added) byKey.set(entry.key, entry);
    return [...byKey.values()];
}

/* ---------------------------------------------------------------------- images */

const GRAPHICS = /\\includegraphics\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g;

/** SiYuan assets used by the source, as project paths ("assets/…"). */
export function assetReferences(source: string): string[] {
    const paths = new Set<string>();
    for (const match of source.matchAll(GRAPHICS)) {
        const target = match[1].trim();
        if (/^assets\/[^\s]+$/.test(target) && !target.includes("..")) paths.add(target);
    }
    return [...paths];
}

export function graphicsCommand(assetPath: string): string {
    return `\\includegraphics[width=\\linewidth]{${assetPath}}`;
}

/* --------------------------------------------------------------- project files */

export interface ProjectFile {
    path: string;
    content: string;
    encoding?: "base64";
}

export function projectFiles(source: string, entries: BibEntry[], assets: Record<string, string>): ProjectFile[] {
    const files: ProjectFile[] = [{path: MAIN_FILE, content: source}];
    if (entries.length) files.push({path: BIB_FILE, content: toBibtex(entries)});
    for (const [path, base64] of Object.entries(assets)) files.push({path, content: base64, encoding: "base64"});
    return files;
}

/** Stable fingerprint of everything that affects the PDF (cache key). */
export function compileHash(engine: string, source: string, entries: BibEntry[], assetPaths: string[]): string {
    const text = JSON.stringify([engine, source, toBibtex(entries), [...assetPaths].sort()]);
    let hash = 0x811c9dc5;
    for (let index = 0; index < text.length; index++) {
        hash ^= text.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16).padStart(8, "0");
}

/* ------------------------------------------------------------- Overleaf import */

export interface ImportedProject {
    source: string;
    entries: BibEntry[];
    /** Project image path -> placeholder used in the source until the asset is uploaded. */
    images: string[];
    warnings: string[];
}

function stripComments(line: string): string {
    return line.replace(/(^|[^\\])%.*$/, "$1");
}

/** Main file: the one with \documentclass, preferring main.tex. */
export function findMainFile(texts: Record<string, string>): string | undefined {
    const candidates = Object.keys(texts).filter(path => path.endsWith(".tex") &&
        texts[path].split("\n").some(line => /\\documentclass/.test(stripComments(line))));
    return candidates.find(path => path.split("/").pop() === "main.tex") ||
        candidates.sort((left, right) => left.split("/").length - right.split("/").length || left.localeCompare(right))[0];
}

/** Inline \input / \include / \subfile so the page holds a single source. */
export function flattenInputs(path: string, texts: Record<string, string>, warnings: string[], depth = 0): string {
    const source = texts[path] ?? "";
    if (depth > 12) {
        warnings.push(`Too many nested \\input from ${path}`);
        return source;
    }
    const base = path.includes("/") ? path.slice(0, path.lastIndexOf("/") + 1) : "";
    return source.split("\n").map(line => {
        const code = stripComments(line);
        return code.replace(/\\(input|include|subfile)\s*\{([^}]+)\}/g, (whole, command: string, target: string) => {
            const name = target.trim();
            const resolved = [name, `${name}.tex`, `${base}${name}`, `${base}${name}.tex`].find(item => item in texts);
            if (!resolved) {
                warnings.push(`Missing file for \\${command}{${name}}`);
                return whole;
            }
            const body = flattenInputs(resolved, texts, warnings, depth + 1);
            const inner = command === "subfile" ? body.replace(/^[\s\S]*?\\begin\{document\}|\\end\{document\}[\s\S]*$/g, "") : body;
            return `% --- ${resolved} ---\n${inner}${command === "include" ? "\n\\clearpage" : ""}`;
        }) + line.slice(code.length);
    }).join("\n");
}

/** Resolve an \includegraphics target to a project file (extensions and \graphicspath). */
export function resolveGraphic(target: string, files: string[], graphicsPaths: string[]): string | undefined {
    const name = target.trim().replace(/^\.\//, "");
    const prefixes = ["", ...graphicsPaths.map(prefix => prefix.replace(/^\.\//, "").replace(/\/?$/, "/"))];
    for (const prefix of prefixes) {
        for (const extension of ["", ...IMAGE_EXTENSIONS.map(item => `.${item}`)]) {
            const candidate = `${prefix}${name}${extension}`;
            if (files.includes(candidate)) return candidate;
        }
    }
    return undefined;
}

export function importProject(texts: Record<string, string>, binaries: string[]): ImportedProject {
    const warnings: string[] = [];
    const main = findMainFile(texts);
    if (!main) throw new Error("no_main_file");
    let source = flattenInputs(main, texts, warnings);
    const graphicsPaths = Array.from(source.matchAll(/\\graphicspath\s*\{((?:\{[^}]*\})+)\}/g))
        .flatMap(match => Array.from(match[1].matchAll(/\{([^}]*)\}/g), item => item[1]));
    const images = new Set<string>();
    source = source.replace(GRAPHICS, (whole, target: string) => {
        if (target.trim().startsWith("assets/")) return whole;
        const resolved = resolveGraphic(target, binaries, graphicsPaths);
        if (!resolved) {
            warnings.push(`Image not found in the project: ${target}`);
            return whole;
        }
        images.add(resolved);
        return whole.replace(`{${target}}`, `{${importedImagePlaceholder(resolved)}}`);
    });
    for (const path of Object.keys(texts)) {
        if (/\.(sty|cls|bst|bbx|cbx)$/.test(path)) warnings.push(`Project style file not imported: ${path}`);
    }
    const entries = Object.entries(texts).filter(([path]) => path.endsWith(".bib"))
        .flatMap(([, text]) => parseBibtex(text));
    return {source, entries: mergeBibEntries([], entries), images: [...images], warnings};
}

export function importedImagePlaceholder(path: string): string {
    return `@@wiki-import:${path}@@`;
}

/** Replace import placeholders with the uploaded SiYuan asset paths. */
export function applyImportedAssets(source: string, uploaded: Record<string, string>): string {
    return source.replace(/@@wiki-import:([^@]+)@@/g, (whole, path: string) => uploaded[path] || path);
}

/** Export: files of the hidden project, ready to zip for "Upload project" in Overleaf. */
export function exportFiles(source: string, entries: BibEntry[]): Record<string, string> {
    const files: Record<string, string> = {[MAIN_FILE]: source};
    if (entries.length) files[BIB_FILE] = toBibtex(entries);
    return files;
}
