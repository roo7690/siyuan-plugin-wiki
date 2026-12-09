import {Menu, showMessage} from "siyuan";
import {EditorState} from "@codemirror/state";
import {EditorView, drawSelection, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers} from "@codemirror/view";
import {defaultKeymap, history, historyKeymap, indentWithTab} from "@codemirror/commands";
import {StreamLanguage, bracketMatching, defaultHighlightStyle, syntaxHighlighting} from "@codemirror/language";
import {highlightSelectionMatches, searchKeymap} from "@codemirror/search";
import {stex} from "@codemirror/legacy-modes/mode/stex";
import {unzipSync, zipSync} from "fflate";
import {escapeHtml} from "../versioning";
import {bytesToBase64, type CompileError, type LatexApi, type LatexPageData} from "./api";
import {confirmDialog, openBibliographyDialog, openImageDialog} from "./dialogs";
import {
    ENGINES,
    IMAGE_EXTENSIONS,
    MAIN_FILE,
    applyImportedAssets,
    graphicsCommand,
    importProject,
    importedImagePlaceholder,
    isEngine,
    mergeBibEntries,
    type BibEntry,
    type Engine,
} from "./model";
import {PdfView} from "./pdf-view";

const SAVE_DELAY = 700;
const COMPILE_DELAY = 1500;
/** Keys that CodeMirror handles with Ctrl/Cmd/Alt (undo, search, indent, compile, save…). */
const EDITOR_SHORTCUT_KEYS = new Set(["z", "y", "a", "c", "v", "x", "f", "g", "h", "d", "s", "enter", "[", "]", "/", "i", "l", "u", "home", "end", "arrowup", "arrowdown", "arrowleft", "arrowright", "backspace", "delete"]);

export interface LatexEditorOptions {
    docID: string;
    title: () => string;
    host: HTMLElement;
    api: LatexApi;
    readOnly: boolean;
    workerSrc: string;
    tr: (key: string) => string;
    errorText: (error: unknown) => string;
    openSettings: () => void;
    configured: () => boolean;
}

/** Side-by-side LaTeX editor and PDF preview replacing the content of a "PDF (LaTeX)" page. */
export class LatexEditor {
    readonly root: HTMLElement;
    private view: EditorView | null = null;
    private pdf: PdfView | null = null;
    /** Last successfully compiled PDF (shown in the preview), for download. */
    private lastPdf: Uint8Array | null = null;
    private page: LatexPageData | null = null;
    private saved = "";
    private saveTimer: ReturnType<typeof setTimeout> | undefined;
    private compileTimer: ReturnType<typeof setTimeout> | undefined;
    private compiling = false;
    private compileAgain = false;
    private lastHash = "";
    private destroyed = false;
    private readonly status: HTMLElement;
    private readonly problems: HTMLElement;
    private readonly logElement: HTMLElement;

