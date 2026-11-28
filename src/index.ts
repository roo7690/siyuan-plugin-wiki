import {
    Dialog,
    fetchSyncPost,
    getActiveEditor,
    Menu,
    openTab,
    Plugin,
    Setting,
    showMessage,
    type IMenu,
    type IProtyle,
    type IWebSocketData,
    type Global,
} from "siyuan";
import {
    assertUniqueVersionName,
    escapeHtml,
    normalizeVersionName,
    migrateVersionAttrs,
    LEGACY_VERSION_ATTRS,
    parseAttributeValues,
    VERSION_ATTRS,
    type VersionDocument,
} from "./versioning";
import {
    databaseDisplayName,
    flushIndex,
    MetadataStore,
    metadataValue,
    parseOverrides,
    waitForBlock,
    type DatabaseLocation,
    type DatabaseSummary,
    type MetadataDatabase,
} from "./metadata";
import {openMetadataPanel} from "./metadata-panel";
import {LatexApi, type LatexSettings} from "./latex/api";
import {LatexEditor} from "./latex/editor";
import {DEFAULT_SOURCE, LATEX_ATTRS, fenceSource} from "./latex/model";
import "./index.scss";

const SCAN_BATCH_SIZE = 64;
/** Name of the plugin before it was renamed "wiki": its stored settings are migrated. */
const LEGACY_PLUGIN_NAME = "siyuan-plugin-document-versions";
const TOP_BAR_ID = "document-versions";
const DATABASE_DOCK_TYPE = "database-explorer";
// Monochrome symbols (stroke on currentColor) so they follow the SiYuan theme.
const PLUGIN_ICONS = `<symbol id="iconWiki" viewBox="0 0 32 32">
<path d="M8.5 3.5h12a2 2 0 0 1 2 2v10" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" opacity="0.55"/>
<rect x="3.5" y="7" width="16" height="21.5" rx="2.5" fill="none" stroke="currentColor" stroke-width="2"/>
<path d="M7 12.5l2.1 9 2.4-5.6 2.4 5.6 2.1-9" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
<path d="M26 19.5l3.5 5.5-5.5 3.5z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>
<circle cx="26" cy="19.5" r="2" fill="currentColor"/><circle cx="29.5" cy="25" r="2" fill="currentColor"/><circle cx="24" cy="28.5" r="2" fill="currentColor"/>
</symbol>
<symbol id="iconDocumentVersions" viewBox="0 0 32 32">
<path d="M11 3.5h11a2 2 0 0 1 2 2V22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" opacity="0.5"/>
<path d="M9.5 6.5h9.5a2 2 0 0 1 2 2V25" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" opacity="0.75"/>
<rect x="5" y="10" width="13" height="18" rx="2" fill="none" stroke="currentColor" stroke-width="2"/>
<path d="M8.5 15.5h6M8.5 19h6M8.5 22.5h4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>
</symbol>`;

