// Obsidian imports
import {
	ButtonComponent,
	type Editor,
	MarkdownView,
	Notice,
	Platform,
	Plugin,
	TFile,
	type View,
	normalizePath, parseLinktext, sanitizeHTMLToDom,
} from "obsidian";

// Local imports
import { PageManagerModal } from "./dialogs/PageManagerModal";
import { PdfPickerModal, embeddedPdfPaths } from "./dialogs/PdfPickerModal";
import { SnapshotModal } from "./dialogs/SnapshotModal";
import { SnapshotManager } from "./safety";
import { renameEmbeddedPdfs, suggestName, uniquePdfPath } from "./naming";
import { PaperModal } from "./paper";
import { addBlankPageLikeLast, lastPageFull, savePreview } from "./preview";
import { getPdfInfo } from "./utils/pdfInfo";
import { PDFCreatorModal } from "./dialogs/CreatorModal";
import WelcomeModal from "./dialogs/WelcomeModal";
import { NotePDFSettingsTab } from "./settings";
import { DEFAULT_SETTINGS } from "./utils/constants";
import type {
	AppWithDesktopInternalApi,
	FileSystemAdapterWithInternalApi,
} from "./utils/helpers";
import {
	FileExistsError,
	type PluginSettings,
	TemplateNotFoundError,
} from "./utils/types";
import {
	appendAnnotateButton,
	appendToolbarButton,
	createBinaryFile,
	fileExists,
	getTemplatesFolder,
	initTemplatesFolder,
	loadPdfTemplate,
	openCreatedFile,
} from "./utils/utils";

export default class NotePDF extends Plugin {
	settings: PluginSettings;
	snapshots: SnapshotManager;

	async quickCreate(dest?: string, editor?: Editor) {
		const destFolder = dest ?? (await this.getDestFolder());
		// "<note> - <heading>", numbered if it's taken
		const fileName = uniquePdfPath(this.app, destFolder, suggestName(this.app, editor))
			.split("/")
			.pop()
			?.replace(/\.pdf$/, "") ?? suggestName(this.app, editor);
		return await this.createPDF(
			fileName,
			destFolder,
			this.settings.favoriteTemplate,
		);
	}

	// Lifecycle methods
	async onload() {
		await this.loadSettings();
		this.addSettingTab(new NotePDFSettingsTab(this.app, this));
		this.snapshots = new SnapshotManager(this);

		// watch every pdf save for missing pages and keep the history going
		this.registerEvent(
			this.app.vault.on("modify", (file) => {
				if (file instanceof TFile && file.extension === "pdf") {
					this.snapshots.onModify(file);
				}
			}),
		);

		// Commands, kept short. Ids are unchanged from upstream so hotkeys and
		// the mobile toolbar (quick-create-embed) keep working.

		this.addCommand({
			id: "quick-create-embed",
			name: "Insert note",
			editorCallback: async (editor: Editor) => {
				const filePath = await this.quickCreate(undefined, editor);
				editor.replaceSelection(`![[${filePath}]]`);
			},
		});

		this.addCommand({
			id: "quick-create-embed-open",
			name: "Insert note and start writing",
			editorCallback: async (editor: Editor) => {
				const filePath = await this.quickCreate(undefined, editor);
				editor.replaceSelection(`![[${filePath}]]`);
				const pdfFile = this.app.vault.getAbstractFileByPath(filePath);
				if (!(pdfFile instanceof TFile)) return;
				await this.openEmbeddedExternal(pdfFile);
			},
		});

		this.addCommand({
			id: "modal-create-embed",
			name: "Insert note with template, name and folder",
			editorCallback: async (editor: Editor) => {
				const filePath = await this.createPDFwithModal({
					chooseDest: true,
					inEditor: true,
					editor,
				});
				editor.replaceSelection(`![[${filePath}]]`);
			},
		});

		this.addCommand({
			id: "modal-create-open",
			name: "New note in its own tab",
			callback: async () => {
				const filePath = await this.createPDFwithModal({ chooseDest: true });
				await openCreatedFile(this.app, filePath, this.settings.openInNewTab);
			},
		});

		// after a save made from this device: add a page if needed, refresh the png
		this.registerEvent(
			this.app.vault.on("modify", (file) => {
				if (file instanceof TFile && file.extension === "pdf") this.scheduleAfterSave(file);
			}),
		);

		// rename a note's handwritten pdfs along with it
		this.registerEvent(
			this.app.vault.on("rename", (file, oldPath) => {
				if (!this.settings.renameWithNote) return;
				if (!(file instanceof TFile) || file.extension !== "md") return;
				// give the metadata cache a moment to settle
				window.setTimeout(async () => {
					const n = await renameEmbeddedPdfs(this.app, file, oldPath);
					if (n > 0) new Notice(`Renamed ${n} handwritten note${n > 1 ? "s" : ""} to match`);
				}, 1000);
			}),
		);

		this.addCommand({
			id: "make-paper",
			name: "Make paper template",
			callback: () => new PaperModal(this).open(),
		});

		this.addCommand({
			id: "save-preview",
			name: "Save PNG of a note",
			callback: () =>
				this.pickPdf(async (file) => {
					const ok = await savePreview(this.app, file);
					new Notice(ok ? `Saved ${file.basename}.png` : "Nothing written yet");
				}),
		});

		this.addCommand({
			id: "manage-pages",
			name: "Manage pages",
			callback: () => this.pickPdf((file) => new PageManagerModal(this, file).open()),
		});

		this.addCommand({
			id: "show-history",
			name: "Restore from backup",
			callback: () => this.pickPdf((file) => new SnapshotModal(this, file).open()),
		});

		this.addRibbonIcon("pencil", "New handwritten note", async () => {
			const path = await this.createPDFwithModal({ chooseDest: true });
			await openCreatedFile(this.app, path, this.settings.openInNewTab);
		});

		this.app.workspace.onLayoutReady(() => {
			this.addAnnotateButton();
			initTemplatesFolder(this);
			this.registerInterval(
				window.setInterval(this.addAnnotateButton.bind(this), 100),
			);
		});
		// Show welcome modal
		if (this.settings.showWelcomeModal) {
			new WelcomeModal(this.app, this).open();
			this.settings.showWelcomeModal = false;
			await this.saveSettings();
		}
	}

