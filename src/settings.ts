// Obsidian imports
import {
	type App,
	MarkdownRenderer,
	Notice,
	Platform,
	PluginSettingTab,
	Setting,
	normalizePath,
} from "obsidian";

import {
	DEFAULT_ASSET_PATH,
	DEFAULT_TEMPLATE,
	DEFAULT_TEMPLATE_DIR,
} from "./utils/constants";
// Local imports
import type { AppWithDesktopInternalApi } from "./utils/helpers";

import type NotePDF from "./main";
import { PaperModal } from "./paper";
import { getTemplatesFolder, initTemplatesFolder } from "./utils/utils";

function formatBytes(bytes: number): string {
	if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
	return `${Math.round(bytes / 1024)} KB`;
}

export class NotePDFSettingsTab extends PluginSettingTab {
	private readonly plugin: NotePDF;

	constructor(app: App, plugin: NotePDF) {
		super(app, plugin);
		this.plugin = plugin;
	}

	async display(): Promise<void> {
		const { containerEl: modal } = this;
		modal.empty();
		// GENERAL SETTINGS
		new Setting(modal).setName("General").setHeading();
		this.CollapseEmbedsToggle();
		this.openInNewTabButton();
		// EMBEDS
		new Setting(modal).setName("Embeds").setHeading();
		this.embedSettings();
		// WRITING
		new Setting(modal).setName("Writing").setHeading();
		this.writingSettings();
		// SAFETY NET
		new Setting(modal).setName("Backups").setHeading();
		await this.backupSettings();
		// Generate new note
		new Setting(modal).setName("Creation").setHeading();
		this.createRelativePathToggle();
		this.createDefaultPathTextInput();
		this.createFolderIfNotExists();
		// TEMPLATES
		await this.createTemplatesSection();
		this.createTemplateFolderPath();
		await this.createSettingWithOptions();
	}

	private embedSettings(): void {
		const s = this.plugin.settings;
		new Setting(this.containerEl)
			.setName("Embed height")
			.setDesc(
				"A #height= in the link always wins. Fit to writing stops just below the last thing you wrote (scroll for the rest). Fit to pages shows every page. Both stop at the max height below.",
			)
			.addDropdown((dd) =>
				dd
					.addOption("obsidian", "Obsidian default")
					.addOption("fixed", "Fixed height")
					.addOption("written", "Fit to writing")
					.addOption("fit", "Fit to pages")
					.setValue(s.heightMode)
					.onChange(async (value) => {
						s.heightMode = value as typeof s.heightMode;
						await this.plugin.saveSettings();
						this.plugin.refreshEmbeds();
						await this.display();
					}),
			);
		if (s.heightMode === "fixed") {
			this.numberSetting(
				"Fixed height (px)",
				"",
				() => s.fixedHeight,
				(v) => {
					s.fixedHeight = v;
					this.plugin.refreshEmbeds();
				},
			);
		}
		if (s.heightMode === "fit" || s.heightMode === "written") {
			this.numberSetting(
				"Max height (px)",
				"",
				() => s.maxFitHeight,
				(v) => {
					s.maxFitHeight = v;
					this.plugin.refreshEmbeds();
				},
			);
		}
		this.toggle(
			"Compact toolbar",
			"Hide Obsidian's PDF toolbar on embeds and float just the pen, menu and collapse buttons in the corner.",
			() => s.compactToolbar,
			(v) => {
				s.compactToolbar = v;
				this.plugin.refreshEmbeds();
			},
		);
		this.toggle(
			"Scroll to your writing",
			"If an embed can't show everything, scroll it so your latest writing is in view.",
			() => s.scrollToLastPage,
			(v) => {
				s.scrollToLastPage = v;
				this.plugin.refreshEmbeds();
			},
		);
		new Setting(this.containerEl)
			.setName("Invert in dark mode")
			.setDesc(
				"Invert every handwritten embed in dark mode so black ink on white blends into the dark theme. Add #invert or #noinvert to a single embed link to override.",
			)
			.addToggle((t) =>
				t.setValue(s.invertInDarkMode).onChange(async (v) => {
					s.invertInDarkMode = v;
					await this.plugin.saveSettings();
					this.plugin.refreshEmbeds();
				}),
			);
	}