type AttributeMap = Record<string, string>;
type VersionFamily = {groupId: string; versions: VersionDocument[]; current: VersionDocument;};
const DATABASE_PAGE_ATTR = "document-versions-database";
type DocTreeMenuDetail = {
    menu: {addItem(item: IMenu): unknown;};
    type: string;
    items?: Array<{id: string;}>;
    elements?: NodeListOf<HTMLElement>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function escapeSql(value: string): string {
    return value.replace(/'/g, "''");
}

function sleep(ms: number): Promise<void> {
    return new Promise<void>(resolve => setTimeout(resolve, ms));
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export default class WikiPlugin extends Plugin {
    private readonly attrsById = new Map<string, AttributeMap>();
    private readonly scannedIds = new Set<string>();
    private readonly families = new Map<string, VersionDocument[]>();
    private readonly activeByFamily = new Map<string, string>();
    private readonly activeWrites = new Map<string, Promise<void>>();
    private readonly pendingFamilies = new Map<string, Promise<VersionDocument[]>>();
    private readonly fileTreeObserver = new MutationObserver(() => this.scheduleFileTreeScan());
    private scanScheduled = false;
    private readOnly = false;
    private alive = true;
    private readonly databases = new Map<string, DatabaseLocation>();
    private databaseExplorerPanel: HTMLElement | null = null;
    private databaseExplorerTimer: ReturnType<typeof setTimeout> | undefined;
    private databaseExplorerRendering = false;
    private databaseExplorerStale = false;
    private databaseExplorerSignature = "";
    private databaseExplorerRenderedAt = 0;
    /** SiYuan's unused-databases scan reads every document: cached, refreshed at most once a minute. */
    private unusedDatabases: {at: number; items: DatabaseSummary[];} | null = null;
    private readonly metadata = new MetadataStore(
        <T>(path: string, data?: unknown) => this.request<T>(path, data),
        () => this.loadDatabaseLocation(),
        async location => {
            const response = await this.saveData("metadata-database.json", location);
            if (response?.code !== 0) throw new Error(response?.msg || this.tr("requestFailed"));
        },
        () => this.newID(),
        // Hide a new database page before the file tree renders it.
        location => this.registerDatabase(location),
    );
    private readonly documentWrites = new Map<string, Promise<VersionDocument | undefined>>();
    /** Rows hidden through a stylesheet, so they stay hidden while the tree re-renders. */
    private hiddenRowsStyle: HTMLStyleElement | null = null;
    private hiddenRowsKey = "";
    private latexSettings: LatexSettings = {url: "", token: ""};
    private readonly latex = new LatexApi(
        <T>(path: string, data?: unknown) => this.request<T>(path, data),
        `/data/storage/petal/${this.name}`,
        () => this.latexSettings,
    );
    /** Mounted LaTeX editors, by protyle element. */
    private readonly latexEditors = new Map<HTMLElement, {docID: string; editor: LatexEditor; release: () => void;}>();

    private readonly onSwitchProtyle = (event: CustomEvent<{protyle: IProtyle;}>) => {
        void this.activateDocument(event.detail.protyle).catch(error => this.reportError(error));
        void this.syncLatexEditor(event.detail.protyle).catch(error => this.reportError(error));
    };

    private readonly onLoadedProtyle = (event: CustomEvent<{protyle: IProtyle;}>) => {
        void this.handleDocumentReady(this.docId(event.detail.protyle)).catch(error => this.reportError(error));
        void this.syncLatexEditor(event.detail.protyle).catch(error => this.reportError(error));
    };

    private readonly onDestroyProtyle = (event: CustomEvent<{protyle: IProtyle;}>) => {
        this.unmountLatexEditor(event.detail.protyle.element);
    };

    /** "More" menu of a document in the file tree. */
    private readonly onDocTreeMenu = (event: CustomEvent<DocTreeMenuDetail>) => {
        const {menu, type} = event.detail;
        if (type === "notebook" || type === "doc") {
            const item = event.detail.items?.[0] as {id?: string; notebookId?: string;} | undefined;
            const notebook = item?.notebookId || event.detail.elements?.[0]?.closest<HTMLElement>("[data-url]")?.dataset.url || "";
            const parentID = type === "doc" ? item?.id || event.detail.elements?.[0]?.dataset.nodeId || "" : "";
            if (notebook && !this.readOnly && !(parentID && this.isDatabasePage(parentID))) {
                menu.addItem({
                    id: "wikiNewLatexPage",
                    icon: "iconPDF",
                    label: this.tr("latexNewPage"),
                    click: () => { void this.createLatexPage(notebook, parentID).catch(error => this.reportError(error)); },
                });
            }
        }
        if (type !== "doc") return;
        const id = event.detail.items?.[0]?.id || event.detail.elements?.[0]?.dataset.nodeId || "";
        const attrs = id ? this.attrsById.get(id) : undefined;
        if (!id || this.isDatabasePage(id)) return;
        this.interceptDelete(id);
        const groupId = attrs?.[VERSION_ATTRS.family];
        const versions = groupId ? this.families.get(groupId) : undefined;
        const report = (error: unknown) => this.reportError(error);
        const submenu: IMenu[] = [];
        if (versions?.length) {
            for (const version of versions) {
                submenu.push({
                    icon: version.id === id ? "iconCheck" : "iconFile",
                    label: escapeHtml(version.name),
                    current: version.id === id,
                    click: () => {
                        if (version.id !== id) void this.openDocument(version.id).catch(report);
                    },
                });
            }
            submenu.push({type: "separator"});
        }
        submenu.push({
            icon: "iconAdd",
            label: this.tr("newVersion"),
            disabled: this.readOnly,
            click: () => { void this.startNewVersion(id).catch(report); },
        });
        if (groupId) {
            submenu.push({
                icon: "iconSettings",
                label: this.tr("versionAttributes"),
                click: () => { void this.openAttributesForDoc(id).catch(report); },
            });
        }
        menu.addItem({
            id: "documentVersions",
            icon: "iconDocumentVersions",
            label: versions?.length ? `${this.tr("versions")} (${versions.length})` : this.tr("versions"),
            type: "submenu",
            submenu,
        });
    };

    /** Document menu of the editor title: same delete behaviour as the file tree. */
    private readonly onEditorTitleMenu = (event: CustomEvent<{protyle: IProtyle;}>) => {
        const id = this.docId(event.detail.protyle);
        if (id && !this.isDatabasePage(id)) this.interceptDelete(id);
    };

    private readonly onKernelMessage = (event: CustomEvent<IWebSocketData>) => {
        const {cmd, code, data} = event.detail;
        if (code !== 0) return;
        if (cmd === "removeDoc" || cmd === "removeDocByID") {
            const ids = isRecord(data) && Array.isArray(data.ids) ?
                data.ids.filter((id): id is string => typeof id === "string") : [];
            void this.handleRemovedDocuments(ids).catch(error => this.reportError(error));
            return;
        }
        if (cmd === "transactions" && this.latexEditors.size) this.refreshLatexEditors(data);
        if (cmd === "transactions" ? this.touchesDatabases(data) :
            ["rename", "renameDoc", "moveDoc", "mount", "unmount"].indexOf(cmd || "") >= 0) {
            // A database was renamed, created or deleted, or a page holding one moved.
            this.scheduleDatabaseExplorerRender();
        }
        if (cmd === "setBlockAttrs" || cmd === "batchSetBlockAttrs") {
            // Re-read only the touched documents; clearing every cache would briefly
            // show all versions in the file tree before they are grouped again.
            const id = isRecord(data) && typeof data.id === "string" ? data.id : "";
            if (id) this.scannedIds.delete(id);
            this.scheduleFileTreeScan();
        }
    };

    onload() {
        this.readOnly = Boolean(window.siyuan.config.readonly || window.siyuan.isPublish);
        this.addIcons(PLUGIN_ICONS);
        this.eventBus.on("switch-protyle", this.onSwitchProtyle);
        this.eventBus.on("loaded-protyle-static", this.onLoadedProtyle);
        this.eventBus.on("ws-main", this.onKernelMessage);
        this.eventBus.on("open-menu-doctree", this.onDocTreeMenu);
        this.eventBus.on("click-editortitleicon", this.onEditorTitleMenu);
        this.eventBus.on("destroy-protyle", this.onDestroyProtyle);
        this.setupLatexSettings();
        // A dedicated dock below the file tree: injecting nodes into the file tree's
        // dock container breaks SiYuan's own layout and hides the file explorer.
        this.addDock({
            type: DATABASE_DOCK_TYPE,
            config: {
                position: "LeftBottom",
                size: {width: 240, height: 160},
                icon: "iconDatabase",
                title: this.tr("databaseExplorer"),
                show: true,
            },
            data: {},
            init: custom => {
                this.databaseExplorerPanel = custom.element as HTMLElement;
                this.databaseExplorerSignature = "";
                this.databaseExplorerPanel.classList.add("version-plugin-database-explorer");
                this.scheduleDatabaseExplorerRender();
            },
            destroy: () => {
                this.databaseExplorerPanel = null;
            },
        });
    }

    async onLayoutReady() {
        await this.loadLatexSettings();
        if (!this.readOnly) await this.migrateLegacyDocuments();
        this.fileTreeObserver.observe(document.body, {childList: true, subtree: true});
        this.updateTopBar();
        this.scheduleFileTreeScan();
        const defaultLocation = await this.loadDatabaseLocation().catch((): undefined => undefined);
        if (defaultLocation) this.registerDatabase(defaultLocation);
        const editor = getActiveEditor();
        if (editor) await this.activateDocument(editor.protyle);
    }

    async onunload() {
        this.alive = false;
        clearTimeout(this.databaseExplorerTimer);
        this.fileTreeObserver.disconnect();
        this.eventBus.off("switch-protyle", this.onSwitchProtyle);
        this.eventBus.off("loaded-protyle-static", this.onLoadedProtyle);
        this.eventBus.off("ws-main", this.onKernelMessage);
        this.eventBus.off("open-menu-doctree", this.onDocTreeMenu);
        this.eventBus.off("click-editortitleicon", this.onEditorTitleMenu);
        this.eventBus.off("destroy-protyle", this.onDestroyProtyle);
        for (const element of [...this.latexEditors.keys()]) this.unmountLatexEditor(element);
        this.restoreFileTree();
        this.removeTopBar(TOP_BAR_ID);
    }

    private tr(key: string): string {
        const value = this.i18n[key];
        return typeof value === "string" ? value : key;
    }

    private docId(protyle: IProtyle): string {
        return protyle.block.rootID || protyle.id;
    }

    private async getAttrs(id: string): Promise<AttributeMap> {
        const response = await fetchSyncPost("/api/attr/getBlockAttrs", {id});
        if (response.code !== 0) {
            throw new Error(response.msg || this.tr("requestFailed"));
        }
        return this.acceptAttrs(id, response.data);
    }

    private async acceptAttrs(id: string, attrs: AttributeMap): Promise<AttributeMap> {
        this.attrsById.set(id, attrs);
        const updates = migrateVersionAttrs(attrs);
        if (Object.keys(updates).length) {
            if (!this.readOnly) await this.setAttrs(id, updates);
            else {
                for (const [key, value] of Object.entries(updates)) {
                    if (value !== null) attrs[key] = value;
                }
            }
        }
        return this.attrsById.get(id)!;
    }

    private async request<T>(path: string, data?: unknown): Promise<T> {
        const response = await fetchSyncPost(path, data);
        if (response.code !== 0) throw new Error(response.msg || this.tr("requestFailed"));
        return response.data as T;
    }

    private newID(): string {
        return (window as unknown as Global).Lute.NewNodeID();
    }

    /** Open a document once the kernel can resolve it (avoids "Content block ... not found"). */
    private async openDocument(docID: string): Promise<void> {
        if (!await waitForBlock((path, data) => this.request(path, data), docID)) {
            throw new Error(this.tr("documentNotReady"));
        }
        openTab({app: this.app, doc: {id: docID}});
    }

    private async waitForBlock(id: string, timeout?: number): Promise<boolean> {
        return waitForBlock((path, data) => this.request(path, data), id, timeout);
    }

    private async openDatabase(location: DatabaseLocation): Promise<void> {
        const resolved = await this.metadata.ensureHostPage(location);
        this.registerDatabase(resolved);
        await this.openDocument(resolved.docID!);
    }

    private async loadDatabaseLocation(): Promise<DatabaseLocation | undefined> {
        let response = await this.readStoredFile(this.name);
        let migrated = false;
        if (response.status === 202 && this.name !== LEGACY_PLUGIN_NAME) {
            // Keep the default database of the plugin's previous name.
            response = await this.readStoredFile(LEGACY_PLUGIN_NAME);
            migrated = true;
        }
        if (response.status === 202) return undefined;
        if (!response.ok) throw new Error(this.tr("metadataUnavailable"));
        const location: unknown = await response.json();
        if (!isRecord(location) || typeof location.avID !== "string" || typeof location.notebook !== "string" ||
            typeof location.path !== "string") throw new Error(this.tr("metadataUnavailable"));
        if (migrated) await this.saveData("metadata-database.json", location);
        return location as unknown as DatabaseLocation;
    }

    private readStoredFile(pluginName: string): Promise<Response> {
        // Unlike loadData, a failed read must not be confused with a missing file.
        return fetch("/api/file/getFile", {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({path: `/data/storage/petal/${pluginName}/metadata-database.json`}),
        });
    }

    private async ensureMetadataDatabase(id: string): Promise<DatabaseLocation> {
        const location = await this.metadata.ensure(id, this.tr("metadataDatabase"));
        this.registerDatabase(location);
        return location;
    }

    /** Pages created to display a database: never shown in the file tree, never versioned. */
    private isDatabasePage(id: string): boolean {
        if (this.attrsById.get(id)?.[DATABASE_PAGE_ATTR]) return true;
        for (const location of this.databases.values()) if (location.docID === id) return true;
        return false;
    }

    private registerDatabase(location: DatabaseLocation): void {
        if (!location.avID) return;
        const existing = this.databases.get(location.avID);
        if (!existing || existing.docID !== location.docID) {
            this.databases.set(location.avID, location);
            if (location.docID) this.refreshHiddenRows();
            this.scheduleDatabaseExplorerRender();
        }
    }

    /** Whether kernel transactions change a database (name, views, creation or deletion). */
    private touchesDatabases(data: unknown): boolean {
        for (const transaction of Array.isArray(data) ? data : []) {
            if (!isRecord(transaction)) continue;
            for (const list of [transaction.doOperations, transaction.undoOperations]) {
                for (const operation of Array.isArray(list) ? list : []) {
                    if (!isRecord(operation)) continue;
                    if (typeof operation.action === "string" && /AttrView/i.test(operation.action)) return true;
                    if (typeof operation.data === "string" && operation.data.includes("NodeAttributeView")) return true;
                }
            }
        }
        return false;
    }

    /** Debounced: bursts of kernel events produce a single refresh. */
    private scheduleDatabaseExplorerRender(delay = 250) {
        if (!this.alive) return;
        clearTimeout(this.databaseExplorerTimer);
        this.databaseExplorerTimer = setTimeout(() => {
            if (this.databaseExplorerRendering) {
                this.databaseExplorerStale = true;
                return;
            }
            this.databaseExplorerRendering = true;
            void this.renderDatabaseExplorer().catch(error => this.reportError(error)).finally(() => {
                this.databaseExplorerRendering = false;
                if (this.databaseExplorerStale) {
                    this.databaseExplorerStale = false;
                    this.scheduleDatabaseExplorerRender();
                }
            });
        }, delay);
    }

    /** Workspace databases: placed in pages, used by the plugin, and placed in no page. */
    private async listDatabases(options: {includeUnused?: boolean; forceUnused?: boolean;} = {}): Promise<DatabaseSummary[]> {
        const summaries = await this.metadata.list();
        const known = new Set(summaries.map(summary => summary.avID));
        for (const location of this.databases.values()) {
            if (known.has(location.avID)) continue;
            known.add(location.avID);
            const name = await this.metadata.read(location.avID).then(database => database.name || "", (): string => "");
            summaries.push({avID: location.avID, name: name || this.tr("metadataDatabase"), notebook: location.notebook});
        }
        if (options.includeUnused) {
            const stale = !this.unusedDatabases || Date.now() - this.unusedDatabases.at > 60000;
            if (options.forceUnused || stale) {
                const items = await this.metadata.listUnused().catch((): DatabaseSummary[] | undefined => undefined);
                if (items) this.unusedDatabases = {at: Date.now(), items};
            }
            for (const item of this.unusedDatabases?.items || []) {
                if (!known.has(item.avID)) summaries.push(item);
            }
        }
        return summaries;
    }

    /**
     * Databases the plugin depends on: the default one, the registered ones and every
     * database attached to a version group. They are referenced by page attributes,
     * not by a database block, so SiYuan considers them unused: they must never be deleted.
     */
    private async pluginDatabaseIDs(): Promise<Set<string>> {
        const ids = new Set(this.databases.keys());
        const defaultAvID = (await this.loadDatabaseLocation().catch((): undefined => undefined))?.avID;
        if (defaultAvID) ids.add(defaultAvID);
        const rows = await this.request<Array<{ial: string;}>>("/api/query/sql", {
            stmt: `SELECT ial FROM blocks WHERE type = 'd' AND ial LIKE '%${VERSION_ATTRS.database}="%' LIMIT 10000`,
        }).catch((): Array<{ial: string;}> => []);
        const pattern = new RegExp(`${VERSION_ATTRS.database}="([^"]+)"`);
        for (const row of rows) {
            const avID = pattern.exec(row.ial || "")?.[1];
            if (avID) ids.add(avID);
        }
        for (const attrs of this.attrsById.values()) {
            if (attrs[VERSION_ATTRS.database]) ids.add(attrs[VERSION_ATTRS.database]);
        }
        return ids;
    }

    /** Notebook that receives the page created for a database placed in no page. */
    private async notebookForDatabasePage(): Promise<string> {
        const defaultLocation = await this.loadDatabaseLocation().catch((): undefined => undefined);
        if (defaultLocation?.notebook) return defaultLocation.notebook;
        const {notebooks} = await this.request<{notebooks: Array<{id: string; closed: boolean;}>;}>("/api/notebook/lsNotebooks", {});
        const notebook = notebooks.find(item => !item.closed);
        if (!notebook) throw new Error(this.tr("noOpenNotebook"));
        return notebook.id;
    }

    private async deleteUnusedDatabase(summary: DatabaseSummary, name: string): Promise<void> {
        if ((await this.pluginDatabaseIDs()).has(summary.avID)) throw new Error(this.tr("databaseUsedByPlugin"));
        const confirmed = await new Promise<boolean>(resolve => {
            let settled = false;
            const dialog = new Dialog({
                title: this.tr("deleteDatabase"),
                width: "460px",
                destroyCallback: () => {
                    if (!settled) resolve(false);
                },
                content: `<div class="b3-dialog__content version-plugin-form">
                    <p>${escapeHtml(this.tr("deleteDatabaseConfirm")).replace("{name}", `<strong>${escapeHtml(name)}</strong>`)}</p>
                    <p class="version-plugin-description">${escapeHtml(this.tr("deleteDatabaseDetails"))}</p>
                </div>
                <div class="b3-dialog__action">
                    <button class="b3-button b3-button--cancel" data-cancel>${escapeHtml(this.tr("cancel"))}</button>
                    <div class="fn__space"></div>
                    <button class="b3-button b3-button--remove" data-confirm>${escapeHtml(this.tr("latexDelete"))}</button>
                </div>`,
            });
            dialog.element.querySelector("[data-cancel]")!.addEventListener("click", () => dialog.destroy());
            dialog.element.querySelector("[data-confirm]")!.addEventListener("click", () => {
                settled = true;
                resolve(true);
                dialog.destroy();
            });
        });
        if (!confirmed) return;
        await this.metadata.removeUnused(summary.avID);
        showMessage(this.tr("databaseDeleted"));
        this.refreshDatabaseExplorer();
    }

    /** Full refresh, including SiYuan's unused-databases scan. */
    private refreshDatabaseExplorer(): void {
        this.unusedDatabases = null;
        this.databaseExplorerSignature = "";
        this.scheduleDatabaseExplorerRender(0);
    }

    /** Build the dock skeleton once; later renders only replace the list. */
    private databaseExplorerList(panel: HTMLElement): HTMLElement {
        const existing = panel.querySelector<HTMLElement>(".version-plugin-database-list");
        if (existing) return existing;
        this.databaseExplorerSignature = "";
        panel.innerHTML = `<div class="block__icons">
                <div class="block__logo"><svg class="block__logoicon"><use xlink:href="#iconDatabase"></use></svg>${escapeHtml(this.tr("databaseExplorer"))}</div>
                <span class="fn__flex-1"></span>
                <span class="block__icon b3-tooltips b3-tooltips__sw" data-refresh aria-label="${escapeHtml(this.tr("refresh"))}"><svg><use xlink:href="#iconRefresh"></use></svg></span>
            </div>
            <div class="version-plugin-database-search"><input class="b3-text-field fn__block" data-filter placeholder="${escapeHtml(this.tr("searchDatabases"))}"></div>
            <ul class="b3-list b3-list--background fn__flex-1 version-plugin-database-list"></ul>`;
        panel.querySelector("[data-refresh]")!.addEventListener("click", () => this.refreshDatabaseExplorer());
        const filter = panel.querySelector<HTMLInputElement>("[data-filter]")!;
        filter.addEventListener("input", () => this.applyDatabaseFilter(panel));
        // Fallback for changes the kernel does not broadcast to this window.
        panel.addEventListener("pointerenter", () => {
            if (Date.now() - this.databaseExplorerRenderedAt > 3000) this.scheduleDatabaseExplorerRender(0);
        });
        return panel.querySelector<HTMLElement>(".version-plugin-database-list")!;
    }

    private applyDatabaseFilter(panel: HTMLElement): void {
        const query = (panel.querySelector<HTMLInputElement>("[data-filter]")?.value || "").trim().toLocaleLowerCase();
        panel.querySelectorAll<HTMLElement>(".version-plugin-database-item").forEach(row => {
            row.classList.toggle("fn__none", Boolean(query) && !(row.dataset.search || "").includes(query));
        });
    }

    private async renderDatabaseExplorer(): Promise<void> {
        const panel = this.databaseExplorerPanel;
        if (!panel) return;
        const list = this.databaseExplorerList(panel);
        const defaultAvID = (await this.loadDatabaseLocation().catch((): undefined => undefined))?.avID;
        const summaries = await this.listDatabases({includeUnused: true});
        const pluginIDs = await this.pluginDatabaseIDs();
        this.databaseExplorerRenderedAt = Date.now();
        if (this.databaseExplorerPanel !== panel) return;
        const entries = summaries.map(summary => {
            // A database the plugin uses is never offered for deletion, even without a page.
            const deletable = Boolean(summary.orphan) && !pluginIDs.has(summary.avID) && !this.readOnly;
            return {
                summary,
                deletable,
                name: databaseDisplayName(summary, this.tr("untitledDatabase")),
                badges: [
                    summary.avID === defaultAvID ? this.tr("defaultBadge") :
                        pluginIDs.has(summary.avID) ? this.tr("versionsBadge") : "",
                    summary.orphan && !summary.docID ? this.tr("noPageBadge") : "",
                ].filter(Boolean),
                rank: summary.avID === defaultAvID ? 0 : pluginIDs.has(summary.avID) ? 1 : summary.orphan ? 3 : 2,
            };
        }).sort((left, right) => left.rank - right.rank || left.name.localeCompare(right.name));
        // Rebuild only when something visible changed (keeps hover, focus and scroll).
        const signature = JSON.stringify(entries.map(entry => [entry.summary.avID, entry.name, entry.summary.hPath, entry.badges, entry.deletable]));
        if (signature === this.databaseExplorerSignature) return;
        this.databaseExplorerSignature = signature;
        list.innerHTML = "";
        if (!entries.length) {
            list.innerHTML = `<li class="b3-list--empty">${escapeHtml(this.tr("noDatabases"))}</li>`;
            return;
        }
        for (const {summary, name, badges, deletable} of entries) {
            const row = document.createElement("li");
            row.className = `b3-list-item version-plugin-database-item${summary.orphan ? " version-plugin-database-item--orphan" : ""}`;
            row.dataset.search = `${name} ${summary.hPath || ""}`.toLocaleLowerCase();
            row.title = summary.orphan ? this.tr("noPageHint") : "";
            row.innerHTML = `<svg class="b3-list-item__graphic"><use xlink:href="#iconDatabase"></use></svg>
                <span class="b3-list-item__text">${escapeHtml(name)}
                    ${summary.hPath ? `<span class="version-plugin-database-path">${escapeHtml(summary.hPath)}</span>` : ""}</span>
                ${badges.map(badge => `<span class="version-plugin-badge">${escapeHtml(badge)}</span>`).join("")}
                ${deletable ? `<span class="b3-list-item__action b3-tooltips b3-tooltips__w" data-delete aria-label="${escapeHtml(this.tr("deleteDatabase"))}"><svg><use xlink:href="#iconTrashcan"></use></svg></span>` : ""}`;
            row.addEventListener("click", () => {
                void (async () => {
                    const known = this.databases.get(summary.avID);
                    const location = known || {
                        avID: summary.avID,
                        // A database placed in no page gets one (hidden from the file tree) when opened.
                        notebook: summary.notebook || (summary.docID ? "" : await this.notebookForDatabasePage()),
                        path: `/${name}`,
                        docID: summary.docID,
                    };
                    await this.openDatabase(location);
                    if (summary.orphan) this.refreshDatabaseExplorer();
                })().catch(error => this.reportError(error));
            });
            row.querySelector("[data-delete]")?.addEventListener("click", event => {
                event.stopPropagation();
                void this.deleteUnusedDatabase(summary, name).catch(error => this.reportError(error));
            });
            list.append(row);
        }
        this.applyDatabaseFilter(panel);
    }

    private async resolveDatabaseLocation(avID: string): Promise<DatabaseLocation | undefined> {
        const escaped = avID.replace(/'/g, "''");
        await flushIndex((path, data) => this.request(path, data));
        const rows = await this.request<Array<{id: string; box: string;}>>("/api/query/sql", {
            stmt: `SELECT root_id AS id, box FROM blocks WHERE type = 'av' AND markdown LIKE '%data-av-id="${escaped}"%' LIMIT 1`,
        });
        const row = rows[0];
        if (!row?.id || !row.box) return undefined;
        return {avID, notebook: row.box, path: `/${this.tr("metadataDatabase")}`, docID: row.id};
    }

    private async migrateLegacyDocuments(): Promise<void> {
        // Keyset pagination also works when the kernel imposes a SQL result limit.
        let after = "";
        for (;;) {
            const rows = await this.request<Array<{id: string;}>>("/api/query/sql", {
                stmt: `SELECT id FROM blocks WHERE type = 'd' AND id > '${escapeSql(after)}' AND ial LIKE '%custom-version%' ORDER BY id LIMIT ${SCAN_BATCH_SIZE}`,
            });
            if (!rows.length) return;
            for (const row of rows) await this.getAttrs(row.id);
            after = rows[rows.length - 1].id;
        }
    }

    private async setAttrs(id: string, attrs: Record<string, string | null>): Promise<void> {
        const response = await fetchSyncPost("/api/attr/setBlockAttrs", {id, attrs});
        if (response.code !== 0) {
            throw new Error(response.msg || this.tr("requestFailed"));
        }
        const current = this.attrsById.get(id) || {};
        for (const key of Object.keys(attrs)) {
            const value = attrs[key];
            if (value === null) delete current[key];
            else current[key] = value;
        }
        this.attrsById.set(id, current);
    }

    private async setManyAttrs(blockAttrs: Array<{id: string; attrs: Record<string, string | null>;}>): Promise<void> {
        if (!blockAttrs.length) return;
        const response = await fetchSyncPost("/api/attr/batchSetBlockAttrs", {blockAttrs});
        if (response.code !== 0) {
            throw new Error(response.msg || this.tr("requestFailed"));
        }
        for (const {id, attrs} of blockAttrs) {
            const current = this.attrsById.get(id) || {};
            for (const key of Object.keys(attrs)) {
                const value = attrs[key];
                if (value === null) delete current[key];
                else current[key] = value;
            }
            this.attrsById.set(id, current);
        }
    }

    private async ensureDocument(protyle: IProtyle): Promise<VersionDocument | undefined> {
        return this.ensureVersionedDocument(this.docId(protyle));
    }

    private async ensureVersionedDocument(id: string): Promise<VersionDocument | undefined> {
        const pending = this.documentWrites.get(id);
        if (pending) return pending;
        const write = this.initializeDocument(id);
        this.documentWrites.set(id, write);
        try {
            return await write;
        } finally {
            this.documentWrites.delete(id);
        }
    }

    /** Read the version identity of a document. Never versions a document by itself. */
    private async initializeDocument(id: string): Promise<VersionDocument | undefined> {
        if (!id) return undefined;
        const attrs = await this.getAttrs(id);
        if (attrs[DATABASE_PAGE_ATTR] || !attrs[VERSION_ATTRS.family]) return undefined;
        return {
            id,
            name: attrs[VERSION_ATTRS.name] || this.tr("unnamedVersion"),
            active: attrs[VERSION_ATTRS.active] === "1",
            shared: parseAttributeValues(attrs[LEGACY_VERSION_ATTRS.shared]),
            local: parseAttributeValues(attrs[LEGACY_VERSION_ATTRS.local]),
        };
    }

    /** Start versioning a document under an explicit name (idempotent). */
    private async initializeVersioning(id: string, name: string): Promise<VersionFamily> {
        if (this.readOnly) throw new Error(this.tr("readOnly"));
        const attrs = await this.getAttrs(id);
        if (this.isDatabasePage(id)) throw new Error(this.tr("databasePageNotVersionable"));
        if (!attrs[VERSION_ATTRS.family]) {
            await this.setAttrs(id, {[VERSION_ATTRS.family]: id, [VERSION_ATTRS.name]: name, [VERSION_ATTRS.active]: "1"});
        } else if (attrs[VERSION_ATTRS.name] !== name) {
            const family = await this.familyForDocument(id);
            assertUniqueVersionName(name, family?.versions || [], id);
            await this.setAttrs(id, {[VERSION_ATTRS.name]: name});
        }
        await this.loadFamily(attrs[VERSION_ATTRS.family] || id, true);
        const family = await this.familyForDocument(id);
        if (!family) throw new Error(this.tr("versionFamilyMissing"));
        return family;
    }

    private async handleDocumentReady(id: string): Promise<void> {
        if (!id || !await this.waitForBlock(id)) return;
        const version = await this.ensureVersionedDocument(id);
        if (!version) return;
        const groupId = this.attrsById.get(id)?.[VERSION_ATTRS.family];
        if (groupId) await this.loadFamily(groupId);
        this.scannedIds.delete(id);
        this.scheduleFileTreeScan();
    }

    /**
     * Update caches for deleted documents without ungrouping the remaining versions,
     * and clean their metadata rows. Every known group is re-read, because deleting a
     * parent page also deletes versioned sub-pages that the event does not list.
     */
    private async handleRemovedDocuments(ids: string[]): Promise<void> {
        const before = new Map(this.families);
        // Attributes are read before anything is forgotten: they locate each metadata row.
        const snapshot = new Map(this.attrsById);
        for (const id of ids) {
            if (snapshot.get(id)?.[LATEX_ATTRS.page] && !this.readOnly) void this.latex.removeCache(id);
            this.attrsById.delete(id);
            this.scannedIds.delete(id);
            for (const location of this.databases.values()) {
                if (location.docID === id) this.databases.set(location.avID, {...location, docID: undefined});
            }
        }
        for (const [groupId, previous] of before) {
            const previousAttrs = previous.map(version => snapshot.get(version.id));
            const versions = await this.loadFamily(groupId, true).catch((): undefined => undefined);
            const alive = new Set((versions || []).map(version => version.id));
            const gone = previous.filter(version => !alive.has(version.id));
            if (!gone.length) continue;
            for (const version of gone) {
                if (snapshot.get(version.id)?.[LATEX_ATTRS.page] && !this.readOnly) void this.latex.removeCache(version.id);
                this.attrsById.delete(version.id);
                this.scannedIds.delete(version.id);
            }
            if (!versions) {
                this.families.delete(groupId);
                this.activeByFamily.delete(groupId);
            } else if (!this.readOnly && !versions.some(version => version.active)) {
                await this.persistActiveVersion(groupId, versions, this.activeByFamily.get(groupId) || versions[0].id);
            }
            const goneIDs = new Set(gone.map(version => version.id));
            await this.removeMetadataRows([...goneIDs].map(id => snapshot.get(id)), previousAttrs, [...goneIDs], !versions);
        }
        this.refreshHiddenRows();
        this.scheduleFileTreeScan();
        this.scheduleDatabaseExplorerRender();
    }

    private async queryFamilyIds(groupId: string): Promise<string[]> {
        const escapedId = escapeSql(groupId);
        const response = await fetchSyncPost("/api/query/sql", {
            stmt: `SELECT id FROM blocks WHERE type = 'd' AND (ial LIKE '%${VERSION_ATTRS.family}="${escapedId}"%' OR ial LIKE '%${LEGACY_VERSION_ATTRS.family}="${escapedId}"%')`,
        });
        if (response.code !== 0) {
            throw new Error(response.msg || this.tr("requestFailed"));
        }
        if (response.truncated) {
            throw new Error(this.tr("familyTooLarge"));
        }
        const ids: string[] = [];
        for (const row of response.data) {
            const id = row?.id;
            if (typeof id === "string") ids.push(id);
        }
        return [...new Set(ids)];
    }

    private async loadFamily(groupId: string, force = false): Promise<VersionDocument[]> {
        if (!force) {
            const cached = this.families.get(groupId);
            if (cached) return cached;
            const pending = this.pendingFamilies.get(groupId);
            if (pending) return pending;
        }

        const request = this.readFamily(groupId);
        this.pendingFamilies.set(groupId, request);
        try {
            return await request;
        } finally {
            if (this.pendingFamilies.get(groupId) === request) {
                this.pendingFamilies.delete(groupId);
            }
        }
    }

    /** Documents whose cached attributes (often just written by us) place them in the group. */
    private cachedFamilyIds(groupId: string): string[] {
        const ids: string[] = [];
        for (const [id, attrs] of this.attrsById) {
            if (attrs[VERSION_ATTRS.family] === groupId) ids.push(id);
        }
        return ids;
    }

    private async readFamily(groupId: string): Promise<VersionDocument[]> {
        // The SQL index lags behind attribute writes: flush it, merge the documents
        // we know about, and retry briefly before declaring the group missing.
        let ids: string[] = [];
        for (let attempt = 0; attempt < 5; attempt++) {
            await flushIndex((path, data) => this.request(path, data));
            ids = [...new Set([...await this.queryFamilyIds(groupId), ...this.cachedFamilyIds(groupId)])];
            if (ids.length) break;
            await sleep(300 * (attempt + 1));
        }
        if (!ids.length) {
            throw new Error(this.tr("versionFamilyMissing"));
        }

        const versions: VersionDocument[] = [];
        for (let index = 0; index < ids.length; index += SCAN_BATCH_SIZE) {
            const batch = ids.slice(index, index + SCAN_BATCH_SIZE);
            const response = await fetchSyncPost("/api/attr/batchGetBlockAttrs", {ids: batch});
            if (response.code !== 0) {
                throw new Error(response.msg || this.tr("requestFailed"));
            }
            for (const id of batch) {
                const raw = response.data[id];
                if (!raw) continue;
                const attrs = await this.acceptAttrs(id, raw);
                if (attrs[VERSION_ATTRS.family] !== groupId) continue;
                versions.push({
                    id,
                    name: attrs[VERSION_ATTRS.name] || this.tr("unnamedVersion"),
                    active: attrs[VERSION_ATTRS.active] === "1",
                    shared: parseAttributeValues(attrs[LEGACY_VERSION_ATTRS.shared]),
                    local: parseAttributeValues(attrs[LEGACY_VERSION_ATTRS.local]),
                });
            }
        }
        if (!versions.length) {
            throw new Error(this.tr("versionFamilyMissing"));
        }
        versions.sort((left, right) => left.name.localeCompare(right.name));
        this.families.set(groupId, versions);
        const active = versions.find(version => version.active) || versions[0];
        this.activeByFamily.set(groupId, active.id);
        return versions;
    }

    private async familyForDocument(
        id: string,
    ): Promise<{groupId: string; versions: VersionDocument[]; current: VersionDocument;} | undefined> {
        let attrs = this.attrsById.get(id);
        if (!attrs) attrs = await this.getAttrs(id);
        if (!attrs[VERSION_ATTRS.family]) return undefined;
        const groupId = attrs[VERSION_ATTRS.family];
        let versions = await this.loadFamily(groupId);
        let current = versions.find(version => version.id === id);
        if (!current) {
            // The cached family predates this document (e.g. a version just created).
            versions = await this.loadFamily(groupId, true);
            current = versions.find(version => version.id === id);
        }
        if (!current) throw new Error(this.tr("versionFamilyMissing"));
        return {groupId, versions, current};
    }

    private async activateDocument(protyle: IProtyle): Promise<void> {
        const version = await this.ensureDocument(protyle);
        if (!version || !this.alive) return;
        const familyId = this.attrsById.get(version.id)?.[VERSION_ATTRS.family] || "";
        if (familyId) {
            let family = await this.loadFamily(familyId);
            if (!family.some(item => item.id === version.id)) family = await this.loadFamily(familyId, true);
            this.activeByFamily.set(familyId, version.id);
            if (!this.readOnly) {
                await this.persistActiveVersion(familyId, family, version.id);
            }
        }
        this.updateTopBar();
        this.scheduleFileTreeScan();
    }

    private async persistActiveVersion(groupId: string, versions: VersionDocument[], activeId: string): Promise<void> {
        const previous = this.activeWrites.get(groupId) || Promise.resolve();
        const write = previous.catch((): void => undefined).then(async (): Promise<void> => {
            const currentVersions = this.families.get(groupId) || versions;
            if (currentVersions.every(version => version.active === (version.id === activeId))) return;
            await this.setManyAttrs(currentVersions.map(version => ({
                id: version.id,
                attrs: {[VERSION_ATTRS.active]: version.id === activeId ? "1" : null},
            })));
            this.families.set(
                groupId,
                currentVersions.map(version => ({...version, active: version.id === activeId})),
            );
        });
        this.activeWrites.set(groupId, write);
        try {
            await write;
        } finally {
            if (this.activeWrites.get(groupId) === write) this.activeWrites.delete(groupId);
        }
    }

    private updateTopBar() {
        this.addTopBar({
            id: TOP_BAR_ID,
            icon: "iconWiki",
            title: this.tr("versions"),
            position: "right",
            callback: event => {
                void this.openVersionMenu(event).catch(error => this.reportError(error));
            },
        });
    }

    private async openVersionMenu(event: MouseEvent): Promise<void> {
        const editor = getActiveEditor();
        const id = editor ? this.docId(editor.protyle) : "";
        if (!id) {
            showMessage(this.tr("openDocumentFirst"));
            return;
        }
        await this.openVersionMenuForDoc(id, event.clientX, event.clientY);
    }

    private async openVersionMenuForDoc(id: string, x: number, y: number): Promise<void> {
        const family = await this.familyForDocument(id);
        const menu = new Menu("documentVersions");
        if (!family) {
            if (this.isDatabasePage(id)) {
                showMessage(this.tr("databasePageNotVersionable"));
                return;
            }
            menu.addItem({
                icon: "iconAdd",
                label: this.tr("newVersion"),
                disabled: this.readOnly,
                click: () => { void this.startNewVersion(id).catch(error => this.reportError(error)); },
            });
        } else {
            menu.addItem({label: `${escapeHtml(this.tr("versionCount"))}: ${family.versions.length}`, disabled: true});
            for (const version of family.versions) {
                menu.addItem({
                    icon: version.id === id ? "iconCheck" : "iconDocumentVersions",
                    label: escapeHtml(version.name),
                    click: () => {
                        if (version.id !== id) openTab({app: this.app, doc: {id: version.id}});
                    },
                });
            }
            menu.addSeparator();
            menu.addItem({
                icon: "iconAdd",
                label: this.tr("newVersion"),
                click: () => this.openVersionNameDialog(id, family),
            });
            menu.addItem({
                icon: "iconMore",
                label: this.tr("versionAttributes"),
                click: () => { void this.openAttributesDialog(family).catch(error => this.reportError(error)); },
            });
        }
        menu.open({x, y});
    }

    /** Create a version of any document, initializing versioning first if needed. */
    private async startNewVersion(id: string): Promise<void> {
        if (this.readOnly) throw new Error(this.tr("readOnly"));
        if (!this.attrsById.has(id)) await this.getAttrs(id);
        if (this.isDatabasePage(id)) throw new Error(this.tr("databasePageNotVersionable"));
        this.openVersionNameDialog(id, await this.familyForDocument(id));
    }

    private async openAttributesForDoc(id: string): Promise<void> {
        const family = await this.familyForDocument(id);
        if (!family) throw new Error(this.tr("versionFamilyMissing"));
        await this.openAttributesDialog(family);
    }

    /** Name the new version; on first versioning, also name the current document. */
    private openVersionNameDialog(id: string, family: VersionFamily | undefined) {
        const existing = (family?.versions || []).map(version =>
            `<span class="version-plugin-chip${version.id === family?.current.id ? " version-plugin-chip--current" : ""}">${escapeHtml(version.name)}</span>`
        ).join("");
        const first = !family;
        const dialog = new Dialog({
            title: this.tr(first ? "startVersioning" : "newVersion"),
            width: "460px",
            content: `<div class="b3-dialog__content version-plugin-form">
                <p class="version-plugin-description">${first ? escapeHtml(this.tr("firstVersionDescription")) :
                    escapeHtml(this.tr("newVersionDescription")).replace("{source}", `<strong>${escapeHtml(family.current.name)}</strong>`)}</p>
                ${first ? `<label class="version-plugin-label" for="version-plugin-current">${escapeHtml(this.tr("currentVersionName"))}</label>
                <input id="version-plugin-current" class="b3-text-field fn__block" maxlength="64" placeholder="${escapeHtml(this.tr("currentVersionPlaceholder"))}">` : ""}
                <label class="version-plugin-label" for="version-plugin-name">${escapeHtml(this.tr(first ? "newVersionName" : "versionName"))}</label>
                <input id="version-plugin-name" class="b3-text-field fn__block" maxlength="64" placeholder="${escapeHtml(this.tr("versionNamePlaceholder"))}">
                ${first ? "" : `<div class="version-plugin-label version-plugin-label--muted">${escapeHtml(this.tr("existingVersions"))}</div>
                <div class="version-plugin-chips">${existing}</div>`}
                <p class="version-plugin-error" role="alert"></p>
            </div>
            <div class="b3-dialog__action">
                <button class="b3-button b3-button--cancel" data-version-action="cancel">${escapeHtml(this.tr("cancel"))}</button>
                <div class="fn__space"></div>
                <button class="b3-button b3-button--text" data-version-action="save">${escapeHtml(this.tr("create"))}</button>
            </div>`,
        });
        const currentInput = dialog.element.querySelector<HTMLInputElement>("#version-plugin-current");
        const input = dialog.element.querySelector<HTMLInputElement>("#version-plugin-name");
        const errorElement = dialog.element.querySelector<HTMLElement>(".version-plugin-error");
        const saveButton = dialog.element.querySelector<HTMLButtonElement>('[data-version-action="save"]');
        const cancelButton = dialog.element.querySelector<HTMLButtonElement>('[data-version-action="cancel"]');
        if (!input || !errorElement || !saveButton || !cancelButton) {
            dialog.destroy();
            throw new Error(this.tr("dialogUnavailable"));
        }
        input.value = "";
        const submit = async () => {
            saveButton.disabled = true;
            saveButton.textContent = this.tr("creating");
            errorElement.textContent = "";
            try {
                const name = normalizeVersionName(input.value);
                let target = family;
                if (!target) {
                    const currentName = normalizeVersionName(currentInput?.value || "");
                    if (currentName.toLocaleLowerCase() === name.toLocaleLowerCase()) throw new Error("duplicate_version_name");
                    target = await this.initializeVersioning(id, currentName);
                }
                assertUniqueVersionName(name, target.versions);
                await this.createVersion(target, name);
                dialog.destroy();
            } catch (error) {
                errorElement.textContent = this.localizeError(error);
                saveButton.disabled = false;
                saveButton.textContent = this.tr("create");
            }
        };
        saveButton.addEventListener("click", () => void submit());
        cancelButton.addEventListener("click", () => dialog.destroy());
        dialog.bindInput(input, () => void submit());
        if (currentInput) {
            currentInput.addEventListener("keydown", event => {
                if (event.key === "Enter" && !event.isComposing) {
                    event.preventDefault();
                    input.focus();
                }
            });
            currentInput.focus();
        } else {
            input.focus();
        }
    }

    private async createVersion(
        family: VersionFamily,
        name: string,
    ): Promise<void> {
        if (this.readOnly) throw new Error(this.tr("readOnly"));
        let lastError: unknown;
        for (let attempt = 0; attempt < 5; attempt++) {
            try {
                await this.createVersionOnce(family, name);
                return;
            } catch (error) {
                lastError = error;
                const message = errorText(error);
                if (message !== this.tr("activeDocumentChanged") &&
                    message !== this.tr("versionFamilyMissing")) {
                    throw error;
                }
                if (attempt < 4) {
                    await new Promise<void>(resolve => setTimeout(resolve, 400 * (attempt + 1)));
                }
            }
        }
        throw lastError;
    }

    private async createVersionOnce(
        family: VersionFamily,
        name: string,
    ): Promise<void> {
        const freshVersions = await this.loadFamily(family.groupId, true);
        assertUniqueVersionName(name, freshVersions);
        const current = freshVersions.find(version => version.id === family.current.id);
        if (!current) throw new Error(this.tr("versionFamilyMissing"));
        family = {...family, versions: freshVersions, current};
        const {location, database, groupRow, avID} = await this.prepareMetadata(family);
        const sourceAttrs = await this.getAttrs(family.current.id);
        const overrides = parseOverrides(sourceAttrs[VERSION_ATTRS.overrides]);
        await this.waitForDocumentSaved(family.current.id);
        await this.flushLatexEditors(family.current.id);
        const response = await fetchSyncPost("/api/filetree/duplicateDoc", {id: family.current.id});
        if (response.code !== 0) {
            throw new Error(response.msg || this.tr("requestFailed"));
        }
        const id = response.data.id;
        if (!await this.waitForBlock(id)) throw new Error(this.tr("documentNotReady"));
        // Name the copy before metadata writes: a failed copy must not leave two
        // documents with the source name or mark both versions active.
        await this.setAttrs(id, {
            [VERSION_ATTRS.family]: family.groupId,
            [VERSION_ATTRS.name]: name,
            [VERSION_ATTRS.active]: null,
            [VERSION_ATTRS.row]: groupRow,
            [VERSION_ATTRS.overrides]: "[]",
            [VERSION_ATTRS.database]: avID,
            [LEGACY_VERSION_ATTRS.shared]: null,
            [LEGACY_VERSION_ATTRS.local]: null,
        });
        const updates: Array<{id: string; attrs: Record<string, string | null>;}> = [];
        for (const version of family.versions) {
            updates.push({
                id: version.id,
                attrs: {[VERSION_ATTRS.active]: null},
            });
        }
        updates.push({
            id,
            attrs: {
                [VERSION_ATTRS.family]: family.groupId,
                [VERSION_ATTRS.name]: name,
                [VERSION_ATTRS.active]: "1",
                [VERSION_ATTRS.row]: groupRow,
                [VERSION_ATTRS.overrides]: JSON.stringify(overrides),
                [LEGACY_VERSION_ATTRS.shared]: null,
                [LEGACY_VERSION_ATTRS.local]: null,
            },
        });
        await this.metadata.ensureRow(location, database, id, name);
        for (const fieldID of overrides) {
            const value = metadataValue(database, fieldID, family.current.id);
            if (!value) continue;
            const payload = {...value};
            for (const key of ["id", "blockID", "keyID", "createdAt", "updatedAt"]) delete payload[key];
            await this.metadata.write(location.avID, id, fieldID, payload);
        }
        await this.setManyAttrs(updates);
        this.activeByFamily.set(family.groupId, id);
        this.scannedIds.delete(id);
        // Reload now (with the new document) instead of leaving the cache empty: a
        // file-tree scan racing the SQL index would otherwise cache the group without it.
        await this.loadFamily(family.groupId, true);
        this.activeByFamily.set(family.groupId, id);
        const reloadResponse = await fetchSyncPost("/api/ui/reloadFiletree");
        if (reloadResponse.code !== 0) {
            throw new Error(reloadResponse.msg || this.tr("requestFailed"));
        }
        // Rescan the file tree immediately so the new version is grouped without
        // appearing as an ungrouped page first.
        this.scheduleFileTreeScan();
        // The version exists at this point: an opening failure must not make the
        // dialog report an error (and invite a retry that would duplicate it).
        void this.openDocument(id).catch(error => this.reportError(error));
    }

    /** Replace the native "Delete" item of the open menu with a version picker. */
    private interceptDelete(id: string): void {
        if (this.readOnly) return;
        const groupId = this.attrsById.get(id)?.[VERSION_ATTRS.family];
        const versions = groupId ? this.families.get(groupId) : undefined;
        if (!versions || versions.length < 2) return;
        const replace = (): boolean => {
            const menuElement = document.getElementById("commonMenu");
            if (!menuElement) return false;
            const label = (window.siyuan.languages as Record<string, string>).delete;
            const item = menuElement.querySelector<HTMLElement>('.b3-menu__item[data-id="delete"]') ||
                Array.from(menuElement.querySelectorAll<HTMLElement>(":scope > .b3-menu__items > .b3-menu__item"))
                    .find(element => element.querySelector(".b3-menu__label")?.textContent?.trim() === label);
            if (!item) return false;
            const clone = item.cloneNode(true) as HTMLElement;
            item.replaceWith(clone);
            clone.addEventListener("click", event => {
                event.preventDefault();
                event.stopPropagation();
                (window.siyuan as unknown as {menus?: {menu?: {remove(): void;};};}).menus?.menu?.remove();
                void this.openDeleteDialog(id).catch(error => this.reportError(error));
            });
            return true;
        };
        if (!replace()) setTimeout(replace, 0);
    }

    private async openDeleteDialog(id: string): Promise<void> {
        const family = await this.familyForDocument(id);
        if (!family) return;
        const dialog = new Dialog({
            title: this.tr("deleteVersions"),
            width: "460px",
            content: `<div class="b3-dialog__content version-plugin-form">
                <p class="version-plugin-description">${escapeHtml(this.tr("deleteVersionsDescription"))}</p>
                <label class="version-plugin-check version-plugin-check--all">
                    <input type="checkbox" class="b3-switch" data-all> ${escapeHtml(this.tr("selectAll"))}
                </label>
                <div class="version-plugin-checklist">${family.versions.map(version => `
                    <label class="version-plugin-check">
                        <input type="checkbox" class="b3-checkbox" value="${escapeHtml(version.id)}"${version.id === id ? " checked" : ""}>
                        <span class="fn__flex-1">${escapeHtml(version.name)}</span>
                        ${version.id === id ? `<span class="version-plugin-badge version-plugin-badge--current">${escapeHtml(this.tr("currentBadge"))}</span>` : ""}
                    </label>`).join("")}
                </div>
                <p class="version-plugin-error" role="alert"></p>
            </div>
            <div class="b3-dialog__action">
                <button class="b3-button b3-button--cancel" data-cancel>${escapeHtml(this.tr("cancel"))}</button>
                <div class="fn__space"></div>
                <button class="b3-button b3-button--remove" data-delete></button>
            </div>`,
        });
        const element = dialog.element;
        const boxes = Array.from(element.querySelectorAll<HTMLInputElement>(".version-plugin-checklist input"));
        const all = element.querySelector<HTMLInputElement>("[data-all]")!;
        const button = element.querySelector<HTMLButtonElement>("[data-delete]")!;
        const errorElement = element.querySelector<HTMLElement>(".version-plugin-error")!;
        const update = () => {
            const count = boxes.filter(box => box.checked).length;
            all.checked = count === boxes.length;
            button.textContent = this.tr("deleteSelected").replace("{count}", String(count));
            button.disabled = count === 0;
        };
        all.addEventListener("change", () => {
            for (const box of boxes) box.checked = all.checked;
            update();
        });
        for (const box of boxes) box.addEventListener("change", update);
        update();
        element.querySelector("[data-cancel]")!.addEventListener("click", () => dialog.destroy());
        button.addEventListener("click", async () => {
            button.disabled = true;
            errorElement.textContent = "";
            try {
                await this.deleteVersions(family.groupId, boxes.filter(box => box.checked).map(box => box.value));
                dialog.destroy();
            } catch (error) {
                errorElement.textContent = this.localizeError(error);
                update();
            }
        });
    }

    /** Delete versions while keeping the surviving ones grouped in the file tree. */
    private async deleteVersions(groupId: string, ids: string[]): Promise<void> {
        if (this.readOnly) throw new Error(this.tr("readOnly"));
        if (!ids.length) return;
        const versions = await this.loadFamily(groupId, true);
        const removed = new Set(ids);
        const remaining = versions.filter(version => !removed.has(version.id));
        const removedAttrs = new Map(ids.map(id => [id, this.attrsById.get(id)]));
        const familyAttrs = versions.map(version => this.attrsById.get(version.id));
        // Choose the surviving active version before deleting, so the tree switches
        // directly to it instead of showing every version for a moment.
        if (remaining.length) {
            const previous = this.activeByFamily.get(groupId);
            const active = remaining.find(version => version.id === previous) ||
                remaining.find(version => version.active) || remaining[0];
            this.families.set(groupId, remaining);
            this.activeByFamily.set(groupId, active.id);
            this.refreshHiddenRows();
            await this.persistActiveVersion(groupId, remaining, active.id);
        } else {
            // Forget the group first so the kernel's removal event does not process it again.
            this.families.delete(groupId);
            this.activeByFamily.delete(groupId);
        }
        for (const id of ids) {
            await this.request("/api/filetree/removeDocByID", {id});
            this.attrsById.delete(id);
            this.scannedIds.delete(id);
        }
        await this.removeMetadataRows(ids.map(id => removedAttrs.get(id)), familyAttrs, ids, !remaining.length);
        this.refreshHiddenRows();
        this.scheduleFileTreeScan();
    }

    /**
     * Remove the metadata rows of deleted versions from their group's database, and
     * the group row once the group is empty. Only rows actually present are removed.
     */
    private async removeMetadataRows(
        removedAttrs: Array<AttributeMap | undefined>,
        familyAttrs: Array<AttributeMap | undefined>,
        removedIDs: string[],
        groupEmpty: boolean,
    ): Promise<void> {
        if (this.readOnly || !removedIDs.length) return;
        try {
            const all = [...removedAttrs, ...familyAttrs];
            const avID = all.find(attrs => attrs?.[VERSION_ATTRS.database])?.[VERSION_ATTRS.database] ||
                (await this.loadDatabaseLocation().catch((): undefined => undefined))?.avID;
            if (!avID) return;
            const rowIDs = new Set(removedIDs);
            const groupRow = all.find(attrs => attrs?.[VERSION_ATTRS.row])?.[VERSION_ATTRS.row];
            if (groupEmpty && groupRow) rowIDs.add(groupRow);
            const database = await this.metadata.read(avID);
            const present = new Set((database.keyValues.find(item => item.key.type === "block")?.values || [])
                .map(value => value.blockID));
            const srcIDs = [...rowIDs].filter(id => present.has(id));
            if (srcIDs.length) await this.request("/api/av/removeAttributeViewBlocks", {avID, srcIDs});
        } catch (error) {
            // The documents are already deleted: report, but do not fail the deletion.
            this.reportError(error);
        }
    }

    private async waitForDocumentSaved(id: string): Promise<void> {
        const editor = getActiveEditor();
        if (editor && this.docId(editor.protyle) === id) {
            const protyle = editor.protyle;
            const deadline = Date.now() + 5000;
            while (protyle.updated && Date.now() < deadline) {
                await new Promise<void>(resolve => setTimeout(resolve, 100));
            }
            if (protyle.updated) {
                throw new Error(this.tr("documentSavePending"));
            }
        } else {
            // L'éditeur actif peut différer pendant l'ouverture du menu de version;
            // on laisse un court délai à SiYuan pour terminer la sauvegarde.
            await new Promise<void>(resolve => setTimeout(resolve, 300));
        }
    }

    private async prepareMetadata(family: VersionFamily): Promise<{location: DatabaseLocation; database: MetadataDatabase; groupRow: string; avID: string;}> {
        const currentAttrs = await this.getAttrs(family.current.id);
        let avID = currentAttrs[VERSION_ATTRS.database];
        let location: DatabaseLocation;
        if (avID) {
            location = await this.locationForAvID(avID);
        } else {
            location = this.readOnly ? await this.loadDatabaseLocation() :
                await this.ensureMetadataDatabase(family.current.id);
            if (!location) throw new Error(this.tr("metadataUnavailable"));
            avID = location.avID;
            if (currentAttrs[VERSION_ATTRS.database] !== avID && !this.readOnly) {
                await this.setAttrs(family.current.id, {[VERSION_ATTRS.database]: avID});
            }
        }
        let database = await this.metadata.read(avID);
        const attrs = await this.getAttrs(family.current.id);
        let groupRow = attrs[VERSION_ATTRS.row];
        if (!groupRow && !this.readOnly) {
            for (const version of family.versions) {
                const existing = await this.getAttrs(version.id);
                if (existing[VERSION_ATTRS.row]) {
                    groupRow = existing[VERSION_ATTRS.row];
                    break;
                }
            }
            if (!groupRow) groupRow = this.newID();
            await this.setManyAttrs(family.versions.map(version => ({id: version.id, attrs: {[VERSION_ATTRS.row]: groupRow}})));
        }
        if (!groupRow) throw new Error(this.tr("metadataUnavailable"));
        if (!this.readOnly) {
            await this.metadata.ensureRow(location, database, groupRow, `${this.tr("sharedAttributes")} · ${family.groupId}`);
            await this.metadata.ensureRow(location, database, family.current.id, `${family.current.name}`);
            database = await this.migrateMetadata(location, await this.metadata.read(avID), groupRow, family.versions);
        }
        if (location.notebook) this.registerDatabase(location);
        return {location, database, groupRow, avID};
    }

    private async locationForAvID(avID: string): Promise<DatabaseLocation> {
        const known = this.databases.get(avID);
        if (known) return known;
        const defaultLocation = await this.loadDatabaseLocation();
        if (defaultLocation?.avID === avID) return defaultLocation;
        return await this.resolveDatabaseLocation(avID) || {avID, notebook: "", path: ""};
    }

    private async migrateMetadata(
        location: DatabaseLocation, database: MetadataDatabase, groupRow: string, versions: VersionDocument[],
    ): Promise<MetadataDatabase> {
        const legacy = versions.filter(version => Object.keys(version.shared).length || Object.keys(version.local).length);
        if (!legacy.length) return this.metadata.read(location.avID);
        const shared: Record<string, string> = {};
        for (const version of legacy) {
            for (const key of Object.keys(version.shared)) {
                if (!Object.prototype.hasOwnProperty.call(shared, key)) shared[key] = version.shared[key];
            }
        }
        const names = new Set(legacy.flatMap(version => [...Object.keys(version.shared), ...Object.keys(version.local)]));
        for (const name of names) {
            if (database.keyValues.some(item => item.key.name === name)) continue;
            await this.request("/api/av/addAttributeViewKey", {
                avID: location.avID, keyID: this.newID(), keyName: name, keyType: "text", keyIcon: "", previousKeyID: "",
            });
        }
        database = await this.metadata.read(location.avID);
        for (const name of names) {
            const matches = database.keyValues.filter(item => item.key.name === name && item.key.type !== "block");
            if (matches.length !== 1 || matches[0].key.type !== "text") throw new Error(this.tr("legacyPropertyConflict"));
            const field = matches[0].key;
            if (Object.prototype.hasOwnProperty.call(shared, name) && !metadataValue(database, field.id, groupRow)) {
                await this.metadata.write(location.avID, groupRow, field.id, {type: "text", text: {content: shared[name]}});
            }
        }
        database = await this.metadata.read(location.avID);
        for (const version of legacy) {
            await this.metadata.ensureRow(location, database, version.id, version.name);
            const local = {...version.local};
            for (const [key, value] of Object.entries(version.shared)) {
                const field = database.keyValues.find(item => item.key.name === key && item.key.type === "text")!.key;
                const groupValue = metadataValue(database, field.id, groupRow)?.text?.content;
                if (value !== groupValue && !Object.prototype.hasOwnProperty.call(local, key)) local[key] = value;
            }
            const attrs = await this.getAttrs(version.id);
            const overrides = new Set(parseOverrides(attrs[VERSION_ATTRS.overrides]));
            for (const [name, content] of Object.entries(local)) {
                const field = database.keyValues.find(item => item.key.name === name && item.key.type === "text")!.key;
                if (!overrides.has(field.id)) {
                    await this.metadata.write(location.avID, version.id, field.id, {type: "text", text: {content}});
                    overrides.add(field.id);
                }
            }
            // Clear legacy data only after every value for this document has been persisted.
            await this.setAttrs(version.id, {
                [VERSION_ATTRS.overrides]: JSON.stringify([...overrides]),
                [LEGACY_VERSION_ATTRS.shared]: null,
                [LEGACY_VERSION_ATTRS.local]: null,
            });
        }
        this.families.delete(this.attrsById.get(versions[0].id)?.[VERSION_ATTRS.family] || "");
        return this.metadata.read(location.avID);
    }

    private async openAttributesDialog(
        family: VersionFamily,
    ): Promise<void> {
        const versions = await this.loadFamily(family.groupId, true);
        const current = versions.find(version => version.id === family.current.id);
        if (!current) throw new Error(this.tr("versionFamilyMissing"));
        family = {...family, versions, current};
        const {location, database, groupRow, avID} = await this.prepareMetadata(family);
        const overrides = parseOverrides((await this.getAttrs(current.id))[VERSION_ATTRS.overrides]);
        const defaultLocation = await this.loadDatabaseLocation();
        if (defaultLocation) this.registerDatabase(defaultLocation);
        openMetadataPanel({
            current, database, groupRow, avID, location, overrides, readOnly: this.readOnly,
            versions, defaultAvID: defaultLocation?.avID,
            listDatabases: () => this.listDatabases(),
            tr: key => this.tr(key), errorText: error => this.localizeError(error),
            openDatabase: () => this.openDatabase(location),
            saveDatabase: async (choice) => {
                if (this.readOnly) throw new Error(this.tr("readOnly"));
                const resolvedAvID = choice.kind === "custom" ? choice.avID : defaultLocation?.avID;
                if (!resolvedAvID) throw new Error(this.tr("metadataUnavailable"));
                let resolvedLocation = this.databases.get(resolvedAvID);
                if (!resolvedLocation && choice.kind === "custom") {
                    resolvedLocation = await this.resolveDatabaseLocation(resolvedAvID);
                }
                if (resolvedLocation) this.registerDatabase(resolvedLocation);
                await this.setManyAttrs(family.versions.map(version => ({
                    id: version.id,
                    attrs: {[VERSION_ATTRS.database]: resolvedAvID},
                })));
                this.families.delete(family.groupId);
                await this.loadFamily(family.groupId);
                this.scheduleFileTreeScan();
            },
            save: async (value, edits, nextOverrides) => {
                if (this.readOnly) throw new Error(this.tr("readOnly"));
                const name = normalizeVersionName(value);
                const freshFamily = await this.loadFamily(family.groupId, true);
                assertUniqueVersionName(name, freshFamily, current.id);
                const freshAttrs = await this.getAttrs(current.id);
                if (freshAttrs[VERSION_ATTRS.name] !== current.name ||
                    JSON.stringify(parseOverrides(freshAttrs[VERSION_ATTRS.overrides])) !== JSON.stringify(overrides)) {
                    throw new Error(this.tr("metadataChanged"));
                }
                const fresh = await this.metadata.read(location.avID);
                for (const edit of edits) {
                    const field = fresh.keyValues.find(item => item.key.id === edit.field.id)?.key;
                    if (!field || field.type !== edit.field.type ||
                        JSON.stringify(metadataValue(fresh, field.id, edit.rowID)) !== JSON.stringify(edit.previous)) {
                        throw new Error(this.tr("metadataChanged"));
                    }
                }
                for (const edit of edits) await this.metadata.write(location.avID, edit.rowID, edit.field.id, edit.value);
                await this.setAttrs(current.id, {
                    [VERSION_ATTRS.name]: name,
                    [VERSION_ATTRS.overrides]: JSON.stringify(nextOverrides),
                });
                this.families.delete(family.groupId);
                await this.loadFamily(family.groupId);
                this.scheduleFileTreeScan();
            },
        });
    }

    private localizeError(error: unknown): string {
        const message = errorText(error);
        const translated = this.i18n[message];
        if (typeof translated === "string") return translated;
        // "key:detail" errors carry a value (asset path, HTTP status…).
        const separator = message.indexOf(":");
        const prefix = separator > 0 ? this.i18n[message.slice(0, separator)] : undefined;
        return typeof prefix === "string" ? `${prefix} (${message.slice(separator + 1)})` : message;
    }

    /* ------------------------------------------------------------ LaTeX pages */

    private async loadLatexSettings(): Promise<void> {
        const stored: unknown = await this.loadData("latex.json").catch((): undefined => undefined);
        if (isRecord(stored)) {
            this.latexSettings = {
                url: typeof stored.url === "string" ? stored.url : "",
                token: typeof stored.token === "string" ? stored.token : "",
            };
        }
    }

    private setupLatexSettings(): void {
        const url = document.createElement("input");
        url.className = "b3-text-field fn__block";
        url.placeholder = "http://latex:8080";
        const token = document.createElement("input");
        token.className = "b3-text-field fn__block";
        token.type = "password";
        token.autocomplete = "off";
        const test = document.createElement("button");
        test.className = "b3-button b3-button--outline fn__size200";
        test.textContent = this.tr("latexTestConnection");
        test.addEventListener("click", () => {
            const previous = this.latexSettings;
            this.latexSettings = {url: url.value.trim(), token: token.value.trim()};
            test.disabled = true;
            void this.latex.compile({
                engine: "pdflatex", entries: [],
                source: "\\documentclass{article}\\begin{document}ok\\end{document}\n",
            }).then(result => {
                showMessage(this.tr(result.ok ? "latexConnectionOk" : "latexConnectionCompileFailed"));
            }, error => this.reportError(error)).finally(() => {
                this.latexSettings = previous;
                test.disabled = false;
            });
        });
        this.setting = new Setting({
            confirmCallback: () => {
                this.latexSettings = {url: url.value.trim(), token: token.value.trim()};
                void this.saveData("latex.json", this.latexSettings).catch(error => this.reportError(error));
            },
        });
        this.setting.addItem({
            title: this.tr("latexServiceUrl"), description: this.tr("latexServiceUrlDescription"),
            direction: "row",
            createActionElement: () => {
                url.value = this.latexSettings.url;
                return url;
            },
        });
        this.setting.addItem({
            title: this.tr("latexServiceToken"), description: this.tr("latexServiceTokenDescription"),
            direction: "row",
            createActionElement: () => {
                token.value = this.latexSettings.token;
                return token;
            },
        });
        this.setting.addItem({title: this.tr("latexTestConnection"), description: this.tr("latexTestDescription"), actionElement: test});
        const download = document.createElement("button");
        download.className = "b3-button b3-button--outline fn__size200";
        download.textContent = this.tr("latexDownloadCompose");
        download.addEventListener("click", () => {
            void fetch(`/plugins/${this.name}/wiki-latex.yml`).then(async response => {
                if (!response.ok) throw new Error(this.tr("requestFailed"));
                const link = document.createElement("a");
                link.href = URL.createObjectURL(await response.blob());
                link.download = "wiki-latex.yml";
                link.click();
                setTimeout(() => URL.revokeObjectURL(link.href), 10000);
            }).catch(error => this.reportError(error));
        });
        this.setting.addItem({title: this.tr("latexServiceSetup"), description: this.tr("latexServiceSetupDescription"), actionElement: download});
    }

    /** Create a "PDF (LaTeX)" page in a notebook, or under a page. */
    private async createLatexPage(notebook: string, parentID: string): Promise<void> {
        const dialog = new Dialog({
            title: this.tr("latexNewPage"),
            width: "420px",
            content: `<div class="b3-dialog__content version-plugin-form">
                <p class="version-plugin-description">${escapeHtml(this.tr("latexNewPageDescription"))}</p>
                <label class="version-plugin-label" for="wiki-latex-title">${escapeHtml(this.tr("latexPageTitle"))}</label>
                <input id="wiki-latex-title" class="b3-text-field fn__block" maxlength="120">
                <p class="version-plugin-error" role="alert"></p>
            </div>
            <div class="b3-dialog__action">
                <button class="b3-button b3-button--cancel" data-cancel>${escapeHtml(this.tr("cancel"))}</button>
                <div class="fn__space"></div>
                <button class="b3-button b3-button--text" data-confirm>${escapeHtml(this.tr("create"))}</button>
            </div>`,
        });
        const input = dialog.element.querySelector<HTMLInputElement>("input")!;
        const errorElement = dialog.element.querySelector<HTMLElement>(".version-plugin-error")!;
        const confirm = dialog.element.querySelector<HTMLButtonElement>("[data-confirm]")!;
        const submit = async () => {
            const title = input.value.trim().replace(/\//g, "-");
            if (!title) {
                errorElement.textContent = this.tr("latexTitleRequired");
                return;
            }
            confirm.disabled = true;
            try {
                const parentPath = parentID ? await this.request<string>("/api/filetree/getHPathByID", {id: parentID}) : "";
                const source = DEFAULT_SOURCE.replace("\\title{Untitled}", `\\title{${title.replace(/[\\{}]/g, "")}}`);
                const id = await this.request<string>("/api/filetree/createDocWithMd", {
                    notebook, path: `${parentPath}/${title}`, markdown: fenceSource(source),
                });
                if (!await this.waitForBlock(id)) throw new Error(this.tr("documentNotReady"));
                await this.setAttrs(id, {[LATEX_ATTRS.page]: "1", [LATEX_ATTRS.engine]: "pdflatex"});
                dialog.destroy();
                await this.openDocument(id);
            } catch (error) {
                errorElement.textContent = this.localizeError(error);
                confirm.disabled = false;
            }
        };
        confirm.addEventListener("click", () => void submit());
        dialog.element.querySelector("[data-cancel]")!.addEventListener("click", () => dialog.destroy());
        dialog.bindInput(input, () => void submit());
        input.focus();
    }

    /** Mount (or unmount) the LaTeX editor of the document shown by a protyle. */
    private async syncLatexEditor(protyle: IProtyle): Promise<void> {
        const element = protyle.element;
        // Nested editors (the document title, embeds, popovers) belong to their host page.
        if (!element || element.parentElement?.closest(".protyle")) return;
        const docID = this.docId(protyle);
        const mounted = this.latexEditors.get(element);
        if (mounted?.docID === docID) return;
        if (mounted) this.unmountLatexEditor(element);
        if (!docID) return;
        const attrs = this.attrsById.get(docID) || await this.getAttrs(docID);
        if (!attrs[LATEX_ATTRS.page] || this.isDatabasePage(docID) || this.latexEditors.has(element)) return;
        const content = protyle.contentElement;
        if (!content) return;
        element.classList.add("wiki-latex-host");
        // A click on the bare content area makes SiYuan append an empty paragraph to
        // the (hidden) document: the page must keep its single block.
        const guard = (event: MouseEvent) => {
            if (event.target === content || event.target === protyle.wysiwyg?.element) event.stopImmediatePropagation();
        };
        content.addEventListener("click", guard, true);
        const editor = new LatexEditor({
            docID,
            title: () => protyle.title?.editElement?.textContent || "",
            host: content,
            api: this.latex,
            readOnly: this.readOnly,
            workerSrc: `/plugins/${this.name}/pdf.worker.min.mjs`,
            tr: key => this.tr(key),
            errorText: error => this.localizeError(error),
            openSettings: () => this.openSetting(),
            configured: () => Boolean(this.latexSettings.url),
        });
        this.latexEditors.set(element, {docID, editor, release: () => content.removeEventListener("click", guard, true)});
        await editor.load().catch(error => {
            this.unmountLatexEditor(element);
            throw error;
        });
    }

    private unmountLatexEditor(element: HTMLElement): void {
        const mounted = this.latexEditors.get(element);
        if (!mounted) return;
        mounted.editor.destroy();
        mounted.release();
        this.latexEditors.delete(element);
        element.classList.remove("wiki-latex-host");
    }

    private async flushLatexEditors(docID: string): Promise<void> {
        for (const {docID: id, editor} of this.latexEditors.values()) {
            if (id === docID) await editor.flush();
        }
    }

    /** Another tab or device edited a mounted page's block. */
    private refreshLatexEditors(data: unknown): void {
        const touched = new Set<string>();
        for (const transaction of Array.isArray(data) ? data : []) {
            const operations = isRecord(transaction) && Array.isArray(transaction.doOperations) ? transaction.doOperations : [];
            for (const operation of operations) {
                if (isRecord(operation) && typeof operation.id === "string") touched.add(operation.id);
            }
        }
        if (!touched.size) return;
        for (const {editor} of this.latexEditors.values()) void editor.refreshFromBlock();
    }

    private reportError(error: unknown) {
        if (!this.alive) return;
        showMessage(`${this.tr("error")}: ${this.localizeError(error)}`);
    }

    private scheduleFileTreeScan() {
        if (!this.alive || this.scanScheduled) return;
        this.scanScheduled = true;
        requestAnimationFrame(() => {
            this.scanScheduled = false;
            void this.scanFileTree().catch(error => this.reportError(error));
        });
    }

    private async scanFileTree(): Promise<void> {
        const rows = Array.from(document.querySelectorAll<HTMLElement>(
            ".file-tree__row[data-type='navigation-file'][data-node-id]",
        ));
        const unknownIds = [
            ...new Set(
                rows
                    .map(row => row.dataset.nodeId)
                    .filter((id): id is string => Boolean(id && !this.scannedIds.has(id))),
            ),
        ];

        for (let index = 0; index < unknownIds.length; index += SCAN_BATCH_SIZE) {
            const ids = unknownIds.slice(index, index + SCAN_BATCH_SIZE);
            const response = await fetchSyncPost("/api/attr/batchGetBlockAttrs", {ids});
            if (response.code !== 0) {
                throw new Error(response.msg || this.tr("requestFailed"));
            }
            const loads: Promise<VersionDocument[]>[] = [];
            for (const id of ids) {
                this.scannedIds.add(id);
                const raw = response.data[id];
                if (!raw) continue;
                const attrs = await this.acceptAttrs(id, raw);
                const groupId = attrs[VERSION_ATTRS.family];
                if (groupId && !this.families.has(groupId)) {
                    loads.push(this.loadFamily(groupId));
                }
            }
            await Promise.all(loads);
        }
        this.decorateRows(rows);
    }

    /** Rows to hide: database pages and every version that is not the active one. */
    private hiddenRowIds(): string[] {
        const hidden = new Set<string>();
        for (const location of this.databases.values()) if (location.docID) hidden.add(location.docID);
        for (const [id, attrs] of this.attrsById) if (attrs[DATABASE_PAGE_ATTR]) hidden.add(id);
        for (const [groupId, versions] of this.families) {
            if (!versions.length) continue;
            const cached = this.activeByFamily.get(groupId);
            const activeId = cached && versions.some(item => item.id === cached) ? cached :
                versions.find(item => item.active)?.id || versions[0].id;
            this.activeByFamily.set(groupId, activeId);
            for (const version of versions) if (version.id !== activeId) hidden.add(version.id);
        }
        return [...hidden].sort();
    }

    private refreshHiddenRows(): void {
        if (!this.alive) return;
        const ids = this.hiddenRowIds();
        const key = ids.join(",");
        if (key === this.hiddenRowsKey && this.hiddenRowsStyle?.isConnected) return;
        this.hiddenRowsKey = key;
        if (!this.hiddenRowsStyle) {
            this.hiddenRowsStyle = document.createElement("style");
            this.hiddenRowsStyle.id = "wiki-plugin-hidden-rows";
        }
        if (!this.hiddenRowsStyle.isConnected) document.head.append(this.hiddenRowsStyle);
        this.hiddenRowsStyle.textContent = ids.length ?
            `${ids.map(id => `.file-tree__row[data-node-id="${CSS.escape(id)}"]`).join(",\n")} {display: none !important;}` : "";
    }

    private decorateRows(rows: HTMLElement[]) {
        this.refreshHiddenRows();
        for (const row of rows) {
            const id = row.dataset.nodeId;
            const attrs = id ? this.attrsById.get(id) : undefined;
            const groupId = attrs?.[VERSION_ATTRS.family];
            const versions = groupId ? this.families.get(groupId) : undefined;
            const version = versions?.find(item => item.id === id);
            const text = row.querySelector<HTMLElement>(".b3-list-item__text");
            if (!id || !version || !versions || !text) {
                this.restoreRow(row);
                continue;
            }
            if (!text.hasAttribute("data-version-plugin-original-label")) {
                text.setAttribute("data-version-plugin-original-label", text.getAttribute("aria-label") || "");
            }
            const otherNames = versions.filter(item => item.id !== id).map(item => item.name);
            const tooltip = otherNames.length ?
                `${this.tr("otherVersions")}: ${otherNames.join(", ")}` :
                `${this.tr("version")}: ${version.name}`;
            text.setAttribute("aria-label", tooltip);
            let marker = text.querySelector<HTMLElement>(".version-plugin-marker");
            if (!marker) {
                marker = document.createElement("span");
                marker.className = "version-plugin-marker";
                marker.setAttribute("aria-hidden", "true");
                marker.innerHTML =
                    '<svg><use href="#iconDocumentVersions" xlink:href="#iconDocumentVersions"></use></svg>';
                text.append(marker);
            }
            if (!marker.dataset.versionPluginClickBound) {
                marker.dataset.versionPluginClickBound = "1";
                marker.style.cursor = "pointer";
                marker.title = this.tr("versionMenu");
                marker.addEventListener("click", (event: MouseEvent) => {
                    event.stopPropagation();
                    event.preventDefault();
                    void this.openVersionMenuForDoc(id, event.clientX, event.clientY)
                        .catch(error => this.reportError(error));
                });
            }
        }
    }

    private restoreRow(row: HTMLElement) {
        row.classList.remove("version-plugin-hidden");
        const text = row.querySelector<HTMLElement>(".b3-list-item__text");
        if (!text) return;
        const originalLabel = text.getAttribute("data-version-plugin-original-label");
        if (originalLabel !== null) {
            if (originalLabel) text.setAttribute("aria-label", originalLabel);
            else text.removeAttribute("aria-label");
            text.removeAttribute("data-version-plugin-original-label");
        }
        text.querySelector(".version-plugin-marker")?.remove();
    }

    private restoreFileTree() {
        this.hiddenRowsStyle?.remove();
        this.hiddenRowsStyle = null;
        this.hiddenRowsKey = "";
        document.querySelectorAll<HTMLElement>(".file-tree__row.version-plugin-hidden").forEach(row =>
            this.restoreRow(row)
        );
        document.querySelectorAll<HTMLElement>(".file-tree__row").forEach(row => this.restoreRow(row));
    }
}
