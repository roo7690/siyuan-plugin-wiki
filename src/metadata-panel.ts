import {Dialog} from "siyuan";
import {escapeHtml, type VersionDocument} from "./versioning";
import {databaseDisplayName, EDITABLE_TYPES, fieldText, type DatabaseSummary, inputValue, metadataValue, type MetadataDatabase, type MetadataField, type MetadataValue} from "./metadata";

export interface MetadataEdit {
    field: MetadataField;
    rowID: string;
    value: MetadataValue;
    previous?: MetadataValue;
}

export interface DatabaseChoice {
    kind: "default" | "custom";
    avID?: string;
}

export function openMetadataPanel(options: {
    current: VersionDocument;
    versions?: VersionDocument[];
    database: MetadataDatabase;
    groupRow: string;
    avID: string;
    defaultAvID?: string;
    listDatabases?: () => Promise<DatabaseSummary[]>;
    location: {docID?: string; notebook?: string;};
    overrides: string[];
    readOnly: boolean;
    tr: (key: string) => string;
    errorText: (error: unknown) => string;
    openDatabase?: () => Promise<void> | void;
    saveDatabase: (choice: DatabaseChoice) => Promise<void>;
    save: (name: string, edits: MetadataEdit[], overrides: string[]) => Promise<void>;
}) {
    const {tr, current, database, groupRow, avID, location, readOnly} = options;
    const canOpen = Boolean(options.openDatabase && (location.docID || location.notebook));
    const others = (options.versions || []).filter(version => version.id !== current.id);
    const dialog = new Dialog({
        title: tr("versionAttributes"),
        width: "min(920px, 92vw)",
        content: `<div class="b3-dialog__content version-plugin-panel">
            <section class="version-plugin-section">
                <div class="version-plugin-section__head">
                    <span class="version-plugin-section__title">${escapeHtml(tr("version"))}</span>
                    ${others.length ? `<span class="version-plugin-muted">${escapeHtml(tr("otherVersions"))}: ${others.map(version => escapeHtml(version.name)).join(", ")}</span>` : ""}
                </div>
                <input class="b3-text-field fn__block" data-version-name maxlength="64" aria-label="${escapeHtml(tr("versionName"))}">
            </section>
            <section class="version-plugin-section version-plugin-card">
                <div class="version-plugin-card__row">
                    <svg class="version-plugin-card__icon"><use xlink:href="#iconDatabase"></use></svg>
                    <div class="fn__flex-1 version-plugin-card__text">
                        <div class="version-plugin-section__title" data-database-name>${escapeHtml(database.name || tr("metadataDatabase"))}</div>
                        <div class="version-plugin-database-path" data-database-path></div>
                    </div>
                    ${canOpen ? `<button class="b3-button b3-button--outline" data-open-database>${escapeHtml(tr("openDatabase"))}</button>` : ""}
                    <button class="b3-button b3-button--outline" data-choose-database>${escapeHtml(tr("chooseDatabase"))}</button>
                </div>
                <p class="version-plugin-description">${escapeHtml(tr("databaseDescription"))}</p>
            </section>
            <section class="version-plugin-section">
                <div class="version-plugin-section__head">
                    <span class="version-plugin-section__title">${escapeHtml(tr("properties"))}</span>
                    <span class="fn__flex-1"></span>
                    ${canOpen ? `<button class="b3-button b3-button--text version-plugin-small" data-open-database-editor>${escapeHtml(tr("configureProperties"))}</button>` : ""}
                </div>
                <p class="version-plugin-description">${escapeHtml(tr("attributesDescription"))}</p>
                <div class="version-plugin-grid" role="table">
                    <div class="version-plugin-grid__head" role="row">
                        <span role="columnheader">${escapeHtml(tr("property"))}</span>
                        <span role="columnheader">${escapeHtml(tr("sharedAttributes"))}</span>
                        <span role="columnheader" class="version-plugin-grid__center">${escapeHtml(tr("overrideShort"))}</span>
                        <span role="columnheader">${escapeHtml(tr("localAttributes"))}</span>
                    </div>
                    <div class="version-plugin-fields"></div>
                </div>
            </section>
            <p class="version-plugin-error" role="alert"></p>
        </div>
        <div class="b3-dialog__action">
            <button class="b3-button b3-button--cancel" data-cancel>${escapeHtml(tr("cancel"))}</button>
            <div class="fn__space"></div>
            <button class="b3-button b3-button--text" data-save>${escapeHtml(tr("save"))}</button>
        </div>`,
    });
    const root = dialog.element;
    // Identify the attached database by its name and host document, never by avID.
    void options.listDatabases?.().then(summaries => {
        const summary = summaries.find(item => item.avID === avID);
        if (!summary) return;
        root.querySelector("[data-database-name]")!.textContent = databaseDisplayName(summary, tr("untitledDatabase"));
        root.querySelector("[data-database-path]")!.textContent = summary.hPath || "";
    }, (): void => undefined);
    const errorElement = root.querySelector<HTMLElement>(".version-plugin-error")!;
    const nameInput = root.querySelector<HTMLInputElement>("[data-version-name]")!;
    nameInput.value = current.name;
    nameInput.disabled = readOnly;
    const openDatabase = async (close: boolean) => {
        errorElement.textContent = "";
        try {
            await options.openDatabase?.();
            if (close) dialog.destroy();
        } catch (error) {
            errorElement.textContent = options.errorText(error);
        }
    };
    root.querySelector("[data-open-database]")?.addEventListener("click", () => void openDatabase(false));
    // Properties are columns of the native database: define them there.
    root.querySelector("[data-open-database-editor]")?.addEventListener("click", () => void openDatabase(true));
    const chooseButton = root.querySelector<HTMLButtonElement>("[data-choose-database]")!;
    chooseButton.disabled = readOnly;
    chooseButton.addEventListener("click", () => openChooseDatabaseDialog(dialog, options));
    root.querySelector("[data-cancel]")!.addEventListener("click", () => dialog.destroy());
    const fields = root.querySelector<HTMLElement>(".version-plugin-fields")!;
    const readers: Array<() => {edits: MetadataEdit[]; override?: string;}> = [];
    for (const {key: field} of database.keyValues) {
        if (field.type === "block") continue;
        const row = document.createElement("div");
        row.className = "version-plugin-grid__row";
        row.setAttribute("role", "row");
        const name = document.createElement("span");
        name.className = "version-plugin-grid__name";
        name.textContent = field.name;
        name.title = field.type;
        row.append(name);
        fields.append(row);
        if (!EDITABLE_TYPES.has(field.type)) {
            const message = document.createElement("span");
            message.className = "version-plugin-muted version-plugin-grid__wide";
            message.textContent = `${tr("nativeProperty")} (${field.type})`;
            row.append(message);
            continue;
        }
        const shared = metadataValue(database, field.id, groupRow);
        const local = metadataValue(database, field.id, current.id);
        const hasOverride = options.overrides.includes(field.id);
        const sharedInput = createInput(field, shared);
        const localInput = createInput(field, hasOverride ? local : shared);
        sharedInput.setAttribute("aria-label", `${field.name} · ${tr("sharedAttributes")}`);
        localInput.setAttribute("aria-label", `${field.name} · ${tr("localAttributes")}`);
        const override = document.createElement("input");
        override.type = "checkbox";
        override.className = "b3-switch";
        override.checked = hasOverride;
        override.disabled = readOnly;
        override.title = tr("overrideValue");
        override.setAttribute("aria-label", `${field.name} · ${tr("overrideValue")}`);
        const toggleCell = document.createElement("span");
        toggleCell.className = "version-plugin-grid__center";
        toggleCell.append(override);
        const localCell = document.createElement("span");
        localCell.className = "version-plugin-grid__local";
        localCell.append(localInput);
        row.append(wrap(sharedInput), toggleCell, localCell);
        sharedInput.disabled = readOnly;
        const originalShared = JSON.stringify(readInput(sharedInput));
        const originalLocal = JSON.stringify(readInput(localInput));
        const updateInherited = () => {
            localInput.disabled = readOnly || !override.checked;
            localCell.classList.toggle("version-plugin-inherited", !override.checked);
            row.classList.toggle("version-plugin-grid__row--override", override.checked);
            if (!override.checked) copyInput(sharedInput, localInput);
        };
        updateInherited();
        override.addEventListener("change", () => {
            updateInherited();
            if (override.checked) localInput.focus();
        });
        sharedInput.addEventListener("input", updateInherited);
        sharedInput.addEventListener("change", updateInherited);
        readers.push(() => {
            const edits: MetadataEdit[] = [];
            if (originalShared !== JSON.stringify(readInput(sharedInput))) {
                edits.push({field, rowID: groupRow, value: inputValue(field, readInput(sharedInput), shared), previous: shared});
            }
            if (override.checked && (!hasOverride || originalLocal !== JSON.stringify(readInput(localInput)))) {
                edits.push({field, rowID: current.id, value: inputValue(field, readInput(localInput), local), previous: local});
            }
            return {edits, override: override.checked ? field.id : undefined};
        });
    }
    if (!fields.children.length) {
        fields.innerHTML = `<div class="version-plugin-empty">${escapeHtml(tr("noProperties"))}</div>`;
    }
    const save = root.querySelector<HTMLButtonElement>("[data-save]")!;
    save.disabled = readOnly;
    save.addEventListener("click", async () => {
        save.disabled = true;
        errorElement.textContent = "";
        try {
            const values = readers.map(read => read());
            const editable = new Set(database.keyValues.filter(item => EDITABLE_TYPES.has(item.key.type)).map(item => item.key.id));
            const overrides = options.overrides.filter(id => !editable.has(id));
            for (const value of values) if (value.override) overrides.push(value.override);
            await options.save(nameInput.value, values.flatMap(value => value.edits), overrides);
            dialog.destroy();
        } catch (error) {
            errorElement.textContent = options.errorText(error);
            save.disabled = false;
        }
    });
    nameInput.focus();
}

