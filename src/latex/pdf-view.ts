import {GlobalWorkerOptions, getDocument, type PDFDocumentLoadingTask, type PDFDocumentProxy} from "pdfjs-dist";

/** Renders a PDF as canvases fitted to the container width, keeping the scroll position. */
export class PdfView {
    private document: PDFDocumentProxy | null = null;
    private task: PDFDocumentLoadingTask | null = null;
    private readonly pages: HTMLElement;
    private readonly resizeObserver: ResizeObserver;
    private renderToken = 0;
    private lastWidth = 0;
    private resizeTimer: ReturnType<typeof setTimeout> | undefined;

    constructor(private readonly container: HTMLElement, workerSrc: string) {
        GlobalWorkerOptions.workerSrc = workerSrc;
        this.pages = document.createElement("div");
        this.pages.className = "wiki-latex__pages";
        container.append(this.pages);
        this.resizeObserver = new ResizeObserver(() => {
            const width = this.container.clientWidth;
            if (!this.document || Math.abs(width - this.lastWidth) < 8) return;
            clearTimeout(this.resizeTimer);
            this.resizeTimer = setTimeout((): void => void this.render(), 200);
        });
        this.resizeObserver.observe(container);
    }

    async show(data: Uint8Array): Promise<void> {
        // pdf.js transfers the buffer to its worker: hand it a copy.
        const task = getDocument({data: data.slice()});
        const loaded = await task.promise;
        const previous = this.task;
        this.task = task;
        this.document = loaded;
        await this.render();
        await previous?.destroy();
    }

    clear(message: string): void {
        this.pages.innerHTML = "";
        const empty = document.createElement("div");
        empty.className = "wiki-latex__empty";
        empty.textContent = message;
        this.pages.append(empty);
    }

    private async render(): Promise<void> {
        const pdf = this.document;
        if (!pdf) return;
        const token = ++this.renderToken;
        const scrollRatio = this.container.scrollHeight ? this.container.scrollTop / this.container.scrollHeight : 0;
        const width = Math.max(200, this.container.clientWidth - 24);
        this.lastWidth = this.container.clientWidth;
        const ratio = window.devicePixelRatio || 1;
        const canvases: HTMLCanvasElement[] = [];
        for (let number = 1; number <= pdf.numPages; number++) {
            const page = await pdf.getPage(number);
            if (token !== this.renderToken) return;
            const base = page.getViewport({scale: 1});
            const viewport = page.getViewport({scale: (width / base.width) * ratio});
            const canvas = document.createElement("canvas");
            canvas.className = "wiki-latex__page";
            canvas.width = Math.floor(viewport.width);
            canvas.height = Math.floor(viewport.height);
            canvas.style.width = `${Math.floor(viewport.width / ratio)}px`;
            canvas.style.height = `${Math.floor(viewport.height / ratio)}px`;
            await page.render({canvas, canvasContext: canvas.getContext("2d")!, viewport}).promise;
            if (token !== this.renderToken) return;
            canvases.push(canvas);
        }
        // Swap all pages at once: no flicker while recompiling.
        this.pages.replaceChildren(...canvases);
        this.container.scrollTop = scrollRatio * this.container.scrollHeight;
    }

    destroy(): void {
        this.renderToken++;
        clearTimeout(this.resizeTimer);
        this.resizeObserver.disconnect();
        void this.task?.destroy();
        this.task = null;
        this.document = null;
    }
}