    constructor(private readonly options: LatexEditorOptions) {
        const {tr} = options;
        this.root = document.createElement("div");
        this.root.className = "wiki-latex";
        this.root.innerHTML = `<div class="wiki-latex__toolbar">
                <button class="b3-button wiki-latex__compile" data-compile>
                    <svg><use xlink:href="#iconRefresh"></use></svg>${escapeHtml(tr("latexCompile"))}</button>
                <span class="wiki-latex__status" data-status></span>
                <span class="fn__flex-1"></span>
                <select class="b3-select wiki-latex__engine" data-engine aria-label="${escapeHtml(tr("latexEngine"))}">
                    ${ENGINES.map(engine => `<option value="${engine}">${engine}</option>`).join("")}
                </select>
                <button class="b3-button b3-button--outline" data-bib><svg><use xlink:href="#iconQuote"></use></svg><span>${escapeHtml(tr("latexBibliography"))}</span></button>
                <button class="b3-button b3-button--outline" data-image><svg><use xlink:href="#iconImage"></use></svg><span>${escapeHtml(tr("latexImage"))}</span></button>
                <button class="b3-button b3-button--outline" data-download-pdf disabled title="${escapeHtml(tr("latexDownloadPdf"))}" aria-label="${escapeHtml(tr("latexDownloadPdf"))}"><svg><use xlink:href="#iconDownload"></use></svg><span>PDF</span></button>
                <button class="b3-button b3-button--outline" data-overleaf><svg><use xlink:href="#iconUpload"></use></svg><span>Overleaf</span></button>
            </div>
            <div class="wiki-latex__body">
                <div class="wiki-latex__source"></div>
                <div class="wiki-latex__preview"></div>
            </div>
            <div class="wiki-latex__problems fn__none" data-problems></div>
            <pre class="wiki-latex__log fn__none" data-log></pre>`;
        this.status = this.root.querySelector("[data-status]")!;
        this.problems = this.root.querySelector("[data-problems]")!;
        this.logElement = this.root.querySelector("[data-log]")!;
        this.root.querySelector("[data-compile]")!.addEventListener("click", () => void this.compile(true));
        this.root.querySelector<HTMLSelectElement>("[data-engine]")!.addEventListener("change", event => {
            const engine = (event.target as HTMLSelectElement).value;
            if (isEngine(engine)) void this.setEngine(engine);
        });
        this.root.querySelector("[data-bib]")!.addEventListener("click", () => this.openBibliography());
        this.root.querySelector("[data-image]")!.addEventListener("click", () => openImageDialog({
            tr, api: options.api, onPick: path => this.insert(graphicsCommand(path)),
        }));
        this.root.querySelector("[data-download-pdf]")!.addEventListener("click", () => this.downloadPdf());
        this.root.querySelector("[data-overleaf]")!.addEventListener("click", event => this.openOverleafMenu(event as MouseEvent));
        options.host.append(this.root);
        this.pdf = new PdfView(this.root.querySelector(".wiki-latex__preview")!, options.workerSrc);
        this.pdf.clear(tr("latexLoading"));
    }

    async load(): Promise<void> {
        const page = await this.options.api.load(this.options.docID);
        if (this.destroyed) return;
        this.page = page;
        this.saved = page.source;
        this.root.querySelector<HTMLSelectElement>("[data-engine]")!.value = page.engine;
        this.updateBibButton();
        this.createEditor(page.source);
        const cached = await this.options.api.cachedPdf(this.options.docID).catch((): undefined => undefined);
        if (this.destroyed) return;
        if (cached) {
            this.lastHash = cached.hash;
            this.setPdf(cached.pdf);
            await this.pdf?.show(cached.pdf);
        } else {
            this.pdf?.clear(this.options.tr(this.options.configured() ? "latexNotCompiled" : "latexNotConfigured"));
        }
        if (this.options.api.hash(page) !== this.lastHash) this.scheduleCompile(0);
        else this.setStatus(this.options.tr("latexUpToDate"));
    }

    private createEditor(source: string) {
        const parent = this.root.querySelector<HTMLElement>(".wiki-latex__source")!;
        this.view = new EditorView({
            parent,
            state: EditorState.create({
                doc: source,
                extensions: [
                    lineNumbers(),
                    highlightActiveLineGutter(),
                    highlightActiveLine(),
                    drawSelection(),
                    history(),
                    bracketMatching(),
                    highlightSelectionMatches(),
                    // Same parser API, duplicated type declarations across packages.
                    StreamLanguage.define(stex as unknown as Parameters<typeof StreamLanguage.define>[0]),
                    syntaxHighlighting(defaultHighlightStyle, {fallback: true}),
                    EditorView.lineWrapping,
                    EditorState.readOnly.of(this.options.readOnly),
                    keymap.of([
                        {key: "Mod-Enter", run: () => { void this.compile(true); return true; }},
                        {key: "Mod-s", run: () => { void this.flush(); return true; }},
                        indentWithTab,
                        ...defaultKeymap,
                        ...historyKeymap,
                        ...searchKeymap,
                    ]),
                    EditorView.updateListener.of(update => {
                        if (!update.docChanged || !this.page) return;
                        this.page.source = update.state.doc.toString();
                        this.scheduleSave();
                        this.scheduleCompile();
                    }),
                    // Typing and editor shortcuts stay in CodeMirror; other shortcuts
                    // (close tab, search, docks…) still reach SiYuan.
                    EditorView.domEventHandlers({keydown: event => {
                        const modified = event.ctrlKey || event.metaKey || event.altKey;
                        if (!modified || EDITOR_SHORTCUT_KEYS.has(event.key.toLowerCase())) event.stopPropagation();
                        return false;
                    }}),
                ],
            }),
        });
    }