function wrap(input: HTMLElement): HTMLElement {
    const cell = document.createElement("span");
    cell.append(input);
    return cell;
}

function openChooseDatabaseDialog(
    parent: Dialog,
    options: {
        tr: (key: string) => string;
        errorText: (error: unknown) => string;
        saveDatabase: (choice: DatabaseChoice) => Promise<void>;
        listDatabases?: () => Promise<DatabaseSummary[]>;
        readOnly: boolean;
        avID: string;
        defaultAvID?: string;
    },
) {
    const {tr, errorText, saveDatabase, readOnly} = options;
    let selected = options.avID;
    const dialog = new Dialog({
        title: tr("chooseDatabase"),
        width: "560px",
        content: `<div class="b3-dialog__content version-plugin-form">
            <p class="version-plugin-description">${escapeHtml(tr("chooseDatabaseDescription"))}</p>
            <input class="b3-text-field fn__block" data-filter placeholder="${escapeHtml(tr("searchDatabases"))}">
            <ul class="b3-list b3-list--background version-plugin-picker" role="listbox" aria-label="${escapeHtml(tr("chooseDatabase"))}">
                <li class="b3-list--empty">${escapeHtml(tr("loading"))}</li>
            </ul>
            <p class="version-plugin-error" role="alert"></p>
        </div>
        <div class="b3-dialog__action">
            <button class="b3-button b3-button--cancel" data-cancel>${escapeHtml(tr("cancel"))}</button>
            <div class="fn__space"></div>
            <button class="b3-button b3-button--text" data-save>${escapeHtml(tr("save"))}</button>
        </div>`,
    });
    const element = dialog.element;
    const list = element.querySelector<HTMLElement>(".version-plugin-picker")!;
    const filter = element.querySelector<HTMLInputElement>("[data-filter]")!;
    const errorElement = element.querySelector<HTMLElement>(".version-plugin-error")!;
    const saveButton = element.querySelector<HTMLButtonElement>("[data-save]")!;
    saveButton.disabled = true;
    const items: Array<{item: HTMLElement; avID: string; text: string;}> = [];
    const select = (avID: string) => {
        selected = avID;
        for (const entry of items) {
            const active = entry.avID === avID;
            entry.item.classList.toggle("b3-list-item--focus", active);
            entry.item.setAttribute("aria-selected", String(active));
        }
        saveButton.disabled = readOnly || !selected;
    };
    const render = (summaries: DatabaseSummary[]) => {
        list.innerHTML = "";
        // The plugin default database always comes first.
        summaries.sort((left, right) => Number(right.avID === options.defaultAvID) - Number(left.avID === options.defaultAvID) ||
            databaseDisplayName(left, "").localeCompare(databaseDisplayName(right, "")));
        if (options.defaultAvID && !summaries.some(summary => summary.avID === options.defaultAvID)) {
            summaries.unshift({avID: options.defaultAvID, name: tr("metadataDatabase")});
        }
        if (!summaries.length) {
            list.innerHTML = `<li class="b3-list--empty">${escapeHtml(tr("noDatabases"))}</li>`;
            return;
        }
        for (const summary of summaries) {
            const name = databaseDisplayName(summary, tr("untitledDatabase"));
            const isDefault = summary.avID === options.defaultAvID;
            const item = document.createElement("li");
            item.className = "b3-list-item version-plugin-database-item";
            item.setAttribute("role", "option");
            item.tabIndex = 0;
            item.innerHTML = `<svg class="b3-list-item__graphic"><use xlink:href="#iconDatabase"></use></svg>
                <span class="b3-list-item__text">${escapeHtml(name)}
                    <span class="version-plugin-database-path">${escapeHtml(summary.hPath || "")}</span></span>
                ${isDefault ? `<span class="version-plugin-badge">${escapeHtml(tr("defaultBadge"))}</span>` : ""}
                ${summary.avID === options.avID ? `<span class="version-plugin-badge version-plugin-badge--current">${escapeHtml(tr("currentBadge"))}</span>` : ""}`;
            item.addEventListener("click", () => select(summary.avID));
            item.addEventListener("dblclick", () => { select(summary.avID); saveButton.click(); });
            item.addEventListener("keydown", event => {
                if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    select(summary.avID);
                }
            });
            items.push({item, avID: summary.avID, text: `${name} ${summary.hPath || ""}`.toLocaleLowerCase()});
            list.append(item);
        }
        select(selected);
        items.find(entry => entry.avID === selected)?.item.scrollIntoView({block: "nearest"});
    };
    if (options.listDatabases) {
        options.listDatabases().then(render, error => {
            list.innerHTML = "";
            errorElement.textContent = errorText(error);
        });
    } else {
        render([]);
    }
    filter.addEventListener("input", () => {
        const query = filter.value.trim().toLocaleLowerCase();
        for (const {item, text} of items) item.classList.toggle("fn__none", Boolean(query) && !text.includes(query));
    });
    filter.focus();
    saveButton.addEventListener("click", async () => {
        if (!selected || saveButton.disabled) return;
        saveButton.disabled = true;
        errorElement.textContent = "";
        try {
            if (selected === options.avID) {
                dialog.destroy();
                return;
            }
            await saveDatabase(selected === options.defaultAvID ? {kind: "default"} : {kind: "custom", avID: selected});
            parent.destroy();
            dialog.destroy();
        } catch (error) {
            errorElement.textContent = errorText(error);
            saveButton.disabled = false;
        }
    });
    element.querySelector<HTMLButtonElement>("[data-cancel]")!.addEventListener("click", () => dialog.destroy());
}

