import {
	Modal,
	Notice,
	Setting,
	type TFile,
	loadPdfJs,
	normalizePath,
	setIcon,
} from "obsidian";
import { PDFDocument } from "pdf-lib";
import type NotePDF from "../main";
import { toArrayBuffer } from "../utils/pdfInfo";
import { getTemplatesFolder } from "../utils/utils";

// one page in the new layout: either a page of the original pdf or a fresh template page
type PageItem =
	| { kind: "src"; index: number }
	| { kind: "tpl"; template: string };

const THUMB_WIDTH = 160;

/**
 * Add, delete, duplicate and reorder pages without going through Markup,
 * since inserting pages in Markup is what loses pages on iOS 26.
 * Nothing changes until Save, and Save backs up the pdf first.
 */
export class PageManagerModal extends Modal {
	plugin: NotePDF;
	file: TFile;
	bytes: ArrayBuffer;
	items: PageItem[] = [];
	templates: string[] = [];
	chosenTemplate: string;
	// rendered thumbnails as data urls, keyed "src:3" or "tpl:a4 ruled.pdf"
	thumbs: { [key: string]: string } = {};
	thumbPromises: { [key: string]: Promise<string | null> } = {};
	pdfjs: any;
	srcPdf: any; // pdf.js document of the original, for thumbnails
	gridEl: HTMLElement;
	dirty = false;
	openedMtime = 0;

	constructor(plugin: NotePDF, file: TFile) {
		super(plugin.app);
		this.plugin = plugin;
		this.file = file;
		this.chosenTemplate = plugin.settings.favoriteTemplate;
		this.modalEl.addClass("hn-pages-modal");
	}

	async onOpen() {
		const { contentEl } = this;
		this.setTitle(`Pages: ${this.file.basename}`);
		contentEl.createEl("p", { text: "Loading pages...", cls: "hn-loading" });

		try {
			this.openedMtime = this.file.stat.mtime;
			this.bytes = await this.app.vault.adapter.readBinary(this.file.path);
			this.pdfjs = await loadPdfJs();
			this.srcPdf = await this.pdfjs.getDocument({
				data: new Uint8Array(this.bytes.slice(0)),
			}).promise;
			for (let i = 0; i < this.srcPdf.numPages; i++) {
				this.items.push({ kind: "src", index: i });
			}
			const folder = await getTemplatesFolder(this.plugin);
			const { files } = await this.app.vault.adapter.list(folder);
			this.templates = files
				.map((f) => f.split("/").pop() ?? "")
				.filter((n) => /\.pdf$/i.test(n))
				.sort();
			if (this.templates.indexOf(this.chosenTemplate) < 0 && this.templates.length > 0) {
				this.chosenTemplate = this.templates[0];
			}
		} catch (error) {
			contentEl.empty();
			contentEl.createEl("p", { text: `Couldn't open this PDF: ${error.message}` });
			return;
		}

		contentEl.empty();
		this.buildControls();
		this.gridEl = contentEl.createDiv({ cls: "hn-page-grid" });
		this.buildFooter();
		await this.renderGrid();
	}

	buildControls() {
		new Setting(this.contentEl)
			.setName("New pages use")
			.addDropdown((dd) => {
				for (const t of this.templates) dd.addOption(t, t.replace(/\.pdf$/i, ""));
				dd.setValue(this.chosenTemplate);
				dd.onChange((v) => {
					this.chosenTemplate = v;
				});
			})
			.addButton((btn) =>
				btn.setButtonText("Add page at end").onClick(async () => {
					this.items.push({ kind: "tpl", template: this.chosenTemplate });
					this.dirty = true;
					await this.renderGrid();
				}),
			);
	}

	buildFooter() {
		new Setting(this.contentEl)
			.addButton((btn) =>
				btn.setButtonText("Cancel").onClick(() => this.close()),
			)
			.addButton((btn) =>
				btn
					.setButtonText("Save")
					.setCta()
					.onClick(async () => {
						btn.setDisabled(true);
						const ok = await this.save();
						if (!ok) btn.setDisabled(false);
					}),
			);
	}

	// draw all page tiles with their buttons, preserving scroll position
	async renderGrid() {
		const prevScroll = this.gridEl.scrollTop;
		this.gridEl.empty();
		for (let pos = 0; pos < this.items.length; pos++) {
			const item = this.items[pos];
			const tile = this.gridEl.createDiv({ cls: "hn-page-tile" });
			if (item.kind === "tpl") tile.addClass("hn-page-new");

			const img = tile.createEl("img", { cls: "hn-page-thumb" });
			img.style.width = `${THUMB_WIDTH}px`;
			this.thumbFor(item).then((url) => {
				if (url) img.src = url;
			});

			const label = item.kind === "src"
				? `${pos + 1}`
				: `${pos + 1} (new, ${item.template.replace(/\.pdf$/i, "")})`;
			tile.createDiv({ cls: "hn-page-label", text: label });

			const bar = tile.createDiv({ cls: "hn-page-buttons" });
			this.tileButton(bar, "arrow-left", "Move earlier", pos === 0, () => this.move(pos, -1));
			this.tileButton(bar, "arrow-right", "Move later", pos === this.items.length - 1, () => this.move(pos, 1));
			this.tileButton(bar, "copy", "Duplicate", false, () => this.duplicate(pos));
			this.tileButton(bar, "plus", "Insert new page after", false, () => this.insertAfter(pos));
			this.tileButton(bar, "trash-2", "Delete", this.items.length === 1, () => this.remove(pos));
		}
		this.gridEl.scrollTop = prevScroll;
	}