    /* ------------------------------------------------------------- persistence */

    private scheduleSave() {
        if (this.options.readOnly) return;
        clearTimeout(this.saveTimer);
        this.setStatus(this.options.tr("latexUnsaved"));
        this.saveTimer = setTimeout((): void => void this.flush(), SAVE_DELAY);
    }

    async flush(): Promise<void> {
        clearTimeout(this.saveTimer);
        const page = this.page;
        if (!page || this.options.readOnly || page.source === this.saved) return;
        const source = page.source;
        try {
            await this.options.api.saveSource(page.blockID, source);
            this.saved = source;
            if (!this.compiling) this.setStatus(this.options.tr("latexSaved"));
        } catch (error) {
            this.setStatus(this.options.errorText(error), true);
        }
    }

    /** Another tab or device changed the block: take it if we have nothing unsaved. */
    async refreshFromBlock(): Promise<void> {
        const page = this.page;
        if (!page || !this.view || page.source !== this.saved) return;
        const source = await this.options.api.source(page.blockID).catch((): undefined => undefined);
        if (source === undefined || source === page.source || this.destroyed) return;
        this.saved = source;
        this.view.dispatch({changes: {from: 0, to: this.view.state.doc.length, insert: source}});
    }

    private async setEngine(engine: Engine) {
        if (!this.page) return;
        this.page.engine = engine;
        await this.options.api.saveEngine(this.options.docID, engine).catch(error => this.setStatus(this.options.errorText(error), true));
        this.scheduleCompile(0);
    }

    private async setEntries(entries: BibEntry[]) {
        if (!this.page) return;
        await this.options.api.saveEntries(this.options.docID, entries);
        this.page.entries = entries;
        this.updateBibButton();
        this.scheduleCompile(0);
    }

    private updateBibButton() {
        const label = this.root.querySelector<HTMLElement>("[data-bib] span")!;
        const count = this.page?.entries.length || 0;
        label.textContent = `${this.options.tr("latexBibliography")}${count ? ` (${count})` : ""}`;
    }

    private openBibliography() {
        if (!this.page) return;
        openBibliographyDialog({
            tr: this.options.tr,
            entries: this.page.entries,
            readOnly: this.options.readOnly,
            onCite: key => this.insert(`\\cite{${key}}`),
            onSave: entries => this.setEntries(entries),
        });
    }

    private insert(text: string) {
        const view = this.view;
        if (!view || this.options.readOnly) return;
        const {from, to} = view.state.selection.main;
        view.dispatch({changes: {from, to, insert: text}, selection: {anchor: from + text.length}});
        view.focus();
    }

    /* ------------------------------------------------------------- compilation */

    private scheduleCompile(delay = COMPILE_DELAY) {
        clearTimeout(this.compileTimer);
        if (!this.options.configured()) {
            this.setStatus(this.options.tr("latexNotConfigured"), true);
            return;
        }
        this.compileTimer = setTimeout((): void => void this.compile(false), delay);
    }

    async compile(force: boolean): Promise<void> {
        const page = this.page;
        if (!page || this.destroyed) return;
        if (!this.options.configured()) {
            this.setStatus(this.options.tr("latexNotConfigured"), true);
            this.options.openSettings();
            return;
        }
        if (this.compiling) {
            this.compileAgain = true;
            return;
        }
        const snapshot = {engine: page.engine, source: page.source, entries: page.entries};
        if (!force && this.options.api.hash(snapshot) === this.lastHash) return;
        this.compiling = true;
        this.root.classList.add("wiki-latex--compiling");
        this.setStatus(this.options.tr("latexCompiling"));
        try {
            const result = await this.options.api.compile(snapshot);
            if (this.destroyed) return;
            this.showProblems(result.errors, result.log);
            if (result.ok && result.pdf) {
                this.lastHash = result.hash;
                this.setPdf(result.pdf);
                await this.pdf?.show(result.pdf);
                this.setStatus(this.options.tr("latexCompiled").replace("{seconds}", (result.durationMs / 1000).toFixed(1)));
                if (!this.options.readOnly) {
                    void this.options.api.storePdf(this.options.docID, result.hash, result.pdf).catch((): void => undefined);
                }
            } else {
                this.setStatus(this.options.tr("latexFailed").replace("{count}", String(result.errors.length)), true);
            }
        } catch (error) {
            this.setStatus(this.options.errorText(error), true);
        } finally {
            this.compiling = false;
            this.root.classList.remove("wiki-latex--compiling");
            if (this.compileAgain) {
                this.compileAgain = false;
                this.scheduleCompile(0);
            }
        }
    }