	// Settings methods
	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	// PDF creation methods
	async createPDFwithModal(options: {
		chooseDest?: boolean;
		inEditor?: boolean;
		editor?: Editor;
	}): Promise<string> {
		const { chooseDest = false, inEditor = false } = options;
		const templatesFolder = await getTemplatesFolder(this);
		return new Promise<string>((resolve, reject) => {
			const modal = new PDFCreatorModal(
				this,
				templatesFolder,
				async (result) => {
					console.debug("Creating:", result);
					const destFolder = result.path ?? (await this.getDestFolder());
					const destTFolder = this.app.vault.getAbstractFileByPath(normalizePath(destFolder));
					console.debug("Destination folder:", destTFolder);
					if (!destTFolder || destTFolder instanceof TFile) {
						if (this.settings.createFolderIfNotExists) await this.app.vault.createFolder(destFolder);
						else {
							new Notice(sanitizeHTMLToDom(`<span class="error">Destination "<code>${destFolder}</code>" does not exist</span>`));
							throw new Error("Destination folder does not exist");
						}
					}
					console.info("Creating PDF", result);
					try {
						const { template, name } = result;
						const path = await this.createPDF(name, destFolder, template);
						// Resolve the promise with the path when done
						resolve(path);
					} catch (error) {
						// Reject the promise if any errors occur
						reject(error);
						console.error(error);
					}
				},
				chooseDest,
				inEditor,
			);
			modal.result.name = suggestName(this.app, options.editor);
			modal.open();
		});
	}

	/**
	 * Asynchronously creates a PDF using a given template.
	 *
	 * @param name - Name of the PDF file to be created.
	 * @param path - Directory path where the PDF will be stored.
	 * @param templateName - Name of the template to be used for creating the PDF.
	 * @returns Promise resolving to the file path of the created PDF.
	 */
	async createPDF(
		name: string,
		path: string,
		templateName: string,
	): Promise<string> {
		const filePath = normalizePath(`${path}/${name}.pdf`);

		// check if the file already exists
		if (this.app.vault.getAbstractFileByPath(filePath)) {
			throw new FileExistsError("File already exists!");
		}

		const templatePath = normalizePath(
			`${await getTemplatesFolder(this)}/${templateName}`,
		);
		if (!(await fileExists(this.app, templatePath))) {
			throw new TemplateNotFoundError("Template file not found!");
		}

		const template = await loadPdfTemplate(this.app, templatePath);
		await createBinaryFile(this.app, template, filePath);

		return filePath;
	}

