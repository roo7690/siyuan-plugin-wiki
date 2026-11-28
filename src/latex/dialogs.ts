import {Dialog} from "siyuan";
import {escapeHtml} from "../versioning";
import type {LatexApi} from "./api";
import {
    BIB_EXTRA_FIELDS,
    BIB_TYPES,
    IMAGE_EXTENSIONS,
    isValidBibKey,
    mergeBibEntries,
    parseBibtex,
    type BibEntry,
} from "./model";

type Tr = (key: string) => string;

function actions(tr: Tr, confirm: string, danger = false): string {
    return `<div class="b3-dialog__action">
        <button class="b3-button b3-button--cancel" data-cancel>${escapeHtml(tr("cancel"))}</button>
        <div class="fn__space"></div>
        <button class="b3-button ${danger ? "b3-button--remove" : "b3-button--text"}" data-confirm>${escapeHtml(confirm)}</button>
    </div>`;
}

/* ---------------------------------------------------------------- bibliography */

/** Bibliography manager: list, add, edit, delete, cite, paste BibTeX. Resolves with the new entries. */
export function openBibliographyDialog(options: {
    tr: Tr;
    entries: BibEntry[];
    readOnly: boolean;
    onCite: (key: string) => void;
    onSave: (entries: BibEntry[]) => Promise<void>;
}): void {
    const {tr} = options;
    let entries = options.entries.map(entry => ({...entry, fields: {...entry.fields}}));
    const dialog = new Dialog({
        title: tr("latexBibliography"),
        width: "min(760px, 92vw)",
        content: `<div class="b3-dialog__content version-plugin-form wiki-bib">
            <p class="version-plugin-description">${escapeHtml(tr("latexBibliographyDescription"))}</p>
            <div class="wiki-bib__bar">
                <input class="b3-text-field fn__flex-1" data-filter placeholder="${escapeHtml(tr("latexSearchEntries"))}">
                <button class="b3-button b3-button--outline" data-paste>${escapeHtml(tr("latexImportBibtex"))}</button>
                <button class="b3-button b3-button--text" data-add>${escapeHtml(tr("latexAddEntry"))}</button>
            </div>
            <ul class="b3-list b3-list--background wiki-bib__list"></ul>
            <p class="version-plugin-error" role="alert"></p>
        </div>
        <div class="b3-dialog__action">
            <button class="b3-button b3-button--cancel" data-close>${escapeHtml(tr("close"))}</button>
        </div>`,
    });
    const root = dialog.element;
    const list = root.querySelector<HTMLElement>(".wiki-bib__list")!;
    const filter = root.querySelector<HTMLInputElement>("[data-filter]")!;
    const errorElement = root.querySelector<HTMLElement>(".version-plugin-error")!;
    const persist = async (next: BibEntry[]) => {
        errorElement.textContent = "";
        await options.onSave(next);
        entries = next;
        render();
    };
    const render = () => {
        const query = filter.value.trim().toLocaleLowerCase();
        list.innerHTML = "";
        const visible = entries.filter(entry =>
            !query || JSON.stringify([entry.key, entry.fields]).toLocaleLowerCase().includes(query));
        if (!visible.length) {
            list.innerHTML = `<li class="b3-list--empty">${escapeHtml(tr(entries.length ? "latexNoMatch" : "latexNoEntries"))}</li>`;
            return;
        }
        for (const entry of visible) {
            const item = document.createElement("li");
            item.className = "b3-list-item wiki-bib__item";
            const summary = [entry.fields.author, entry.fields.year].filter(Boolean).join(" · ");
            item.innerHTML = `<span class="wiki-bib__type">${escapeHtml(entry.type)}</span>
                <span class="b3-list-item__text"><strong>${escapeHtml(entry.fields.title || entry.key)}</strong>
                    <span class="version-plugin-database-path">${escapeHtml(entry.key)}${summary ? ` — ${escapeHtml(summary)}` : ""}</span></span>
                <span class="b3-list-item__action b3-tooltips b3-tooltips__w" data-cite aria-label="${escapeHtml(tr("latexCite"))}"><svg><use xlink:href="#iconQuote"></use></svg></span>
                ${options.readOnly ? "" : `<span class="b3-list-item__action b3-tooltips b3-tooltips__w" data-edit aria-label="${escapeHtml(tr("latexEdit"))}"><svg><use xlink:href="#iconEdit"></use></svg></span>
                <span class="b3-list-item__action b3-tooltips b3-tooltips__w" data-delete aria-label="${escapeHtml(tr("latexDelete"))}"><svg><use xlink:href="#iconTrashcan"></use></svg></span>`}`;
            item.querySelector("[data-cite]")!.addEventListener("click", () => {
                options.onCite(entry.key);
                dialog.destroy();
            });
            item.querySelector("[data-edit]")?.addEventListener("click", () => openEntry(entry));
            item.querySelector("[data-delete]")?.addEventListener("click", () => {
                void persist(entries.filter(item => item.key !== entry.key)).catch(error => {
                    errorElement.textContent = String(error instanceof Error ? error.message : error);
                });
            });
            list.append(item);
        }
    };
    const openEntry = (entry?: BibEntry) => openBibEntryDialog({
        tr, entry, existingKeys: entries.map(item => item.key).filter(key => key !== entry?.key),
        onSave: async saved => {
            const next = entry ?
                entries.map(item => item.key === entry.key ? saved : item) :
                [...entries, saved];
            await persist(next);
        },
    });
    filter.addEventListener("input", render);
    const add = root.querySelector<HTMLButtonElement>("[data-add]")!;
    const paste = root.querySelector<HTMLButtonElement>("[data-paste]")!;
    add.disabled = paste.disabled = options.readOnly;
    add.addEventListener("click", () => openEntry());
    paste.addEventListener("click", () => openPasteBibtexDialog(tr, async added => {
        await persist(mergeBibEntries(entries, added));
    }));
    root.querySelector("[data-close]")!.addEventListener("click", () => dialog.destroy());
    render();
}