type FieldInput = HTMLInputElement | HTMLSelectElement;

function createInput(field: MetadataField, value?: MetadataValue): FieldInput {
    if (field.type === "select" || field.type === "mSelect") {
        const input = document.createElement("select");
        input.className = "b3-select fn__block";
        input.multiple = field.type === "mSelect";
        const selected = (value?.mSelect || []).map(item => item.content);
        const names = [...new Set([...(field.options || []).map(item => item.name), ...selected])];
        if (!input.multiple) names.unshift("");
        for (const name of names) {
            const option = document.createElement("option");
            option.value = name;
            option.textContent = name || "—";
            option.selected = selected.includes(name);
            input.append(option);
        }
        return input;
    }
    const input = document.createElement("input");
    input.className = "b3-text-field fn__block";
    input.type = field.type === "date" ? "datetime-local" : field.type === "phone" ? "tel" :
        ["checkbox", "number", "email", "url"].includes(field.type) ? field.type : "text";
    if (field.type === "number") input.step = "any";
    if (field.type === "checkbox") input.checked = Boolean(value?.checkbox?.checked);
    else input.value = fieldText(field, value);
    return input;
}

function readInput(input: FieldInput): string | string[] | boolean {
    if (input instanceof HTMLSelectElement && input.multiple) return Array.from(input.selectedOptions).map(option => option.value);
    if (input instanceof HTMLInputElement && input.type === "checkbox") return input.checked;
    return input.value;
}

function copyInput(source: FieldInput, target: FieldInput) {
    if (source instanceof HTMLSelectElement && target instanceof HTMLSelectElement) {
        const selected = Array.from(source.selectedOptions).map(option => option.value);
        for (const option of Array.from(target.options)) option.selected = selected.includes(option.value);
    } else if (source instanceof HTMLInputElement && target instanceof HTMLInputElement) {
        target.value = source.value;
        target.checked = source.checked;
    }
}
