import {
    BIB_FILE,
    LATEX_ATTRS,
    MAIN_FILE,
    assetReferences,
    compileHash,
    fenceSource,
    isEngine,
    parseBibEntries,
    projectFiles,
    sourceFromKramdown,
    toBibtex,
    type BibEntry,
    type Engine,
} from "./model";

export type Request = <T>(path: string, data?: unknown) => Promise<T>;

export interface LatexSettings {
    url: string;
    token: string;
}

export interface CompileError {
    file: string;
    line: number;
    message: string;
}

export interface CompileResult {
    ok: boolean;
    pdf?: Uint8Array;
    log: string;
    errors: CompileError[];
    durationMs: number;
    hash: string;
}

export interface LatexPageData {
    blockID: string;
    source: string;
    engine: Engine;
    entries: BibEntry[];
}

export function bytesToBase64(bytes: Uint8Array): string {
    let binary = "";
    for (let index = 0; index < bytes.length; index += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
    }
    return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    return bytes;
}

/** SiYuan side of a LaTeX page: block content, attributes, assets, PDF cache and compilation. */
export class LatexApi {
    constructor(
        private readonly request: Request,
        private readonly storageDir: string,
        private readonly settings: () => LatexSettings,
    ) {}

    /** Read the page; creates its single code block when missing. */
    async load(docID: string): Promise<LatexPageData> {
        const attrs = await this.request<Record<string, string>>("/api/attr/getBlockAttrs", {id: docID});
        const children = await this.request<Array<{id: string; type: string;}>>("/api/block/getChildBlocks", {id: docID});
        let block = children.find(child => child.type === "c" || child.type === "NodeCodeBlock");
        let source: string;
        if (block) {
            const {kramdown} = await this.request<{kramdown: string;}>("/api/block/getBlockKramdown", {id: block.id});
            source = sourceFromKramdown(kramdown);
        } else {
            source = "";
            const operations = await this.request<Array<{doOperations: Array<{id: string;}>;}>>("/api/block/appendBlock", {
                parentID: docID, dataType: "markdown", data: fenceSource(source),
            });
            block = {id: operations[0].doOperations[0].id, type: "c"};
        }
        return {
            blockID: block.id,
            source,
            engine: isEngine(attrs[LATEX_ATTRS.engine]) ? attrs[LATEX_ATTRS.engine] as Engine : "pdflatex",
            entries: parseBibEntries(attrs[LATEX_ATTRS.bib]),
        };
    }

    async source(blockID: string): Promise<string> {
        const {kramdown} = await this.request<{kramdown: string;}>("/api/block/getBlockKramdown", {id: blockID});
        return sourceFromKramdown(kramdown);
    }

    async saveSource(blockID: string, source: string): Promise<void> {
        await this.request("/api/block/updateBlock", {id: blockID, dataType: "markdown", data: fenceSource(source)});
    }

    async saveEngine(docID: string, engine: Engine): Promise<void> {
        await this.request("/api/attr/setBlockAttrs", {id: docID, attrs: {[LATEX_ATTRS.engine]: engine}});
    }

    async saveEntries(docID: string, entries: BibEntry[]): Promise<void> {
        await this.request("/api/attr/setBlockAttrs", {id: docID, attrs: {[LATEX_ATTRS.bib]: JSON.stringify(entries)}});
    }

    /* ------------------------------------------------------------------ files */

    async readFile(path: string): Promise<Uint8Array | undefined> {
        const response = await fetch("/api/file/getFile", {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({path}),
        });
        if (response.status === 202 || !response.ok) return undefined;
        return new Uint8Array(await response.arrayBuffer());
    }

    async writeFile(path: string, data: Blob): Promise<void> {
        const form = new FormData();
        form.append("path", path);
        form.append("isDir", "false");
        form.append("modTime", String(Date.now()));
        form.append("file", data, path.split("/").pop());
        const response = await fetch("/api/file/putFile", {method: "POST", body: form});
        const result = await response.json() as {code: number; msg: string;};
        if (result.code !== 0) throw new Error(result.msg || "requestFailed");
    }

    async removeFile(path: string): Promise<void> {
        await this.request("/api/file/removeFile", {path}).catch((): void => undefined);
    }

    /** SiYuan assets as base64, keyed by project path ("assets/…"). */
    async assets(paths: string[]): Promise<Record<string, string>> {
        const files: Record<string, string> = {};
        for (const path of paths) {
            const bytes = await this.readFile(`/data/${path}`);
            if (!bytes) throw new Error(`latexAssetMissing:${path}`);
            files[path] = bytesToBase64(bytes);
        }
        return files;
    }