    private showProblems(errors: CompileError[], log: string) {
        const {tr} = this.options;
        this.logElement.textContent = log;
        this.problems.classList.toggle("fn__none", !errors.length);
        this.problems.innerHTML = errors.length ? `<div class="wiki-latex__problems-head">
                <strong>${escapeHtml(tr("latexProblems"))} (${errors.length})</strong>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" data-toggle-log>${escapeHtml(tr("latexShowLog"))}</button>
            </div>` : "";
        for (const error of errors) {
            const row = document.createElement("div");
            row.className = "wiki-latex__problem";
            const where = error.line ? `${error.file || MAIN_FILE}:${error.line}` : error.file;
            row.innerHTML = `${where ? `<code>${escapeHtml(where)}</code>` : ""}<span>${escapeHtml(error.message)}</span>`;
            row.addEventListener("click", () => {
                if (error.file === "references.bib") this.openBibliography();
                else if (error.line) this.goToLine(error.line);
            });
            this.problems.append(row);
        }
        this.problems.querySelector("[data-toggle-log]")?.addEventListener("click", () => {
            this.logElement.classList.toggle("fn__none");
        });
        if (!errors.length) this.logElement.classList.add("fn__none");
    }

    private goToLine(line: number) {
        const view = this.view;
        if (!view) return;
        const target = view.state.doc.line(Math.min(Math.max(1, line), view.state.doc.lines));
        view.dispatch({selection: {anchor: target.from}, scrollIntoView: true});
        view.focus();
    }

    private setStatus(text: string, error = false) {
        this.status.textContent = text;
        this.status.classList.toggle("wiki-latex__status--error", error);
    }

    /* ---------------------------------------------------------------- Overleaf */

    private openOverleafMenu(event: MouseEvent) {
        const {tr} = this.options;
        const menu = new Menu("wikiLatexOverleaf");
        menu.addItem({icon: "iconUpload", label: tr("latexOpenInOverleaf"), click: () => void this.openInOverleaf().catch(error => this.report(error))});
        menu.addItem({icon: "iconDownload", label: tr("latexDownloadZip"), click: () => void this.downloadZip().catch(error => this.report(error))});
        menu.addSeparator();
        menu.addItem({
            icon: "iconImport", label: tr("latexImportZip"), disabled: this.options.readOnly,
            click: () => this.pickZip(),
        });
        const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
        menu.open({x: rect.left, y: rect.bottom + 4});
    }

    private report(error: unknown) {
        showMessage(`${this.options.tr("error")}: ${this.options.errorText(error)}`);
    }

    private async projectZip(): Promise<Uint8Array> {
        if (!this.page) throw new Error("latexNotLoaded");
        await this.flush();
        return zipSync(await this.options.api.exportProject(this.page), {level: 6});
    }