	/**
	 * Returns the destination folder to be used for saving the PDF.
	 *
	 * If the setting for using relative paths is enabled, the destination folder will be the same as the current note.
	 * Otherwise, the destination folder will be the template folder.
	 * @returns File path of the destination folder to be used for saving the PDF.
	 */
	async getDestFolder(): Promise<string> {
		const { app } = this;
		if (this.settings.useRelativePaths) {
			const parentPath = app.workspace.getActiveFile()?.parent?.path;
			// maybe no file is open, for now just return the root
			if (!parentPath) {
				if (
					this.settings.defaultPath.trim() === "" ||
					this.settings.defaultPath.trim() === "/"
				)
					return app.vault.getRoot().path;
				return this.settings.defaultPath;
			}
			return parentPath;
		}
		const defaultFolderPath = normalizePath(this.settings.defaultPath); // Check if the template folder exists
		if (app.vault.getAbstractFileByPath(defaultFolderPath)) {
			return defaultFolderPath;
		}
		// Create the template folder if it doesn't exist
		await app.vault.createFolder(defaultFolderPath);
		new Notice("Template folder not found. Creating folder.");
		return defaultFolderPath;
	}


	// pick a pdf, with the ones embedded in the open note at the top
	pickPdf(onChoose: (file: TFile) => void) {
		const active = this.app.workspace.getActiveFile();
		if (active && active.extension === "pdf") {
			onChoose(active);
			return;
		}
		new PdfPickerModal(this.app, embeddedPdfPaths(this.app), onChoose).open();
	}

	// Annotation button methods, re-run every 100ms to catch newly rendered embeds
	async addAnnotateButton() {
		const markdownViews = this.app.workspace.getLeavesOfType("markdown");
		for (const leaf of markdownViews) {
			await this.addAnnotateButtonMarkdown(leaf.view as MarkdownView);
		}
		const pdfViews = this.app.workspace.getLeavesOfType("pdf");
		for (const leaf of pdfViews) {
			await this.addAnnotateButtonPDF(leaf.view as View);
		}
	}

	// buttons shared by embeds and full pdf tabs
	addPdfButtons(toolbar: HTMLElement, pdfFile: TFile) {
		appendAnnotateButton(toolbar, async () => {
			await this.openEmbeddedExternal(pdfFile);
		});
		appendToolbarButton(toolbar, "pdf-history-button", "history", "Backups", () => {
			new SnapshotModal(this, pdfFile).open();
		});
		appendToolbarButton(toolbar, "pdf-pages-button", "layout-grid", "Manage pages", () => {
			new PageManagerModal(this, pdfFile).open();
		});
	}

	async addAnnotateButtonPDF(view: View) {
		const pdfFile = (view as any).file as TFile | undefined;
		if (!pdfFile || pdfFile.extension !== "pdf") return;
		const toolbars = view.containerEl.getElementsByClassName("pdf-toolbar");
		for (let i = 0; i < toolbars.length; i++) {
			const right = toolbars[i].querySelector(".pdf-toolbar-right") as HTMLElement | null;
			this.addPdfButtons(right ?? (toolbars[i] as HTMLElement), pdfFile);
		}
		view.containerEl.toggleClass("hn-invert", this.settings.invertInDarkMode);
		await this.snapshots.ensureBaseline(pdfFile);
	}