    async uploadAsset(file: File): Promise<string> {
        const form = new FormData();
        form.append("assetsDirPath", "/assets/");
        form.append("file[]", file, file.name);
        const response = await fetch("/api/asset/upload", {method: "POST", body: form});
        const result = await response.json() as {code: number; msg: string; data?: {succMap?: Record<string, string>;};};
        const path = result.data?.succMap?.[file.name];
        if (result.code !== 0 || !path) throw new Error(result.msg || "requestFailed");
        return path;
    }

    async searchAssets(keyword: string, exts: string[]): Promise<Array<{hName: string; path: string;}>> {
        return await this.request<Array<{hName: string; path: string;}>>("/api/search/searchAsset", {k: keyword, exts}) || [];
    }

    /* -------------------------------------------------------------- PDF cache */

    private cachePath(docID: string, extension: string): string {
        return `${this.storageDir}/latex/${docID}.${extension}`;
    }

    async cachedPdf(docID: string): Promise<{hash: string; pdf: Uint8Array;} | undefined> {
        const meta = await this.readFile(this.cachePath(docID, "json"));
        const pdf = meta && await this.readFile(this.cachePath(docID, "pdf"));
        if (!meta || !pdf) return undefined;
        try {
            const {hash} = JSON.parse(new TextDecoder().decode(meta)) as {hash: string;};
            return {hash, pdf};
        } catch {
            return undefined;
        }
    }

    async storePdf(docID: string, hash: string, pdf: Uint8Array): Promise<void> {
        await this.writeFile(this.cachePath(docID, "pdf"), new Blob([pdf as BlobPart], {type: "application/pdf"}));
        await this.writeFile(this.cachePath(docID, "json"), new Blob([JSON.stringify({hash})], {type: "application/json"}));
    }

    async removeCache(docID: string): Promise<void> {
        await this.removeFile(this.cachePath(docID, "pdf"));
        await this.removeFile(this.cachePath(docID, "json"));
    }

    /* ------------------------------------------------------------ compilation */

    hash(page: Pick<LatexPageData, "engine" | "source" | "entries">): string {
        return compileHash(page.engine, page.source, page.entries, assetReferences(page.source));
    }

    async compile(page: Pick<LatexPageData, "engine" | "source" | "entries">): Promise<CompileResult> {
        const {url, token} = this.settings();
        if (!url) throw new Error("latexNotConfigured");
        const hash = this.hash(page);
        const files = projectFiles(page.source, page.entries, await this.assets(assetReferences(page.source)));
        // Through the kernel: the service stays on SiYuan's private network and no CORS is involved.
        const response = await this.request<{status: number; body: string;}>("/api/network/forwardProxy", {
            url: `${url.replace(/\/+$/, "")}/compile`,
            method: "POST",
            timeout: 120000,
            contentType: "application/json",
            headers: token ? [{Authorization: `Bearer ${token}`}] : [],
            payload: {engine: page.engine, main: MAIN_FILE, files},
            payloadEncoding: "json",
        });
        type Body = {ok?: boolean; pdf?: string | null; log?: string; errors?: CompileError[]; durationMs?: number; error?: string;};
        let body: Body;
        try {
            body = JSON.parse(response.body || "{}") as Body;
        } catch {
            body = {};
        }
        if (response.status === 401) throw new Error("latexUnauthorized");
        if (response.status === 429) throw new Error("latexBusy");
        if (response.status !== 200) throw new Error(body.error || `latexServiceError:${response.status}`);
        return {
            ok: Boolean(body.ok && body.pdf),
            pdf: body.pdf ? base64ToBytes(body.pdf) : undefined,
            log: body.log || "",
            errors: Array.isArray(body.errors) ? body.errors : [],
            durationMs: body.durationMs || 0,
            hash,
        };
    }

    /* ----------------------------------------------------------------- export */

    /** Files of the hidden project, assets included, for a zip or Overleaf. */
    async exportProject(page: Pick<LatexPageData, "source" | "entries">): Promise<Record<string, Uint8Array>> {
        const encoder = new TextEncoder();
        const files: Record<string, Uint8Array> = {[MAIN_FILE]: encoder.encode(page.source)};
        if (page.entries.length) files[BIB_FILE] = encoder.encode(toBibtex(page.entries));
        for (const [path, base64] of Object.entries(await this.assets(assetReferences(page.source)))) {
            files[path] = base64ToBytes(base64);
        }
        return files;
    }
}