function openBibEntryDialog(options: {
    tr: Tr;
    entry?: BibEntry;
    existingKeys: string[];
    onSave: (entry: BibEntry) => Promise<void>;
}): void {
    const {tr, entry} = options;
    const dialog = new Dialog({
        title: tr(entry ? "latexEditEntry" : "latexAddEntry"),
        width: "min(560px, 92vw)",
        content: `<div class="b3-dialog__content version-plugin-form">
            <div class="wiki-bib__row">
                <label class="version-plugin-label">${escapeHtml(tr("latexEntryType"))}
                    <select class="b3-select fn__block" data-type>${Object.keys(BIB_TYPES).map(type =>
                        `<option value="${type}"${type === (entry?.type || "article") ? " selected" : ""}>${type}</option>`).join("")}
                        ${entry && !BIB_TYPES[entry.type] ? `<option value="${escapeHtml(entry.type)}" selected>${escapeHtml(entry.type)}</option>` : ""}
                    </select></label>
                <label class="version-plugin-label">${escapeHtml(tr("latexEntryKey"))}
                    <input class="b3-text-field fn__block" data-key placeholder="knuth1984" value="${escapeHtml(entry?.key || "")}"></label>
            </div>
            <div class="wiki-bib__fields"></div>
            <p class="version-plugin-error" role="alert"></p>
        </div>
        ${actions(tr, tr("save"))}`,
    });
    const root = dialog.element;
    const typeSelect = root.querySelector<HTMLSelectElement>("[data-type]")!;
    const keyInput = root.querySelector<HTMLInputElement>("[data-key]")!;
    const fieldsElement = root.querySelector<HTMLElement>(".wiki-bib__fields")!;
    const errorElement = root.querySelector<HTMLElement>(".version-plugin-error")!;
    const values: Record<string, string> = {...entry?.fields};
    const renderFields = () => {
        fieldsElement.querySelectorAll<HTMLInputElement>("[data-field]").forEach(input => {
            values[input.dataset.field!] = input.value;
        });
        const names = [...(BIB_TYPES[typeSelect.value] || []), ...BIB_EXTRA_FIELDS];
        // Fields of the entry that the type does not list are kept and editable.
        for (const name of Object.keys(values)) if (!names.includes(name) && values[name]) names.push(name);
        fieldsElement.innerHTML = names.map(name => `<label class="version-plugin-label">${escapeHtml(name)}
            <input class="b3-text-field fn__block" data-field="${escapeHtml(name)}" value="${escapeHtml(values[name] || "")}"
                placeholder="${escapeHtml(name === "author" ? "Lastname, First and Other, Name" : "")}"></label>`).join("");
    };
    typeSelect.addEventListener("change", renderFields);
    renderFields();
    root.querySelector("[data-cancel]")!.addEventListener("click", () => dialog.destroy());
    const confirm = root.querySelector<HTMLButtonElement>("[data-confirm]")!;
    confirm.addEventListener("click", async () => {
        errorElement.textContent = "";
        const key = keyInput.value.trim();
        if (!isValidBibKey(key)) {
            errorElement.textContent = tr("latexInvalidKey");
            return;
        }
        if (options.existingKeys.includes(key)) {
            errorElement.textContent = tr("latexDuplicateKey");
            return;
        }
        const fields: Record<string, string> = {};
        fieldsElement.querySelectorAll<HTMLInputElement>("[data-field]").forEach(input => {
            if (input.value.trim()) fields[input.dataset.field!] = input.value.trim();
        });
        if (!fields.title) {
            errorElement.textContent = tr("latexTitleRequired");
            return;
        }
        confirm.disabled = true;
        try {
            await options.onSave({key, type: typeSelect.value, fields});
            dialog.destroy();
        } catch (error) {
            errorElement.textContent = String(error instanceof Error ? error.message : error);
            confirm.disabled = false;
        }
    });
    keyInput.focus();
}

