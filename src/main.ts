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
import { AppendPageModal } from "./dialogs/AppendPageModal";
import { PageManagerModal } from "./dialogs/PageManagerModal";
import { PdfPickerModal, embeddedPdfPaths } from "./dialogs/PdfPickerModal";
import { SnapshotModal } from "./dialogs/SnapshotModal";
import { SnapshotManager } from "./safety";
import { getPdfInfo } from "./utils/pdfInfo";
import { PDFCreatorModal } from "./dialogs/CreatorModal";
import { ChooseDestModals } from "./dialogs/PathModals";
import { TemplateSelectModal } from "./dialogs/TemplateSelectModal";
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
	appendAddPageButton,
	appendAnnotateButton,
	appendToolbarButton,
	appendPageToPdf,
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

	async quickCreate(dest?: string) {
		const destFolder = dest ?? (await this.getDestFolder());
		// Parent file + note + timestamp in date format with time
		const fileName = `${this.app.workspace.getActiveFile()?.basename}-note-${
			new Date().toISOString().split("T")[0]
		}-${new Date().getHours()}-${new Date().getMinutes()}-${new Date().getSeconds()}`;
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

		this.addCommand({
			id: "manage-pages",
			name: "Manage pages of a PDF (add, delete, reorder)",
			callback: () => this.pickPdf((file) => new PageManagerModal(this, file).open()),
		});

		this.addCommand({
			id: "show-history",
			name: "Show backups of a PDF and restore one",
			callback: () => this.pickPdf((file) => new SnapshotModal(this, file).open()),
		});

		this.addCommand({
			id: "backup-now",
			name: "Back up a PDF now",
			callback: () =>
				this.pickPdf(async (file) => {
					const snap = await this.snapshots.snapshot(file, "manual");
					if (snap) new Notice(`Backed up ${file.name}`);
				}),
		});

		/** CREATE FROM MODAL */
		this.addRibbonIcon("pencil", "Create empty handwritten note", async () => {
			const path = await this.createPDFwithModal({ chooseDest: true });
			await openCreatedFile(this.app, path, this.settings.openInNewTab);
		});

		this.addCommand({
			id: "modal-create-open",
			name: "Modal: Create and open an empty handwritten note",
			callback: async () => {
				const editor =
					this.app.workspace.getActiveViewOfType(MarkdownView)?.editor;
				const filePath = await this.createPDFwithModal({
					chooseDest: true,
					inEditor: !!editor,
				});
				await openCreatedFile(this.app, filePath, this.settings.openInNewTab);
			},
		});

		this.addCommand({
			id: "modal-create-embed",
			name: "Modal: Create and embed an empty handwritten note",
			editorCallback: async (editor: Editor) => {
				const filePath = await this.createPDFwithModal({
					chooseDest: true,
					inEditor: true,
				});
				editor.replaceSelection(`![[${filePath}]]`);
			},
		});

		/** QUICK CREATE FROM FAVORITE **/

		this.addCommand({
			id: "create-favorite",
			name: "Create from favorite template",
			callback: async () => {
				await this.quickCreate();
			},
		});

		this.addCommand({
			id: "quick-create-embed",
			name: "Create and embed from favorite template",
			editorCallback: async (editor: Editor) => {
				const filePath = await this.quickCreate();
				editor.replaceSelection(`![[${filePath}]]`);
			},
		});

		this.addCommand({
			id: "quick-create-embed-open",
			name: "Create and embed and open from favorite template",
			editorCallback: async (editor: Editor) => {
				const filePath = await this.quickCreate();
				// insert the path at the cursor

				editor.replaceSelection(`![[${filePath}]]`);

				// openCreatedFile(this.app, filePath);
				// get TFile from path
				const pdfFile = this.app.vault.getAbstractFileByPath(filePath);
				if (!pdfFile) return;
				await this.openEmbeddedExternal(pdfFile as TFile);
			},
		});

		this.addCommand({
			id: "quick-create-choose-dest",
			name: "Quick create and choose destination from modal",
			callback: async () => {
				await this.quickCreateWithDest();
			},
		});

		this.addCommand({
			id: "quick-create-choose-dest-embed",
			name: "Quick create and choose destination from modal and embed",
			editorCallback: async (editor) => {
				await this.quickCreateWithDest(editor);
			},
		});

		/** ADD PAGE TO EXISTING PDF **/

		this.addCommand({
			id: "append-page-to-pdf",
			name: "Add page to existing PDF",
			callback: async () => {
				const templatesFolder = await getTemplatesFolder(this);
				new AppendPageModal(this, templatesFolder, async (result) => {
					const templatePath = normalizePath(
						`${templatesFolder}/${result.template}`,
					);
					try {
						await appendPageToPdf(
							this.app,
							result.pdfPath,
							templatePath,
						);
					} catch (error) {
						console.error(error);
						new Notice(
							`Error adding page: ${error.message}`,
						);
					}
				}).open();
			},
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

	async quickCreateWithDest(editor?: Editor) {
		new ChooseDestModals(this.app, async (result) => {
			const dest = result.path;
			const filePath = await this.quickCreate(dest);
			if (editor) editor.replaceSelection(`![[${filePath}]]`);
			await openCreatedFile(this.app, filePath, this.settings.openInNewTab);
		}).open();
	}

	// PDF creation methods
	async createPDFwithModal(options: {
		chooseDest?: boolean;
		inEditor?: boolean;
	}): Promise<string> {
		const { chooseDest = false, inEditor = false } = options;
		const templatesFolder = await getTemplatesFolder(this);
		return new Promise<string>((resolve, reject) => {
			new PDFCreatorModal(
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
			).open();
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
		appendAddPageButton(toolbar, async () => {
			new TemplateSelectModal(this, async (templateName) => {
				await this.appendTemplatePage(pdfFile, templateName);
			}).open();
		});
	}

	async appendTemplatePage(pdfFile: TFile, templateName: string) {
		try {
			const templatesFolder = await getTemplatesFolder(this);
			const templatePath = normalizePath(`${templatesFolder}/${templateName}`);
			if (!(await fileExists(this.app, templatePath))) {
				new Notice(`Template file not found: ${templateName}`);
				return;
			}
			await this.snapshots.snapshot(pdfFile, "before add page");
			this.snapshots.markOwnWrite(pdfFile.path);
			await appendPageToPdf(this.app, pdfFile.path, templatePath);
		} catch (error) {
			new Notice(`Error adding page: ${error.message}`);
		}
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
		const total = toolbarHeight + info.pages * (pageHeight + 12) + 12;
		const height = Math.max(200, Math.min(total, this.settings.maxFitHeight));
		embed.style.height = `${Math.round(height)}px`;
		embed.dataset.hnSized = key;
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
