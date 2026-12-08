import { Modal, Notice, Setting, type TFile, loadPdfJs } from "obsidian";
import type NotePDF from "../main";
import type { Snapshot } from "../safety";

// lists the backups of one pdf, newest first, with preview and restore buttons
export class SnapshotModal extends Modal {
	plugin: NotePDF;
	file: TFile;
	previewEl: HTMLElement | null = null;
	pdfjs: any = null;

	constructor(plugin: NotePDF, file: TFile) {
		super(plugin.app);
		this.plugin = plugin;
		this.file = file;
	}

	async onOpen() {
		const { contentEl } = this;
		this.setTitle(`History: ${this.file.basename}`);
		const snaps = await this.plugin.snapshots.list(this.file.path);
		if (snaps.length === 0) {
			contentEl.createEl("p", {
				text: "No backups yet. One is made every time you open this note to write in it, and after every save.",
			});
			return;
		}
		contentEl.createEl("p", {
			text: "Backups are kept on this device only. Restoring backs up the current version first, so you can undo it.",
			cls: "setting-item-description",
		});
		this.previewEl = contentEl.createDiv({ cls: "hn-snapshot-preview" });
		const list = contentEl.createDiv({ cls: "hn-snapshot-list" });
		for (const snap of snaps) {
			const isCurrent = await this.plugin.snapshots.matchesCurrent(this.file, snap);
			const when = new Date(snap.time).toLocaleString();
			const size = snap.size > 1024 * 1024
				? `${(snap.size / 1024 / 1024).toFixed(1)} MB`
				: `${Math.round(snap.size / 1024)} KB`;
			const setting = new Setting(list)
				.setName(isCurrent ? `${when} (current)` : when)
				.setDesc(`${snap.pages} page${snap.pages === 1 ? "" : "s"}, ${size}, ${snap.reason}`)
				.addButton((btn) =>
					btn.setButtonText("Preview").onClick(async () => {
						btn.setDisabled(true);
						await this.showPreview(snap);
						btn.setDisabled(false);
					}),
				)
				.addButton((btn) =>
					btn
						.setButtonText("Restore")
						.setDisabled(isCurrent)
						.onClick(async () => {
							try {
								await this.plugin.snapshots.restore(this.file, snap);
								this.close();
							} catch (error) {
								new Notice(`Restore failed: ${error.message}`);
							}
						}),
				);
			if (isCurrent) setting.settingEl.addClass("hn-snapshot-current");
		}
	}

	async showPreview(snap: Snapshot) {
		if (!this.previewEl) return;
		this.previewEl.empty();
		this.previewEl.createEl("p", { text: "Rendering preview...", cls: "setting-item-description" });
		let pdf: any = null;
		try {
			if (!this.pdfjs) this.pdfjs = await loadPdfJs();
			const bytes = await this.app.vault.adapter.readBinary(snap.path);
			pdf = await this.pdfjs.getDocument({ data: new Uint8Array(bytes.slice(0)) }).promise;
			this.previewEl.empty();
			const header = this.previewEl.createDiv({ cls: "hn-snapshot-preview-header" });
			header.createSpan({
				text: `Preview: ${new Date(snap.time).toLocaleString()} (${pdf.numPages} page${pdf.numPages === 1 ? "" : "s"})`,
			});
			const closeBtn = header.createEl("button", { text: "Hide" });
			closeBtn.onclick = () => this.previewEl?.empty();

			const strip = this.previewEl.createDiv({ cls: "hn-snapshot-preview-strip" });
			const maxPages = Math.min(pdf.numPages, 6);
			for (let p = 1; p <= maxPages; p++) {
				const page = await pdf.getPage(p);
				const base = page.getViewport({ scale: 1 });
				const viewport = page.getViewport({ scale: 280 / base.width });
				const canvas = document.createElement("canvas");
				canvas.width = Math.ceil(viewport.width);
				canvas.height = Math.ceil(viewport.height);
				const ctx = canvas.getContext("2d");
				if (!ctx) continue;
				ctx.fillStyle = "#ffffff";
				ctx.fillRect(0, 0, canvas.width, canvas.height);
				await page.render({ canvasContext: ctx, viewport }).promise;
				const tile = strip.createDiv({ cls: "hn-snapshot-preview-tile" });
				const img = tile.createEl("img");
				img.src = canvas.toDataURL("image/jpeg", 0.75);
				tile.createDiv({ text: `Page ${p}`, cls: "hn-page-label" });
			}
			if (pdf.numPages > maxPages) {
				strip.createDiv({
					text: `+${pdf.numPages - maxPages} more`,
					cls: "hn-page-label",
				});
			}
		} catch (error) {
			this.previewEl.empty();
			this.previewEl.createEl("p", { text: `Couldn't preview backup: ${error.message}` });
		} finally {
			if (pdf) pdf.destroy();
		}
	}

	onClose() {
		this.contentEl.empty();
	}
}