	private writingSettings(): void {
		const s = this.plugin.settings;
		this.toggle(
			"Add a page when the last one is full",
			"After you finish writing and return to Obsidian, if your writing reaches near the bottom of the last page, add a blank page that matches it.",
			() => s.autoAddPage,
			(v) => (s.autoAddPage = v),
		);
		new Setting(this.containerEl)
			.setName("How full counts as full")
			.setDesc("How far down the last page your writing has to go, in percent.")
			.addSlider((sl) =>
				sl
					.setLimits(50, 100, 5)
					.setValue(Math.round(s.autoAddThreshold * 100))
					.setDynamicTooltip()
					.onChange(async (v) => {
						s.autoAddThreshold = v / 100;
						await this.plugin.saveSettings();
					}),
			);
		this.toggle(
			"Rename with the note",
			"When you rename a note, rename the handwritten PDFs named after it.",
			() => s.renameWithNote,
			(v) => (s.renameWithNote = v),
		);
		new Setting(this.containerEl)
			.setName("Make paper")
			.setDesc("Ruled, dot or square paper in any spacing, saved to your templates.")
			.addButton((b) =>
				b.setButtonText("Make paper").onClick(() => new PaperModal(this.plugin).open()),
			);
	}

	private toggle(name: string, desc: string, get: () => boolean, set: (v: boolean) => void): void {
		new Setting(this.containerEl)
			.setName(name)
			.setDesc(desc)
			.addToggle((t) =>
				t.setValue(get()).onChange(async (v) => {
					set(v);
					await this.plugin.saveSettings();
				}),
			);
	}

	private async backupSettings(): Promise<void> {
		const s = this.plugin.settings;
		new Setting(this.containerEl)
			.setName("Back up handwritten notes")
			.setDesc(
				"Copies a PDF before you open it to write, before page edits, and after every save. Kept on this device in the hidden folder below, so they don't sync.",
			)
			.addToggle((t) =>
				t.setValue(s.snapshotsEnabled).onChange(async (v) => {
					s.snapshotsEnabled = v;
					await this.plugin.saveSettings();
				}),
			);
		new Setting(this.containerEl)
			.setName("Warn when pages go missing")
			.setDesc(
				"After a save, if the PDF lost pages or shrank a lot, show a notice with a restore button.",
			)
			.addToggle((t) =>
				t.setValue(s.warnOnLoss).onChange(async (v) => {
					s.warnOnLoss = v;
					await this.plugin.saveSettings();
				}),
			);
		this.numberSetting(
			"Backups kept per PDF",
			"Oldest ones are deleted past this.",
			() => s.snapshotsPerFile,
			(v) => (s.snapshotsPerFile = v),
		);
		new Setting(this.containerEl)
			.setName("Max backup age (days)")
			.setDesc("Delete backups older than this (always keeps at least 1 per PDF). Set 0 to keep forever.")
			.addText((text) => {
				text.inputEl.type = "number";
				text.inputEl.min = "0";
				text.setValue(String(s.snapshotMaxAgeDays)).onChange(async (value) => {
					const n = Number(value);
					if (!Number.isFinite(n) || n < 0) return;
					s.snapshotMaxAgeDays = Math.round(n);
					await this.plugin.saveSettings();
				});
			});
		new Setting(this.containerEl)
			.setName("Backup folder")
			.setDesc("Starts with a dot so Obsidian hides it and sync skips it.")
			.addText((text) =>
				text.setValue(s.snapshotFolder).onChange(async (value) => {
					s.snapshotFolder = value.trim() || ".handwritten-notes-history";
					await this.plugin.saveSettings();
				}),
			);

		// Storage summary & maintenance buttons
		const storageSetting = new Setting(this.containerEl)
			.setName("Local backup storage")
			.setDesc("Calculating...");
		let confirmClear = false;
		storageSetting
			.addButton((btn) =>
				btn.setButtonText("Prune now").onClick(async () => {
					const removed = await this.plugin.snapshots.pruneAll(s.snapshotMaxAgeDays);
					new Notice(
						removed > 0
							? `Removed ${removed} old backup${removed === 1 ? "" : "s"}`
							: "No backups needed pruning",
					);
					await this.display();
				}),
			)
			.addButton((btn) =>
				btn
					.setButtonText("Clear all")
					.setWarning()
					.onClick(async () => {
						if (!confirmClear) {
							confirmClear = true;
							btn.setButtonText("Confirm clear?");
							return;
						}
						await this.plugin.snapshots.clearAll();
						new Notice("Cleared all local handwritten note backups");
						await this.display();
					}),
			);
		this.plugin.snapshots
			.totalStorage()
			.then(({ files, bytes }) => {
				storageSetting.setDesc(
					files === 0
						? "No backups stored on this device."
						: `${files} backup${files === 1 ? "" : "s"} (${formatBytes(bytes)}) on this device.`,
				);
			})
			.catch(() => storageSetting.setDesc("Couldn't read backup folder size."));
	}