function openPasteBibtexDialog(tr: Tr, onImport: (entries: BibEntry[]) => Promise<void>): void {
    const dialog = new Dialog({
        title: tr("latexImportBibtex"),
        width: "min(620px, 92vw)",
        content: `<div class="b3-dialog__content version-plugin-form">
            <p class="version-plugin-description">${escapeHtml(tr("latexImportBibtexDescription"))}</p>
            <textarea class="b3-text-field fn__block wiki-bib__paste" rows="12" spellcheck="false" placeholder="@article{key, ...}"></textarea>
            <p class="version-plugin-error" role="alert"></p>
        </div>
        ${actions(tr, tr("latexImport"))}`,
    });
    const root = dialog.element;
    const textarea = root.querySelector<HTMLTextAreaElement>("textarea")!;
    const errorElement = root.querySelector<HTMLElement>(".version-plugin-error")!;
    root.querySelector("[data-cancel]")!.addEventListener("click", () => dialog.destroy());
    root.querySelector("[data-confirm]")!.addEventListener("click", async () => {
        const entries = parseBibtex(textarea.value);
        if (!entries.length) {
            errorElement.textContent = tr("latexNoBibtexFound");
            return;
        }
        try {
            await onImport(entries);
            dialog.destroy();
        } catch (error) {
            errorElement.textContent = String(error instanceof Error ? error.message : error);
        }
    });
    textarea.focus();
}

/* ---------------------------------------------------------------------- images */

