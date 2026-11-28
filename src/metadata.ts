export interface MetadataField {
    id: string;
    name: string;
    type: string;
    options?: Array<{name: string; color: string;}>;
}

export interface MetadataValue {
    blockID?: string;
    type?: string;
    text?: {content: string;};
    number?: {content: number; isNotEmpty: boolean;};
    date?: {content: number; isNotEmpty: boolean; [key: string]: unknown;};
    checkbox?: {checked: boolean;};
    mSelect?: Array<{content: string; color: string;}>;
    [key: string]: unknown;
}

export interface MetadataDatabase {
    id: string;
    name?: string;
    keyValues: Array<{key: MetadataField; values: MetadataValue[];}>;
}

export interface DatabaseLocation {
    avID: string;
    notebook: string;
    path: string;
    docID?: string;
}

/** A database as presented to the user: by name and location, never by avID. */
export interface DatabaseSummary {
    avID: string;
    name: string;
    docID?: string;
    notebook?: string;
    hPath?: string;
    /** Not placed in any page (SiYuan's "unused databases"). */
    orphan?: boolean;
}

/** Human-readable name of a database: its own name, else its host document title. */
export function databaseDisplayName(summary: Pick<DatabaseSummary, "name" | "hPath">, fallback: string): string {
    if (summary.name.trim()) return summary.name.trim();
    const title = summary.hPath?.split("/").filter(Boolean).pop();
    return title || fallback;
}

export type Request = <T>(path: string, data?: unknown) => Promise<T>;

export const EDITABLE_TYPES = new Set(["text", "number", "date", "checkbox", "select", "mSelect", "url", "email", "phone"]);

export function metadataValue(database: MetadataDatabase, fieldID: string, rowID: string): MetadataValue | undefined {
    return database.keyValues.find(item => item.key.id === fieldID)?.values?.find(value => value.blockID === rowID);
}

export function effectiveMetadataValue(
    database: MetadataDatabase, fieldID: string, groupRow: string, versionRow: string, overrides: string[],
): MetadataValue | undefined {
    return metadataValue(database, fieldID, overrides.includes(fieldID) ? versionRow : groupRow);
}

export function parseOverrides(value: string | undefined): string[] {
    if (!value) return [];
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed) || !parsed.every(item => typeof item === "string")) {
        throw new Error("invalid_version_attributes");
    }
    return [...new Set(parsed as string[])];
}

export function fieldText(field: MetadataField, value?: MetadataValue): string {
    if (!value) return "";
    if (field.type === "checkbox") return value.checkbox?.checked ? "true" : "false";
    if (field.type === "select" || field.type === "mSelect") return (value.mSelect || []).map(item => item.content).join(", ");
    if (field.type === "number") return value.number?.isNotEmpty ? String(value.number.content) : "";
    if (field.type === "date") {
        if (!value.date?.isNotEmpty) return "";
        const date = new Date(value.date.content);
        return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    }
    const part = value[field.type] as {content?: unknown;} | undefined;
    return typeof part?.content === "string" ? part.content : "";
}

export function inputValue(field: MetadataField, input: string | string[] | boolean, previous?: MetadataValue): MetadataValue {
    const text = typeof input === "string" ? input : "";
    switch (field.type) {
        case "number": {
            const content = text.trim() ? Number(text) : 0;
            if (!Number.isFinite(content)) throw new Error("invalid_metadata_value");
            return {type: field.type, number: {content, isNotEmpty: text.trim() !== ""}};
        }
        case "date": {
            const content = text ? new Date(text).getTime() : 0;
            if (!Number.isFinite(content)) throw new Error("invalid_metadata_value");
            return {type: field.type, date: {...previous?.date, content, isNotEmpty: text !== ""}};
        }
        case "checkbox":
            return {type: field.type, checkbox: {checked: input === true}};
        case "select":
        case "mSelect": {
            const names = Array.isArray(input) ? input : text ? [text] : [];
            return {type: field.type, mSelect: names.map(content => ({
                content,
                color: field.options?.find(option => option.name === content)?.color || "",
            }))};
        }
        default:
            if (!EDITABLE_TYPES.has(field.type)) throw new Error("unsupported_metadata_type");
            return {type: field.type, [field.type]: {content: text}};
    }
}

/**
 * Wait until a block is addressable by the kernel. SiYuan indexes new documents
 * and attribute changes asynchronously; flushing the transaction queue first
 * makes the block tree and the SQL index catch up.
 */
export async function waitForBlock(request: Request, id: string, timeout = 10000): Promise<boolean> {
    const deadline = Date.now() + timeout;
    for (;;) {
        await flushIndex(request);
        const exists = await request<boolean>("/api/block/checkBlockExist", {id}).catch(() => false);
        if (exists) return true;
        if (Date.now() >= deadline) return false;
        await new Promise<void>(resolve => setTimeout(resolve, 250));
    }
}

/** Commit pending transactions so that SQL queries see the latest writes. */
export async function flushIndex(request: Request): Promise<void> {
    await request("/api/sqlite/flushTransaction").catch((): void => undefined);
}

/** Native database values are read without view filters, grouping or pagination. */
export class MetadataStore {
    private pending?: Promise<DatabaseLocation>;

    constructor(
        private readonly request: Request,
        private readonly load: () => Promise<DatabaseLocation | undefined>,
        private readonly save: (location: DatabaseLocation) => Promise<void>,
        private readonly newID: () => string,
        private readonly onHostPage: (location: DatabaseLocation) => void = () => undefined,
    ) {}

    ensure(documentID: string, title: string): Promise<DatabaseLocation> {
        if (!this.pending) {
            this.pending = this.initialize(documentID, title).catch(error => {
                this.pending = undefined;
                throw error;
            });
        }
        return this.pending;
    }