	private numberSetting(
		name: string,
		desc: string,
		get: () => number,
		set: (v: number) => void,
	): void {
		new Setting(this.containerEl)
			.setName(name)
			.setDesc(desc)
			.addText((text) => {
				text.inputEl.type = "number";
				text.setValue(String(get())).onChange(async (value) => {
					const n = Number(value);
					if (!Number.isFinite(n) || n <= 0) return;
					set(Math.round(n));
					await this.plugin.saveSettings();
				});
			});
	}

	private createFolderIfNotExists(): void {
		new Setting(this.containerEl)
			.setName("Create folder if not exists")
			.setDesc(
				"Create the folder if it does not exist when choosing destination outside of default path/relative path.",
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.createFolderIfNotExists)
					.onChange(async (value) => {
						this.plugin.settings.createFolderIfNotExists = value;
						await this.plugin.saveSettings();
					}),
			);
	}

	private CollapseEmbedsToggle(): void {
		new Setting(this.containerEl)
			.setName("Collapse embeds")
			.setDesc("Collapse embeds by default to save vertical space.")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.collapseEmbeds)
					.onChange(async (value) => {
						this.plugin.settings.collapseEmbeds = value;
						await this.plugin.saveSettings();
					}),
			);
	}

	private createRelativePathToggle(): void {
		new Setting(this.containerEl)
			.setName("Use relative path")
			.setDesc("Use relative path when creating the file.")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.useRelativePaths)
					.onChange(async (value) => {
						this.plugin.settings.useRelativePaths = value;
						await this.plugin.saveSettings();
						await this.display();
					}),
			);
	}

	private createDefaultPathTextInput(): void {
		new Setting(this.containerEl)
			.setName("Default Path for new notes")
			.setDesc(
				"Path to be used if relative path is disabled or can't be used (no active file while creating).",
			)
			.addText((text) =>
				text
					.setPlaceholder(DEFAULT_ASSET_PATH)
					.setValue(this.plugin.settings.defaultPath)
					.onChange(async (value) => {
						this.plugin.settings.defaultPath = value;
						await this.plugin.saveSettings();
					}),
			);
	}

	private async createTemplatesSection(): Promise<void> {
		const titleEl = new Setting(this.containerEl)
			.setName("Templates")
			.setHeading();
		this.createFolderButton(titleEl);
		const pluginFolder = await getTemplatesFolder(this.plugin);
		await MarkdownRenderer.render(
			this.app,
			`You can use **any** PDF as a template for the notes. Just add it to the templates folder and it will appear here. 
      \`${pluginFolder}\``,
			this.containerEl,
			"",
			this.plugin,
		);
	}

	private createTemplateFolderPath(): void {
		new Setting(this.containerEl)
			.setName("Store templates in a custom folder")
			.setDesc(
				"Store the templates in a custom folder outside the plugin path. (May resolve issues with syncing)",
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.templatesAtCustom)
					.onChange(async (value) => {
						if (!value) {
							this.plugin.settings.templatesPath = DEFAULT_TEMPLATE_DIR;
						}
						this.plugin.settings.templatesAtCustom = value;
						await this.plugin.saveSettings();
						await initTemplatesFolder(this.plugin);
						await this.display();
					}),
			);
		if (!this.plugin.settings.templatesAtCustom) return;
		new Setting(this.containerEl)
			.setName("Templates folder")
			.setDesc("Path to the templates folder.")
			.addText((text) =>
				text
					.setPlaceholder(DEFAULT_TEMPLATE_DIR)
					.setValue(this.plugin.settings.templatesPath)
					.onChange(async (value) => {
						this.plugin.settings.templatesPath = value;
						await this.plugin.saveSettings();
					}),
			);
	}

	private createFolderButton(title: Setting): void {
		title.addExtraButton((button) => {
			button
				.setIcon("sync")
				.setTooltip("Reload templates")
				.onClick(async () => {
					await initTemplatesFolder(this.plugin);
					await this.display();
				});
		});
		if (Platform.isDesktop) {
			title.addExtraButton((button) => {
				button
					.setIcon("folder")
					.setTooltip("Open templates folder in the explorer")
					.onClick(async () => {
						await (this.app as AppWithDesktopInternalApi).showInFolder(
							normalizePath(
								`${await getTemplatesFolder(this.plugin)}/${DEFAULT_TEMPLATE}`,
							),
						);
					});
			});
		}
	}

	private async createSettingWithOptions(): Promise<void> {
		const { containerEl } = this;
		await MarkdownRenderer.render(
			this.app,
			"### Available Templates",
			containerEl,
			"",
			this.plugin,
		);

		const scrollContainer = containerEl.createDiv();
		scrollContainer.addClass("settings-scroll-container");

		const templatePath = await getTemplatesFolder(this.plugin);
		const templates = await this.app.vault.adapter.list(templatePath);
		const pdfFiles = templates.files
			.filter((p) => /\.pdf$/i.test(p))
			.sort();
		for (const filePath of pdfFiles) {
			const fileName = filePath.split("/").pop();
			if (!fileName) continue;
			const title = fileName
				.replace(/\.pdf$/i, "")
				.replace(/-/g, " ")
				.replace(/\w\S*/g, (w) => w.replace(/^\w/, (c) => c.toUpperCase()));
			const setting = new Setting(scrollContainer)
				.setName(title)
				.setDesc(fileName);

			this.favoriteButton(setting, fileName);
			this.deleteButton(setting, filePath, fileName);
		}
	}

	private deleteButton(
		setting: Setting,
		filePath: string,
		fileName: string,
	): void {
		if (fileName === DEFAULT_TEMPLATE) {
			setting.addButton((button) =>
				button
					.setIcon("lock")
					.setTooltip("Default template")
					.setClass("settings-button")
					.setClass("settings-folder-button"),
			);
		} else {
			setting.addButton((button) =>
				button
					.setIcon("trash")
					.setTooltip("Delete template")
					.setClass("settings-button")
					.onClick(async () => {
						if (this.isDefaultTemplate(fileName)) {
							this.plugin.settings.favoriteTemplate = DEFAULT_TEMPLATE;
							await this.plugin.saveSettings();
						}
						try {
							await this.app.vault.adapter.remove(filePath);
							await this.display();
						} catch (err) {
							console.error(`Error deleting asset ${filePath}:`, err);
						}
					}),
			);
		}
	}

	private isDefaultTemplate(fileName: string): boolean {
		return fileName === this.plugin.settings.favoriteTemplate;
	}

	private openInNewTabButton() {
		new Setting(this.containerEl)
			.setName("Open in new tab")
			.setDesc(
				"Open the generated file in a new tab instead of the active tab.",
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.openInNewTab)
					.onChange(async (value) => {
						this.plugin.settings.openInNewTab = value;
						await this.plugin.saveSettings();
						await this.display();
					}),
			);
	}

	private favoriteButton(setting: Setting, fileName: string): void {
		setting.addButton((button) =>
			button
				.setIcon(
					this.plugin.settings.favoriteTemplate === fileName
						? "star"
						: "crossed-star",
				)
				.setTooltip("Favorite template")
				.setClass("settings-button")
				.onClick(async () => {
					if (this.isDefaultTemplate(fileName)) return;
					this.plugin.settings.favoriteTemplate = fileName;
					await this.plugin.saveSettings();
					await this.display();
				}),
		);
	}
}