	async addAnnotateButtonMarkdown(markdownView: MarkdownView) {
		const markdownContainer = markdownView.containerEl;
		// the note this embed lives in, for resolving relative links
		const sourcePath =
			markdownView.file?.path ?? this.app.workspace.getActiveFile()?.path ?? "";

		const pdfEmbeds = markdownContainer.querySelectorAll(".pdf-embed");
		for (const embed of Array.from(pdfEmbeds) as HTMLElement[]) {
			const src = embed.getAttribute("src");
			if (!src) continue;
			// split "note.pdf#height=300" into the file and its options,
			// the old code looked up the whole string so #height= broke the pen button
			const { path: linkPath, subpath } = parseLinktext(src);
			const options = parseEmbedOptions(subpath);
			const pdfFile = this.app.metadataCache.getFirstLinkpathDest(linkPath, sourcePath);
			if (!pdfFile || pdfFile.extension !== "pdf") continue;

			const rightToolbar = embed.querySelector(".pdf-toolbar-right") as HTMLElement | null;
			if (!rightToolbar) continue;
			this.addPdfButtons(rightToolbar, pdfFile);

			const invert = options.invert || this.settings.invertInDarkMode;
			embed.toggleClass("hn-invert", invert);
			await this.sizeEmbed(embed, pdfFile, options);
			await this.scrollToWriting(embed, pdfFile);
			await this.snapshots.ensureBaseline(pdfFile);

			// COLLAPSE BUTTON
			const leftToolbar = embed.querySelector(".pdf-toolbar-left");
			if (!leftToolbar) continue;
			const pdfContainer = embed.querySelector(".pdf-container");
			if (!pdfContainer) continue;

			const hasCollapseButton = embed.querySelector(".pdf-collapse-button");
			if (hasCollapseButton) continue;

			const collapseButton = new ButtonComponent(rightToolbar);
			collapseButton.setClass("pdf-collapse-button");
			collapseButton.setClass("clickable-icon");
			this.settings.collapseEmbeds
				? this.expandEmbed(embed, pdfContainer, leftToolbar, collapseButton)
				: this.collapseEmbed(embed, pdfContainer, leftToolbar, collapseButton);

			collapseButton.onClick(async () => {
				const isCollapsed = embed.classList.contains("pdf-embed-collapsed");
				if (isCollapsed) {
					this.collapseEmbed(embed, pdfContainer, leftToolbar, collapseButton);
				} else {
					this.expandEmbed(embed, pdfContainer, leftToolbar, collapseButton);
				}
			});
			// file name button that opens the pdf in a tab
			const pdfNameButton = new ButtonComponent(rightToolbar);
			pdfNameButton.buttonEl.addClasses(["pdf-page-numbers", "pdf-name", "clickable-icon"]);
			const toolbar = embed.querySelector(".pdf-toolbar");
			pdfNameButton.setButtonText(pdfFile.basename);
			pdfNameButton.setTooltip("Open link");
			toolbar?.insertBefore(pdfNameButton.buttonEl, rightToolbar);
			pdfNameButton.onClick(async () => {
				await openCreatedFile(this.app, pdfFile.path, this.settings.openInNewTab);
			});
		}
	}

	/**
	 * Set the embed's height. A #height= in the link always wins.
	 * Otherwise use the setting: Obsidian's default, a fixed height,
	 * or tall enough to show every page (up to a max).
	 */
	async sizeEmbed(embed: HTMLElement, pdfFile: TFile, options: EmbedOptions) {
		if (options.height) return; // obsidian already applied it
		if (embed.classList.contains("pdf-embed-collapsed")) return;
		const mode = this.settings.heightMode;
		if (mode === "obsidian") return;
		if (mode === "fixed") {
			embed.style.height = `${this.settings.fixedHeight}px`;
			return;
		}
		const width = embed.clientWidth;
		if (width === 0) return; // not laid out yet, try again next tick
		const info = await getPdfInfo(this.app, pdfFile);
		if (!info) return;
		const key = `${width}:${pdfFile.stat.mtime}:${this.settings.maxFitHeight}`;
		if (embed.dataset.hnSized === key) return;
		const toolbar = embed.querySelector(".pdf-toolbar") as HTMLElement | null;
		const toolbarHeight = toolbar?.offsetHeight || 40;
		// pdf.js fits pages to the width, minus a bit of padding, with a gap between pages
		const pageHeight = (width - 20) * info.ratio;
		const gap = 12;
		let total = toolbarHeight + info.pages * (pageHeight + gap) + gap;
		if (mode === "written") {
			// last page with anything on it
			let last = -1;
			for (let i = 0; i < info.written.length; i++) {
				if (info.written[i] > 0) last = i;
			}
			if (last < 0) {
				// blank note, show the top third of the first page to write in
				total = toolbarHeight + gap + pageHeight / 3;
			} else {
				// full pages before it, then that page down to the writing plus a little room
				const room = 0.05;
				const partial = Math.min(1, info.written[last] + room) * pageHeight;
				total = toolbarHeight + gap + last * (pageHeight + gap) + partial;
			}
		}
		const height = Math.max(150, Math.min(total, this.settings.maxFitHeight));
		embed.style.height = `${Math.round(height)}px`;
		embed.dataset.hnSized = key;
	}

	afterSaveTimers: { [path: string]: number } = {};

