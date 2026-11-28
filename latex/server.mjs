// Minimal LaTeX compilation service for the SiYuan "Wiki" plugin.
// POST /compile {engine, main, files: [{path, content, encoding}]} -> {ok, pdf, log, errors, durationMs}
// No dependencies: node:http + latexmk. Meant to run on a private Docker network only.
import {createServer} from "node:http";
import {spawn} from "node:child_process";
import {mkdtemp, mkdir, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {timingSafeEqual} from "node:crypto";

export const LIMITS = {
    bodyBytes: Number(process.env.LATEX_MAX_BODY_BYTES || 30 * 1024 * 1024),
    files: 300,
    timeoutMs: Number(process.env.LATEX_TIMEOUT_MS || 60000),
    logChars: 60000,
    concurrency: Number(process.env.LATEX_CONCURRENCY || 2),
};
const ENGINES = {pdflatex: "-pdf", xelatex: "-xelatex", lualatex: "-lualatex"};
const LATEXMK = process.env.LATEXMK || "latexmk";

/** Project-relative path, or an error: no absolute paths, no "..", no hidden files. */
export function safePath(name) {
    if (typeof name !== "string" || !name || name.length > 255 || name.includes("\0") || name.includes("\\")) {
        throw new Error(`invalid path: ${name}`);
    }
    const normalized = path.posix.normalize(name);
    if (normalized.startsWith("/") || normalized === ".." || normalized.startsWith("../") ||
        normalized.split("/").some(part => part.startsWith("."))) {
        throw new Error(`invalid path: ${name}`);
    }
    return normalized;
}

/** Errors in "file:line: message" form (-file-line-error) plus fatal "! ..." lines. */
export function parseErrors(log) {
    const errors = [];
    const seen = new Set();
    const lines = log.split(/\r?\n/);
    for (let index = 0; index < lines.length; index++) {
        const match = /^(?:\.\/)?([^:\s][^:]*\.(?:tex|sty|cls|bib|bbl)):(\d+): (.+)$/.exec(lines[index]);
        if (match) {
            const key = `${match[1]}:${match[2]}:${match[3]}`;
            if (!seen.has(key)) {
                seen.add(key);
                errors.push({file: match[1], line: Number(match[2]), message: match[3].trim()});
            }
        }
    }
    if (!errors.length) {
        for (const line of lines) {
            if (line.startsWith("! ")) {
                errors.push({file: "", line: 0, message: line.slice(2).trim()});
                break;
            }
        }
    }
    return errors.slice(0, 50);
}

function run(command, args, cwd, timeoutMs) {
    return new Promise(resolve => {
        const child = spawn(command, args, {
            cwd,
            // openout_any=p: TeX may only write inside the project directory.
            env: {...process.env, openout_any: "p", TEXMFOUTPUT: cwd, HOME: cwd},
            stdio: ["ignore", "pipe", "pipe"],
        });
        let output = "";
        const collect = chunk => {
            output += chunk;
            if (output.length > LIMITS.logChars * 4) output = output.slice(-LIMITS.logChars * 2);
        };
        child.stdout.on("data", collect);
        child.stderr.on("data", collect);
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
        }, timeoutMs);
        child.on("error", error => {
            clearTimeout(timer);
            resolve({code: -1, output: `${output}\n${error.message}`, timedOut});
        });
        child.on("close", code => {
            clearTimeout(timer);
            resolve({code, output, timedOut});
        });
    });
}

export async function compile(request) {
    const started = Date.now();
    const engine = request.engine || "pdflatex";
    if (!ENGINES[engine]) throw new Error(`unsupported engine: ${engine}`);
    const files = Array.isArray(request.files) ? request.files : [];
    if (!files.length || files.length > LIMITS.files) throw new Error("invalid file list");
    const main = safePath(request.main || "main.tex");
    if (!main.endsWith(".tex")) throw new Error("main file must be a .tex file");
    const dir = await mkdtemp(path.join(tmpdir(), "latex-"));
    try {
        for (const file of files) {
            const relative = safePath(file.path);
            const target = path.join(dir, relative);
            await mkdir(path.dirname(target), {recursive: true});
            const content = typeof file.content === "string" ? file.content : "";
            await writeFile(target, file.encoding === "base64" ? Buffer.from(content, "base64") : content);
        }
        const result = await run(LATEXMK, [
            ENGINES[engine], "-interaction=nonstopmode", "-halt-on-error", "-file-line-error",
            "-latexoption=-no-shell-escape", "-outdir=out", main,
        ], dir, LIMITS.timeoutMs);
        const pdfPath = path.join(dir, "out", main.replace(/\.tex$/, ".pdf"));
        const texLog = await readFile(path.join(dir, "out", main.replace(/\.tex$/, ".log")), "utf8").catch(() => "");
        const log = (texLog || result.output).slice(-LIMITS.logChars);
        const pdf = result.code === 0 ? await readFile(pdfPath).catch(() => null) : null;
        const errors = parseErrors(log);
        if (result.timedOut) errors.unshift({file: "", line: 0, message: `Compilation timed out after ${LIMITS.timeoutMs} ms`});
        if (!pdf && !errors.length) {
            // No TeX log (engine missing, latexmk failure…): report latexmk's own summary.
            const summary = result.output.split(/\r?\n/).map(line => line.trim())
                .filter(line => /error|not found|can't|cannot/i.test(line) && !/^Latexmk: (Sometimes|In some cases)/.test(line));
            errors.push({file: "", line: 0, message: summary.pop() || "Compilation failed"});
        }
        return {ok: Boolean(pdf), pdf: pdf ? pdf.toString("base64") : null, log, errors, durationMs: Date.now() - started};
    } finally {
        await rm(dir, {recursive: true, force: true});
    }
}

function authorized(request, token) {
    if (!token) return true;
    const header = request.headers.authorization || "";
    const expected = Buffer.from(`Bearer ${token}`);
    const actual = Buffer.from(header);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function send(response, status, body) {
    const data = JSON.stringify(body);
    response.writeHead(status, {"Content-Type": "application/json", "Content-Length": Buffer.byteLength(data)});
    response.end(data);
}

export function createService({token = process.env.LATEX_TOKEN || ""} = {}) {
    let active = 0;
    return createServer(async (request, response) => {
        if (request.method === "GET" && request.url === "/health") return send(response, 200, {ok: true});
        if (request.method !== "POST" || request.url !== "/compile") return send(response, 404, {error: "not found"});
        if (!authorized(request, token)) return send(response, 401, {error: "unauthorized"});
        if (active >= LIMITS.concurrency) return send(response, 429, {error: "busy, retry shortly"});
        active++;
        try {
            const chunks = [];
            let size = 0;
            for await (const chunk of request) {
                size += chunk.length;
                if (size > LIMITS.bodyBytes) return send(response, 413, {error: "request too large"});
                chunks.push(chunk);
            }
            let body;
            try {
                body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            } catch {
                return send(response, 400, {error: "invalid JSON"});
            }
            send(response, 200, await compile(body));
        } catch (error) {
            send(response, 400, {error: error instanceof Error ? error.message : String(error)});
        } finally {
            active--;
        }
    });
}

if (import.meta.url === `file://${process.argv[1]}`) {
    const port = Number(process.env.PORT || 8080);
    if (!process.env.LATEX_TOKEN) console.warn("LATEX_TOKEN is not set: the service accepts unauthenticated requests.");
    createService().listen(port, () => console.log(`latex service listening on :${port}`));
}