    private fileName(): string {
        return (this.options.title() || "document").replace(/[\\/:*?"<>|]+/g, "-").trim() || "document";
    }

    /** Official, free "Open in Overleaf": a new project from the zip, sent as a data URL. */
    private async openInOverleaf() {
        const zip = await this.projectZip();
        const form = document.createElement("form");
        form.method = "POST";
        form.action = "https://www.overleaf.com/docs";
        form.target = "_blank";
        const fields: Record<string, string> = {
            snip_uri: `data:application/zip;base64,${bytesToBase64(zip)}`,
            snip_name: `${this.fileName()}.zip`,
            engine: this.page?.engine || "pdflatex",
            main_document: MAIN_FILE,
        };
        for (const [name, value] of Object.entries(fields)) {
            const input = document.createElement("input");
            input.type = "hidden";
            input.name = name;
            input.value = value;
            form.append(input);
        }
        document.body.append(form);
        form.submit();
        form.remove();
    }

    private async downloadZip() {
        this.download(await this.projectZip(), "application/zip", "zip");
    }

    private setPdf(pdf: Uint8Array) {
        this.lastPdf = pdf;
        this.root.querySelector<HTMLButtonElement>("[data-download-pdf]")!.disabled = false;
    }

    /** The PDF shown in the preview (last successful compile), named after the page. */
    private downloadPdf() {
        if (this.lastPdf) this.download(this.lastPdf, "application/pdf", "pdf");
    }

    private download(data: Uint8Array, type: string, extension: string) {
        const link = document.createElement("a");
        link.href = URL.createObjectURL(new Blob([data as BlobPart], {type}));
        link.download = `${this.fileName()}.${extension}`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 10000);
    }

    private pickZip() {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = ".zip,application/zip";
        input.addEventListener("change", () => {
            const file = input.files?.[0];
            if (file) void this.importZip(file).catch(error => this.report(error));
        });
        input.click();
    }

    /** Import an Overleaf "Download source" zip into this page (replaces the source). */
    async importZip(file: File): Promise<void> {
        const {tr, api} = this.options;
        const archive = unzipSync(new Uint8Array(await file.arrayBuffer()));
        const decoder = new TextDecoder();
        const texts: Record<string, string> = {};
        const binaries: Record<string, Uint8Array> = {};
        for (const [rawPath, bytes] of Object.entries(archive)) {
            if (rawPath.endsWith("/") || rawPath.startsWith("__MACOSX/")) continue;
            const path = rawPath.replace(/^\.\//, "");
            if (/\.(tex|bib|sty|cls|bst|bbx|cbx|txt)$/i.test(path)) texts[path] = decoder.decode(bytes);
            else if (IMAGE_EXTENSIONS.some(extension => path.toLowerCase().endsWith(`.${extension}`))) binaries[path] = bytes;
        }
        // An archive with a single top-level folder is opened at that folder.
        const roots = new Set(Object.keys({...texts, ...binaries}).map(path => path.split("/")[0]));
        if (roots.size === 1 && Object.keys({...texts, ...binaries}).every(path => path.includes("/"))) {
            const prefix = `${[...roots][0]}/`;
            for (const map of [texts, binaries] as Array<Record<string, unknown>>) {
                for (const key of Object.keys(map)) {
                    map[key.slice(prefix.length)] = map[key];
                    delete map[key];
                }
            }
        }
        const project = importProject(texts, Object.keys(binaries));
        const accepted = await confirmDialog({
            tr,
            title: tr("latexImportZip"),
            message: tr("latexImportConfirm")
                .replace("{images}", String(project.images.length))
                .replace("{entries}", String(project.entries.length)),
            details: project.warnings,
            confirm: tr("latexImport"),
            danger: true,
        });
        if (!accepted || !this.page || !this.view) return;
        const uploaded: Record<string, string> = {};
        for (const path of project.images) {
            const name = path.split("/").pop()!;
            uploaded[path] = await api.uploadAsset(new File([binaries[path] as BlobPart], name));
        }
        const source = applyImportedAssets(project.source, uploaded);
        for (const path of project.images) {
            if (source.includes(importedImagePlaceholder(path))) throw new Error("latexImportFailed");
        }
        await this.setEntries(mergeBibEntries(this.page.entries, project.entries));
        this.view.dispatch({changes: {from: 0, to: this.view.state.doc.length, insert: source}});
        await this.flush();
        showMessage(tr("latexImported"));
    }

    destroy(): void {
        if (this.destroyed) return;
        void this.flush();
        this.destroyed = true;
        clearTimeout(this.compileTimer);
        this.view?.destroy();
        this.pdf?.destroy();
        this.root.remove();
    }
}