	// wait for the editor to finish writing, then run afterSave once
	scheduleAfterSave(file: TFile) {
		const when = this.snapshots.editedHere[file.path];
		// only on the device that did the editing, so a synced copy doesn't also add pages
		if (!when || Date.now() - when > 3 * 60 * 60 * 1000) return;
		window.clearTimeout(this.afterSaveTimers[file.path]);
		this.afterSaveTimers[file.path] = window.setTimeout(() => {
			delete this.afterSaveTimers[file.path];
			this.afterSave(file).catch((error) => console.error("Handwritten notes:", error));
		}, 4000);
	}

	async afterSave(file: TFile) {
		const info = await getPdfInfo(this.app, file);
		if (!info) return;
		if (this.settings.autoAddPage && lastPageFull(info, this.settings.autoAddThreshold)) {
			await this.snapshots.snapshot(file, "before add page");
			this.snapshots.markOwnWrite(file.path);
			const pages = await addBlankPageLikeLast(this.app, file);
			this.snapshots.autoAdded[file.path] = pages;
			new Notice(`${file.basename}: last page was nearly full, added page ${pages}`);
			// that write fires another save, which refreshes the png
			return;
		}
		if (this.settings.previewPng) await savePreview(this.app, file);
	}

	// scroll an embed so the last written page is in view, once per version of the file
	async scrollToWriting(embed: HTMLElement, pdfFile: TFile) {
		if (!this.settings.scrollToLastPage) return;
		const key = `${pdfFile.stat.mtime}`;
		if (embed.dataset.hnScrolled === key) return;
		const info = await getPdfInfo(this.app, pdfFile);
		if (!info) return;
		let last = -1;
		for (let i = 0; i < info.written.length; i++) if (info.written[i] > 0) last = i;
		if (last <= 0) {
			embed.dataset.hnScrolled = key;
			return;
		}
		const scroller = embed.querySelector(".pdf-viewer-container") as HTMLElement | null;
		const pages = embed.querySelectorAll(".pdf-viewer .page");
		const target = pages[last] as HTMLElement | undefined;
		// pages aren't laid out yet, try again on the next tick
		if (!scroller || !target || target.offsetHeight === 0) return;
		// put the bottom of the writing near the bottom of the embed
		const writingBottom = target.offsetTop + info.written[last] * target.offsetHeight;
		scroller.scrollTop = Math.max(0, writingBottom - scroller.clientHeight + 40);
		embed.dataset.hnScrolled = key;
	}

	collapseEmbed(
		embed: Element,
		pdfContainer: Element,
		leftToolbar: Element,
		collapseButton: ButtonComponent,
	) {
		collapseButton.setIcon("double-up-arrow-glyph");
		collapseButton.setTooltip("Collapse document");
		embed.toggleClass("pdf-embed-collapsed", false);
		pdfContainer.toggleClass("pdf-container-collapsed", false);
		leftToolbar.toggleClass("pdf-toolbar-left-collapsed", false);
	}

	expandEmbed(
		embed: Element,
		pdfContainer: Element,
		leftToolbar: Element,
		collapseButton: ButtonComponent,
	) {
		collapseButton.setIcon("double-down-arrow-glyph");
		collapseButton.setTooltip("Expand document");
		embed.toggleClass("pdf-embed-collapsed", true);
		pdfContainer.toggleClass("pdf-container-collapsed", true);
		leftToolbar.toggleClass("pdf-toolbar-left-collapsed", true);
	}

	// back the pdf up, then hand it to Markup / Preview / the default app
	async openEmbeddedExternal(pdfFile: TFile | null) {
		if (!pdfFile) {
			new Notice("Couldn't find the PDF for this embed");
			return;
		}
		await this.snapshots.snapshot(pdfFile, "before edit");
		this.snapshots.editedHere[pdfFile.path] = Date.now();
		if (Platform.isDesktop) {
			await (this.app as AppWithDesktopInternalApi).openWithDefaultApp(pdfFile.path);
		} else {
			await (this.app.vault.adapter as FileSystemAdapterWithInternalApi).open(pdfFile.path);
		}
	}
}

// options after the # in an embed link, e.g. #height=300&invert
interface EmbedOptions {
	height: number | null;
	invert: boolean;
}

function parseEmbedOptions(subpath: string): EmbedOptions {
	const options: EmbedOptions = { height: null, invert: false };
	const raw = (subpath || "").replace(/^#/, "");
	for (const part of raw.split(/[&#]/)) {
		const [key, value] = part.split("=");
		if (key === "height" && value) options.height = Number(value) || null;
		if (key === "invert") options.invert = true;
	}
	return options;
}
