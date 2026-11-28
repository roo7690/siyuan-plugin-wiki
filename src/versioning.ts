export const VERSION_ATTRS = {
    family: "document-versions-group",
    name: "document-versions-name",
    active: "document-versions-active",
    row: "document-versions-group-row",
    overrides: "document-versions-overrides",
    database: "document-versions-av",
} as const;

export const LEGACY_VERSION_ATTRS = {
    family: "custom-version-group",
    name: "custom-version",
    active: "custom-version-active",
    shared: "custom-version-shared-attributes",
    local: "custom-version-local-attributes",
} as const;

// These are internal IAL attributes, not user-editable custom attributes.
// Copy before removing the old keys; a failed write leaves the original intact.
export function migrateVersionAttrs(attrs: Record<string, string>): Record<string, string | null> {
    const updates: Record<string, string | null> = {};
    for (const key of ["family", "name", "active"] as const) {
        const legacy = LEGACY_VERSION_ATTRS[key];
        if (Object.prototype.hasOwnProperty.call(attrs, legacy)) {
            if (!Object.prototype.hasOwnProperty.call(attrs, VERSION_ATTRS[key])) {
                updates[VERSION_ATTRS[key]] = attrs[legacy];
            }
            updates[legacy] = null;
        }
    }
    // Shared/local version attributes are not stored as block attributes; they are
    // migrated into the metadata database and cleared there. The version count is
    // derived from the family and never persisted as a block attribute.
    if ("custom-version-count" in attrs) updates["custom-version-count"] = null;
    return updates;
}

export type AttributeValues = Record<string, string>;

export function escapeHtml(value: string): string {
    return value.replace(/[&<>"']/g, character => {
        switch (character) {
            case "&":
                return "&amp;";
            case "<":
                return "&lt;";
            case ">":
                return "&gt;";
            case '"':
                return "&quot;";
            default:
                return "&#39;";
        }
    });
}

export interface VersionDocument {
    id: string;
    name: string;
    active: boolean;
    shared: AttributeValues;
    local: AttributeValues;
}

export function normalizeVersionName(value: string): string {
    const name = value.trim();
    if (!name || name.length > 64) {
        throw new Error("invalid_version_name");
    }
    for (let index = 0; index < name.length; index++) {
        const code = name.charCodeAt(index);
        if (code < 32 || code === 127) throw new Error("invalid_version_name");
    }
    return name;
}

export function assertUniqueVersionName(name: string, versions: VersionDocument[], exceptId?: string): void {
    const normalized = name.toLocaleLowerCase();
    if (versions.some(version => version.id !== exceptId && version.name.toLocaleLowerCase() === normalized)) {
        throw new Error("duplicate_version_name");
    }
}

export function parseAttributeValues(value: string | undefined): AttributeValues {
    if (!value) {
        return {};
    }
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("invalid_version_attributes");
    }
    const object = parsed as Record<string, unknown>;
    const values: AttributeValues = {};
    for (const key of Object.keys(object)) {
        const entry = object[key];
        if (!key.trim() || key === "__proto__" || key === "constructor" || typeof entry !== "string") {
            throw new Error("invalid_version_attributes");
        }
        values[key] = entry;
    }
    return values;
}