	tileButton(
		bar: HTMLElement,
		icon: string,
		label: string,
		disabled: boolean,
		action: () => void,
	) {
		const b = bar.createEl("button", { cls: "clickable-icon", attr: { "aria-label": label } });
		setIcon(b, icon);
		b.disabled = disabled;
		b.onclick = async () => {
			action();
			this.dirty = true;
			await this.renderGrid();
		};
	}

	move(pos: number, step: number) {
		const to = pos + step;
		if (to < 0 || to >= this.items.length) return;
		const tmp = this.items[to];
		this.items[to] = this.items[pos];
		this.items[pos] = tmp;
	}

	duplicate(pos: number) {
		const item = this.items[pos];
		const copy: PageItem = item.kind === "src"
			? { kind: "src", index: item.index }
			: { kind: "tpl", template: item.template };
		this.items.splice(pos + 1, 0, copy);
	}

	insertAfter(pos: number) {
		this.items.splice(pos + 1, 0, { kind: "tpl", template: this.chosenTemplate });
	}

	remove(pos: number) {
		if (this.items.length <= 1) return;
		this.items.splice(pos, 1);
	}

	// render a page to a small image, cached and deduplicated
	async thumbFor(item: PageItem): Promise<string | null> {
		const key = item.kind === "src" ? `src:${item.index}` : `tpl:${item.template}`;
		if (this.thumbs[key]) return this.thumbs[key];
		if (this.thumbPromises[key]) return this.thumbPromises[key];

		const task = (async (): Promise<string | null> => {
			let tplPdf: any = null;
			try {
				let pdf = this.srcPdf;
				let pageNumber = 1;
				if (item.kind === "src") {
					pageNumber = item.index + 1;
				} else {
					const bytes = await this.templateBytes(item.template);
					tplPdf = await this.pdfjs.getDocument({ data: new Uint8Array(bytes.slice(0)) }).promise;
					pdf = tplPdf;
				}
				const page = await pdf.getPage(pageNumber);
				const base = page.getViewport({ scale: 1 });
				// render at 2x for sharp thumbnails on the ipad screen
				const viewport = page.getViewport({ scale: (THUMB_WIDTH * 2) / base.width });
				const canvas = document.createElement("canvas");
				canvas.width = Math.ceil(viewport.width);
				canvas.height = Math.ceil(viewport.height);
				const ctx = canvas.getContext("2d");
				if (!ctx) return null;
				ctx.fillStyle = "#ffffff";
				ctx.fillRect(0, 0, canvas.width, canvas.height);
				await page.render({ canvasContext: ctx, viewport }).promise;
				this.thumbs[key] = canvas.toDataURL("image/jpeg", 0.8);
				return this.thumbs[key];
			} catch (error) {
				console.warn("Handwritten notes: thumbnail failed", error);
				return null;
			} finally {
				if (tplPdf) tplPdf.destroy();
				delete this.thumbPromises[key];
			}
		})();
		this.thumbPromises[key] = task;
		return task;
	}

	templateCache: { [name: string]: ArrayBuffer } = {};

	async templateBytes(name: string): Promise<ArrayBuffer> {
		if (!this.templateCache[name]) {
			const folder = await getTemplatesFolder(this.plugin);
			this.templateCache[name] = await this.app.vault.adapter.readBinary(
				normalizePath(`${folder}/${name}`),
			);
		}
		return this.templateCache[name];
	}

	// build the new pdf from the item list and write it over the old one
	async save(): Promise<boolean> {
		if (!this.dirty) {
			this.close();
			return true;
		}
		if (this.openedMtime && this.file.stat.mtime !== this.openedMtime) {
			new Notice(
				`${this.file.name} changed while Page Manager was open. Reopen Page Manager to avoid overwriting those changes.`,
			);
			return false;
		}
		try {
			const src = await PDFDocument.load(this.bytes, { ignoreEncryption: true });
			const out = await PDFDocument.create();
			const templateDocs: { [name: string]: PDFDocument } = {};
			for (const item of this.items) {
				if (item.kind === "src") {
					const [page] = await out.copyPages(src, [item.index]);
					out.addPage(page);
				} else {
					if (!templateDocs[item.template]) {
						templateDocs[item.template] = await PDFDocument.load(
							await this.templateBytes(item.template),
						);
					}
					const tpl = templateDocs[item.template];
					if (tpl.getPageCount() === 0) continue;
					const [page] = await out.copyPages(tpl, [0]);
					out.addPage(page);
				}
			}
			const newBytes = toArrayBuffer(await out.save());

			// back up first, then write
			await this.plugin.snapshots.snapshot(this.file, "before page edit");
			this.plugin.snapshots.markOwnWrite(this.file.path);
			this.plugin.snapshots.editedHere[this.file.path] = Date.now();
			await this.app.vault.modifyBinary(this.file, newBytes);
			new Notice(`Saved ${this.items.length} pages in ${this.file.name}`);
			this.close();
			return true;
		} catch (error) {
			console.error(error);
			new Notice(`Couldn't save pages: ${error.message}`);
			return false;
		}
	}

	onClose() {
		this.contentEl.empty();
		if (this.srcPdf) this.srcPdf.destroy();
	}
}
