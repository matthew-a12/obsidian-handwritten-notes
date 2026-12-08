import { Modal, Notice, Setting, type TFile } from "obsidian";
import type NotePDF from "../main";

// lists the backups of one pdf, newest first, with a restore button each
export class SnapshotModal extends Modal {
	plugin: NotePDF;
	file: TFile;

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
		const list = contentEl.createDiv({ cls: "hn-snapshot-list" });
		for (const snap of snaps) {
			const when = new Date(snap.time).toLocaleString();
			const size = snap.size > 1024 * 1024
				? `${(snap.size / 1024 / 1024).toFixed(1)} MB`
				: `${Math.round(snap.size / 1024)} KB`;
			new Setting(list)
				.setName(when)
				.setDesc(`${snap.pages} page${snap.pages === 1 ? "" : "s"}, ${size}, ${snap.reason}`)
				.addButton((btn) =>
					btn.setButtonText("Restore").onClick(async () => {
						try {
							await this.plugin.snapshots.restore(this.file, snap);
							this.close();
						} catch (error) {
							new Notice(`Restore failed: ${error.message}`);
						}
					}),
				);
		}
	}

	onClose() {
		this.contentEl.empty();
	}
}
