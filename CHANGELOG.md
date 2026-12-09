# Changelog

## 0.2.0

* PDF (LaTeX) pages: **PDF** button to download the last successfully compiled PDF, named after the page.

## 0.1.0

* Named document versions: create a version from any page (the first one names the current and the new version), switch versions, and show only the active version in the file explorer.
* Version metadata stored in native SiYuan databases: group values shared by every version, per-version overrides, database chosen by name.
* Deleting a versioned page asks which versions to delete; their metadata rows are removed.
* Database explorer below the file tree: every workspace database by name and path, including databases placed in no page (open them in a page, or delete them).
* PDF (LaTeX) pages: side-by-side LaTeX editor and compiled PDF, automatic compilation, bibliography form, images from SiYuan assets, Overleaf export/import. Compilation uses a self-contained TeX Live Docker service downloadable from the plugin settings.