    private async initialize(documentID: string, title: string): Promise<DatabaseLocation> {
        let location = await this.load();
        if (!location) {
            const documents = await this.request<Array<{box: string;}>>("/api/query/sql", {
                stmt: `SELECT box FROM blocks WHERE id = '${documentID.replace(/'/g, "''")}' AND type = 'd'`,
            });
            if (!documents[0]?.box) throw new Error("versionFamilyMissing");
            const avID = this.newID();
            location = {avID, notebook: documents[0].box, path: `/${title}`};
            // Save the identity before creation so a retry reuses the same database/document.
            await this.save(location);
        }
        await this.ensureDefaultKeys(location.avID);
        // The attribute view is rendered on demand; opening the database must not
        // silently create a host page. A host page is created only when explicitly requested.
        await this.request("/api/av/renderAttributeView", {id: location.avID, createIfNotExist: true});
        // A deleted/inaccessible database must produce an error, never silently reset values.
        await this.read(location.avID);
        return location;
    }

    /** Ensure the host page (a SiYuan document embedding the attribute view) exists. */
    async ensureHostPage(location: DatabaseLocation): Promise<DatabaseLocation> {
        // A stored docID may point to a host page the user deleted since.
        if (location.docID && await waitForBlock(this.request, location.docID, 0)) return location;
        if (!location.notebook) throw new Error("metadataUnavailable");
        const docID = await this.request<string>("/api/filetree/createDocWithMd", {
            notebook: location.notebook,
            path: location.path,
            markdown: `<div data-type="NodeAttributeView" data-av-id="${location.avID}" data-av-type="table"></div>`,
        });
        // The document is indexed asynchronously: writing attributes or opening it
        // before that fails with "Content block with id [...] not found".
        location = {...location, docID};
        this.onHostPage(location);
        if (!await waitForBlock(this.request, docID)) throw new Error("documentNotReady");
        await this.request("/api/attr/setBlockAttrs", {id: docID, attrs: {"document-versions-database": location.avID}});
        // Only the plugin default database is persisted; a custom database must not replace it.
        const stored = await this.load();
        if (!stored || stored.avID === location.avID) await this.save(location);
        await this.request("/api/ui/reloadFiletree");
        return location;
    }

    /** Default columns of the wiki metadata database created by the plugin. */
    private async ensureDefaultKeys(avID: string): Promise<void> {
        const database = await this.read(avID);
        const existing = new Set(database.keyValues.map(item => item.key.name));
        const defaults: Array<{name: string; type: string; options?: Array<{name: string; color: string;}>;}> = [
            {name: "Status", type: "select", options: [
                {name: "Archive", color: "9"},
                {name: "In Progress", color: "2"},
                {name: "Done", color: "10"},
            ]},
        ];
        let previousKeyID = "";
        for (const def of defaults) {
            if (existing.has(def.name)) continue;
            const keyID = this.newID();
            await this.request("/api/av/addAttributeViewKey", {
                avID, keyID, keyName: def.name, keyType: def.type,
                keyIcon: "", previousKeyID,
            });
            previousKeyID = keyID;
        }
    }

    /** Every attribute-view database of the workspace, with its name and host document. */
    async list(): Promise<DatabaseSummary[]> {
        await flushIndex(this.request);
        const rows = await this.request<Array<{root_id: string; box: string; hpath: string; markdown: string;}>>("/api/query/sql", {
            stmt: "SELECT root_id, box, hpath, markdown FROM blocks WHERE type = 'av' ORDER BY updated DESC LIMIT 512",
        });
        const summaries = new Map<string, DatabaseSummary>();
        for (const row of rows) {
            const avID = /data-av-id="([^"]+)"/.exec(row.markdown || "")?.[1];
            if (!avID || summaries.has(avID)) continue;
            summaries.set(avID, {avID, name: "", docID: row.root_id, notebook: row.box, hPath: row.hpath});
        }
        await Promise.all([...summaries.values()].map(async summary => {
            summary.name = await this.read(summary.avID).then(database => database.name || "", (): string => "");
        }));
        return [...summaries.values()];
    }

    /**
     * Databases placed in no page, as SiYuan computes them (all notebooks, templates
     * and relations considered). Costly: SiYuan reads every document.
     */
    async listUnused(): Promise<DatabaseSummary[]> {
        const items = await this.request<Array<{item: string; name: string;}> | null>("/api/av/getUnusedAttributeViews", {});
        return (items || []).filter(item => item?.item).map(item => ({avID: item.item, name: item.name || "", orphan: true}));
    }

    /** Delete a database placed in no page. SiYuan re-checks it and keeps a copy in data history. */
    async removeUnused(avID: string): Promise<void> {
        await this.request("/api/av/removeUnusedAttributeView", {id: avID});
    }

    async read(avID: string): Promise<MetadataDatabase> {
        const data = await this.request<{av: MetadataDatabase;}>("/api/av/getAttributeView", {id: avID});
        if (!data.av || !Array.isArray(data.av.keyValues)) throw new Error("metadataUnavailable");
        return data.av;
    }

    async ensureRow(location: DatabaseLocation, database: MetadataDatabase, itemID: string, label: string): Promise<void> {
        if (database.keyValues.find(item => item.key.type === "block")?.values?.some(value => value.blockID === itemID)) return;
        await this.request("/api/av/addAttributeViewBlocks", {
            avID: location.avID,
            srcs: [{id: itemID, itemID, isDetached: true, content: label}],
            ignoreDefaultFill: true,
        });
    }

    async write(avID: string, itemID: string, fieldID: string, value: MetadataValue): Promise<void> {
        await this.request("/api/av/setAttributeViewBlockAttr", {avID, itemID, keyID: fieldID, value});
    }
}