/** Pick an image among SiYuan assets, or upload one into them. Resolves with "assets/…". */
export function openImageDialog(options: {tr: Tr; api: LatexApi; onPick: (path: string) => void;}): void {
    const {tr, api} = options;
    const dialog = new Dialog({
        title: tr("latexInsertImage"),
        width: "min(640px, 92vw)",
        content: `<div class="b3-dialog__content version-plugin-form">
            <p class="version-plugin-description">${escapeHtml(tr("latexImageDescription"))}</p>
            <div class="wiki-bib__bar">
                <input class="b3-text-field fn__flex-1" data-filter placeholder="${escapeHtml(tr("latexSearchImages"))}">
                <label class="b3-button b3-button--outline">${escapeHtml(tr("latexUploadImage"))}
                    <input type="file" class="fn__none" accept="${IMAGE_EXTENSIONS.map(ext => `.${ext}`).join(",")}" data-upload></label>
            </div>
            <div class="wiki-image__grid"></div>
            <p class="version-plugin-error" role="alert"></p>
        </div>
        <div class="b3-dialog__action"><button class="b3-button b3-button--cancel" data-close>${escapeHtml(tr("close"))}</button></div>`,
    });
    const root = dialog.element;
    const grid = root.querySelector<HTMLElement>(".wiki-image__grid")!;
    const filter = root.querySelector<HTMLInputElement>("[data-filter]")!;
    const errorElement = root.querySelector<HTMLElement>(".version-plugin-error")!;
    const pick = (path: string) => {
        options.onPick(path);
        dialog.destroy();
    };
    let token = 0;
    const search = async () => {
        const current = ++token;
        const results = await api.searchAssets(filter.value.trim(), IMAGE_EXTENSIONS).catch((): Array<{hName: string; path: string;}> => []);
        if (current !== token) return;
        grid.innerHTML = results.length ? "" : `<div class="wiki-latex__empty">${escapeHtml(tr("latexNoImages"))}</div>`;
        for (const asset of results.slice(0, 120)) {
            const item = document.createElement("button");
            item.className = "wiki-image__item";
            item.title = asset.path;
            const isPdf = /\.(pdf|eps)$/i.test(asset.path);
            item.innerHTML = `${isPdf ? "<svg class=\"wiki-image__icon\"><use xlink:href=\"#iconPDF\"></use></svg>" :
                `<img loading="lazy" src="${escapeHtml(asset.path)}" alt="">`}<span>${escapeHtml(asset.hName)}</span>`;
            item.addEventListener("click", () => pick(asset.path));
            grid.append(item);
        }
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    filter.addEventListener("input", () => {
        clearTimeout(timer);
        timer = setTimeout((): void => void search(), 200);
    });
    root.querySelector<HTMLInputElement>("[data-upload]")!.addEventListener("change", async event => {
        const file = (event.target as HTMLInputElement).files?.[0];
        if (!file) return;
        try {
            pick(await api.uploadAsset(file));
        } catch (error) {
            errorElement.textContent = String(error instanceof Error ? error.message : error);
        }
    });
    root.querySelector("[data-close]")!.addEventListener("click", () => dialog.destroy());
    void search();
    filter.focus();
}

/* ---------------------------------------------------------------------- import */

export function confirmDialog(options: {tr: Tr; title: string; message: string; details?: string[]; confirm: string; danger?: boolean;}): Promise<boolean> {
    return new Promise(resolve => {
        let settled = false;
        const dialog = new Dialog({
            title: options.title,
            width: "min(520px, 92vw)",
            destroyCallback: () => {
                if (!settled) resolve(false);
            },
            content: `<div class="b3-dialog__content version-plugin-form">
                <p>${escapeHtml(options.message)}</p>
                ${options.details?.length ? `<ul class="wiki-latex__details">${options.details.map(item => `<li>${escapeHtml(item)}</li>`).join("")}</ul>` : ""}
            </div>
            ${actions(options.tr, options.confirm, options.danger)}`,
        });
        dialog.element.querySelector("[data-cancel]")!.addEventListener("click", () => dialog.destroy());
        dialog.element.querySelector("[data-confirm]")!.addEventListener("click", () => {
            settled = true;
            resolve(true);
            dialog.destroy();
        });
    });
}
