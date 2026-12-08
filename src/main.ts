// Obsidian imports
import {
	ButtonComponent,
	type Editor,
	MarkdownView,
	Menu,
	Notice,
	Platform,
	Plugin,
	TFile,
	type View,
	normalizePath,
	parseLinktext,
	setIcon,
	sanitizeHTMLToDom,
} from "obsidian";

// Local imports
import { addBlankPageLikeLast, lastPageFull } from "./autopage";
import { PDFCreatorModal } from "./dialogs/CreatorModal";
import { PageManagerModal } from "./dialogs/PageManagerModal";
import { PdfPickerModal, embeddedPdfPaths } from "./dialogs/PdfPickerModal";
import { SnapshotModal } from "./dialogs/SnapshotModal";
import WelcomeModal from "./dialogs/WelcomeModal";
import { renameEmbeddedPdfs, suggestName, uniquePdfPath } from "./naming";
import { PaperModal } from "./paper";
import { SnapshotManager } from "./safety";
import { NotePDFSettingsTab } from "./settings";
import { DEFAULT_SETTINGS } from "./utils/constants";
import type {
	AppWithDesktopInternalApi,
	FileSystemAdapterWithInternalApi,
} from "./utils/helpers";
import { getPdfInfo, invalidatePdfInfo } from "./utils/pdfInfo";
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

	private observer: MutationObserver | null = null;
	private refreshTimer: number | null = null;
	private isRefreshing = false;
	private refreshQueued = false;
	private afterSaveTimers: { [path: string]: number } = {};
	private pendingAutoAdd = new Set<string>();

	async quickCreate(dest?: string, editor?: Editor) {
		const destFolder = dest ?? (await this.getDestFolder());
		// "<note> - <heading>", numbered if it's taken
		const fileName =
			uniquePdfPath(this.app, destFolder, suggestName(this.app, editor))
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

		// watch every pdf save for missing pages, keep history going, and schedule auto-add
		this.registerEvent(
			this.app.vault.on("modify", (file) => {
				if (file instanceof TFile && file.extension === "pdf") {
					invalidatePdfInfo(file.path);
					this.snapshots.onModify(file);
					this.scheduleAfterSave(file);
					this.scheduleRefresh(250);
				}
			}),
		);

		// keep backup folders attached when PDFs are renamed, and rename embedded PDFs when notes are renamed
		this.registerEvent(
			this.app.vault.on("rename", (file, oldPath) => {
				if (file instanceof TFile && file.extension === "pdf") {
					this.snapshots.onRename(oldPath, file.path);
					return;
				}
				if (!this.settings.renameWithNote) return;
				if (!(file instanceof TFile) || file.extension !== "md") return;
				// give the metadata cache a moment to settle
				window.setTimeout(async () => {
					const n = await renameEmbeddedPdfs(this.app, file, oldPath);
					if (n > 0) new Notice(`Renamed ${n} handwritten note${n > 1 ? "s" : ""} to match`);
				}, 1000);
			}),
		);

		// Flush deferred auto-add-page checks once Obsidian regains focus (after Markup closes on iPad)
		const onReturnToApp = () => {
			if (document.visibilityState === "hidden") return;
			if (this.pendingAutoAdd.size === 0) return;
			const paths = Array.from(this.pendingAutoAdd);
			this.pendingAutoAdd.clear();
			for (const path of paths) {
				const f = this.app.vault.getAbstractFileByPath(path);
				if (f instanceof TFile && f.extension === "pdf") {
					this.scheduleAutoAddTimer(f, 1200);
				}
			}
		};
		this.registerDomEvent(window, "focus", onReturnToApp);
		this.registerDomEvent(document, "visibilitychange", onReturnToApp);

		// Commands, kept short. Ids are unchanged from upstream so hotkeys and
		// the mobile toolbar (quick-create-embed) keep working.

		this.addCommand({
			id: "quick-create-embed",
			name: "Insert note",
			editorCallback: async (editor: Editor) => {
				try {
					const filePath = await this.quickCreate(undefined, editor);
					editor.replaceSelection(`![[${filePath}]]`);
				} catch (error) {
					console.error("Handwritten notes:", error);
				}
			},
		});

		this.addCommand({
			id: "quick-create-embed-open",
			name: "Insert note and start writing",
			editorCallback: async (editor: Editor) => {
				try {
					const filePath = await this.quickCreate(undefined, editor);
					editor.replaceSelection(`![[${filePath}]]`);
					const pdfFile = this.app.vault.getAbstractFileByPath(filePath);
					if (!(pdfFile instanceof TFile)) return;
					await this.openEmbeddedExternal(pdfFile);
				} catch (error) {
					console.error("Handwritten notes:", error);
				}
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
				if (filePath) editor.replaceSelection(`![[${filePath}]]`);
			},
		});

		this.addCommand({
			id: "modal-create-open",
			name: "New note in its own tab",
			callback: async () => {
				const filePath = await this.createPDFwithModal({ chooseDest: true });
				if (filePath) await openCreatedFile(this.app, filePath, this.settings.openInNewTab);
			},
		});

		this.addCommand({
			id: "make-paper",
			name: "Make paper template",
			callback: () => new PaperModal(this).open(),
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
			if (path) await openCreatedFile(this.app, path, this.settings.openInNewTab);
		});

		this.app.workspace.onLayoutReady(() => {
			initTemplatesFolder(this);
			this.scheduleRefresh(0);
			this.setupEmbedObserver();
		});

		// Workspace events & resize trigger lightweight debounced embed refreshes
		this.registerEvent(this.app.workspace.on("layout-change", () => this.scheduleRefresh(100)));
		this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.scheduleRefresh(100)));
		this.registerEvent(this.app.workspace.on("file-open", () => this.scheduleRefresh(150)));
		this.registerDomEvent(window, "resize", () => this.scheduleRefresh(200));
		// tapping anywhere outside an open embed bar closes it
		this.registerDomEvent(document, "pointerdown", (e) => {
			const target = e.target as HTMLElement | null;
			this.closeAllBars(target?.closest(".pdf-embed") ?? undefined);
		});
		// a pdf saved from markup should resize its embeds right away
		this.registerEvent(
			this.app.vault.on("modify", (file) => {
				if (file instanceof TFile && file.extension === "pdf") this.scheduleRefresh(600);
			}),
		);

		// Show welcome modal
		if (this.settings.showWelcomeModal) {
			new WelcomeModal(this.app, this).open();
			this.settings.showWelcomeModal = false;
			await this.saveSettings();
		}
	}

	onunload() {
		if (this.observer) {
			this.observer.disconnect();
			this.observer = null;
		}
		if (this.refreshTimer !== null) {
			window.clearTimeout(this.refreshTimer);
			this.refreshTimer = null;
		}
		for (const path in this.afterSaveTimers) {
			window.clearTimeout(this.afterSaveTimers[path]);
		}
		this.afterSaveTimers = {};
		this.pendingAutoAdd.clear();
		this.snapshots?.cleanup();

		// Remove injected toolbar buttons from open views
		const selectors = [
			".pdf-annotate-button",
			".pdf-more-button",
			".hn-bar",
			".pdf-collapse-button",
		];
		for (const sel of selectors) {
			document.querySelectorAll(sel).forEach((el) => el.remove());
		}
	}

	// Watch the workspace DOM for newly rendered PDF embeds/toolbars/pages instead of polling every 100ms
	private setupEmbedObserver() {
		if (this.observer) this.observer.disconnect();
		const root = this.app.workspace.containerEl;
		if (!root) return;
		this.observer = new MutationObserver((mutations) => {
			for (const m of mutations) {
				if (m.type !== "childList" || m.addedNodes.length === 0) continue;
				for (let i = 0; i < m.addedNodes.length; i++) {
					const node = m.addedNodes[i];
					if (!(node instanceof HTMLElement)) continue;
					if (
						node.classList.contains("pdf-embed") ||
						node.classList.contains("pdf-toolbar") ||
						node.classList.contains("pdf-toolbar-right") ||
						node.classList.contains("page") ||
						node.querySelector?.(".pdf-embed, .pdf-toolbar, .pdf-viewer .page")
					) {
						this.scheduleRefresh(120);
						return;
					}
				}
			}
		});
		this.observer.observe(root, { childList: true, subtree: true });
	}

	scheduleRefresh(delayMs = 120) {
		if (this.refreshTimer !== null) window.clearTimeout(this.refreshTimer);
		this.refreshTimer = window.setTimeout(() => {
			this.refreshTimer = null;
			this.runRefresh();
		}, delayMs);
	}

	// Called by settings when embed display options change
	refreshEmbeds() {
		this.scheduleRefresh(50);
	}

	private async runRefresh() {
		if (this.isRefreshing) {
			this.refreshQueued = true;
			return;
		}
		this.isRefreshing = true;
		try {
			await this.addAnnotateButton();
		} finally {
			this.isRefreshing = false;
			if (this.refreshQueued) {
				this.refreshQueued = false;
				this.scheduleRefresh(100);
			}
		}
	}

	// Settings methods
	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	// PDF creation methods (returns null if the user cancels the modal)
	async createPDFwithModal(options: {
		chooseDest?: boolean;
		inEditor?: boolean;
		editor?: Editor;
	}): Promise<string | null> {
		const { chooseDest = false, inEditor = false } = options;
		const templatesFolder = await getTemplatesFolder(this);
		return new Promise<string | null>((resolve) => {
			const modal = new PDFCreatorModal(
				this,
				templatesFolder,
				async (result) => {
					const destFolder = result.path ?? (await this.getDestFolder());
					const destTFolder = this.app.vault.getAbstractFileByPath(normalizePath(destFolder));
					if (!destTFolder || destTFolder instanceof TFile) {
						if (this.settings.createFolderIfNotExists) {
							await this.app.vault.createFolder(destFolder);
						} else {
							new Notice(
								sanitizeHTMLToDom(
									`<span class="error">Destination "<code>${destFolder}</code>" does not exist</span>`,
								),
							);
							resolve(null);
							return;
						}
					}
					try {
						const { template, name } = result;
						const path = await this.createPDF(name, destFolder, template);
						resolve(path);
					} catch (error) {
						console.error(error);
						resolve(null);
					}
				},
				chooseDest,
				inEditor,
				() => resolve(null),
			);
			modal.result.name = suggestName(this.app, options.editor);
			modal.open();
		});
	}

	async createPDF(
		name: string,
		path: string,
		templateName: string,
	): Promise<string> {
		const filePath = normalizePath(`${path}/${name}.pdf`);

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

	async getDestFolder(): Promise<string> {
		const { app } = this;
		if (this.settings.useRelativePaths) {
			const parentPath = app.workspace.getActiveFile()?.parent?.path;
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
		const defaultFolderPath = normalizePath(this.settings.defaultPath);
		if (app.vault.getAbstractFileByPath(defaultFolderPath)) {
			return defaultFolderPath;
		}
		await app.vault.createFolder(defaultFolderPath);
		new Notice("Notes folder not found. Creating folder.");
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

	// Refresh buttons, sizing, and scrolling on all open markdown and PDF views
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
	addPdfButtons(toolbar: HTMLElement, pdfFile: TFile, view?: MarkdownView) {
		appendAnnotateButton(toolbar, async () => {
			await this.openEmbeddedExternal(pdfFile);
		});
		// everything else lives in one menu so the toolbar stays short on the ipad
		appendToolbarButton(toolbar, "pdf-more-button", "more-vertical", "More", () => {
			const menu = new Menu();
			menu.addItem((item) =>
				item.setTitle("Manage pages").setIcon("layout-grid").onClick(() => {
					new PageManagerModal(this, pdfFile).open();
				}),
			);
			menu.addItem((item) =>
				item.setTitle("Backups").setIcon("history").onClick(() => {
					new SnapshotModal(this, pdfFile).open();
				}),
			);
			menu.addItem((item) =>
				item.setTitle(`Open ${pdfFile.basename}`).setIcon("file-text").onClick(async () => {
					await openCreatedFile(this.app, pdfFile.path, this.settings.openInNewTab);
				}),
			);
			if (view && view.getMode() === "source") {
				menu.addItem((item) =>
					item.setTitle("Edit link").setIcon("code-2").onClick(() => {
						const embed = toolbar.closest(".pdf-embed") as HTMLElement | null;
						if (embed) this.editEmbedLink(view, embed);
					}),
				);
			}
			const button = toolbar.querySelector(".pdf-more-button") as HTMLElement | null;
			if (button) {
				const rect = button.getBoundingClientRect();
				menu.showAtPosition({ x: rect.left, y: rect.bottom });
			} else {
				menu.showAtMouseEvent(new MouseEvent("click"));
			}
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
		const sourcePath =
			markdownView.file?.path ?? this.app.workspace.getActiveFile()?.path ?? "";

		const pdfEmbeds = markdownContainer.querySelectorAll(".pdf-embed");
		for (const embed of Array.from(pdfEmbeds) as HTMLElement[]) {
			const src = embed.getAttribute("src");
			if (!src) continue;
			const { path: linkPath, subpath } = parseLinktext(src);
			const options = parseEmbedOptions(subpath);
			const pdfFile = this.app.metadataCache.getFirstLinkpathDest(linkPath, sourcePath);
			if (!pdfFile || pdfFile.extension !== "pdf") continue;

			const invert =
				options.invert !== null ? options.invert : this.settings.invertInDarkMode;
			embed.toggleClass("hn-invert", invert);
			embed.toggleClass("hn-compact", this.settings.compactToolbar);

			if (this.settings.compactToolbar) {
				this.buildCompactBar(embed, pdfFile, markdownView);
				await this.sizeEmbed(embed, pdfFile, options);
				await this.scrollToWriting(embed, pdfFile);
				await this.snapshots.ensureBaseline(pdfFile);
				continue;
			}
			embed.querySelector(".hn-bar")?.remove();

			const rightToolbar = embed.querySelector(".pdf-toolbar-right") as HTMLElement | null;
			if (!rightToolbar) continue;
			this.addPdfButtons(rightToolbar, pdfFile, markdownView);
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
		}
	}

	/**
	 * Our own control bar for compact embeds, floating in the top right.
	 * Normally it's just the pen. Tap the embed and it opens up with
	 * every control and a label on each. Tap anywhere else to close it.
	 */
	buildCompactBar(embed: HTMLElement, pdfFile: TFile, view: MarkdownView) {
		const existing = embed.querySelector(".hn-bar") as HTMLElement | null;
		if (existing && existing.dataset.path === pdfFile.path) return;
		existing?.remove();

		const bar = embed.createDiv({ cls: "hn-bar" });
		bar.dataset.path = pdfFile.path;
		const pdfContainer = embed.querySelector(".pdf-container");

		const add = (icon: string, label: string, extra: boolean, action: () => void) => {
			const btn = bar.createEl("button", { cls: `hn-bar-button${extra ? " hn-extra" : ""}`, attr: { "aria-label": label } });
			setIcon(btn.createSpan({ cls: "hn-bar-icon" }), icon);
			btn.createSpan({ cls: "hn-bar-label", text: label });
			btn.addEventListener("click", (event) => {
				event.preventDefault();
				event.stopPropagation();
				embed.removeClass("hn-active");
				action();
			});
			return btn;
		};

		add("pen-tool", "Write", false, () => this.openEmbeddedExternal(pdfFile));
		add("layout-grid", "Pages", true, () => new PageManagerModal(this, pdfFile).open());
		add("history", "Backups", true, () => new SnapshotModal(this, pdfFile).open());
		add("file-text", "Open", true, () => openCreatedFile(this.app, pdfFile.path, this.settings.openInNewTab));
		if (view.getMode() === "source") {
			add("code-2", "Edit link", true, () => this.editEmbedLink(view, embed));
		}
		const collapse = add("chevrons-up", "Collapse", true, () => {
			const collapsed = !embed.classList.contains("pdf-embed-collapsed");
			this.setCollapsed(embed, pdfContainer, collapse, collapsed);
			if (!collapsed) this.scheduleRefresh(50);
		});
		this.setCollapsed(embed, pdfContainer, collapse, this.settings.collapseEmbeds);

		// a tap (not a scroll) on the embed opens the full bar
		if (!embed.dataset.hnTap) {
			embed.dataset.hnTap = "1";
			let downX = 0;
			let downY = 0;
			let downAt = 0;
			embed.addEventListener("pointerdown", (e) => {
				downX = e.clientX;
				downY = e.clientY;
				downAt = Date.now();
			}, true);
			embed.addEventListener("pointerup", (e) => {
				if ((e.target as HTMLElement).closest(".hn-bar")) return;
				const moved = Math.abs(e.clientX - downX) + Math.abs(e.clientY - downY);
				if (moved > 10 || Date.now() - downAt > 500) return;
				const open = !embed.classList.contains("hn-active");
				this.closeAllBars();
				embed.toggleClass("hn-active", open);
			}, true);
		}
	}

	closeAllBars(except?: Element) {
		document.querySelectorAll(".pdf-embed.hn-active").forEach((el) => {
			if (el !== except) el.removeClass("hn-active");
		});
	}

	setCollapsed(embed: HTMLElement, pdfContainer: Element | null, button: HTMLElement, collapsed: boolean) {
		embed.toggleClass("pdf-embed-collapsed", collapsed);
		pdfContainer?.toggleClass("pdf-container-collapsed", collapsed);
		const icon = button.querySelector(".hn-bar-icon") as HTMLElement | null;
		if (icon) setIcon(icon, collapsed ? "chevrons-down" : "chevrons-up");
		const label = button.querySelector(".hn-bar-label");
		if (label) label.setText(collapsed ? "Expand" : "Collapse");
		button.setAttr("aria-label", collapsed ? "Expand" : "Collapse");
	}

	/**
	 * Put the cursor on the embed's ![[...]] line and select it, like
	 * Obsidian's own </> button, which doesn't work over a pdf on the ipad.
	 */
	editEmbedLink(view: MarkdownView, embed: HTMLElement) {
		const cm = (view.editor as any).cm;
		if (!cm || typeof cm.posAtDOM !== "function") {
			new Notice("Switch to editing mode to edit the link");
			return;
		}
		const block = (embed.closest(".cm-embed-block") as HTMLElement | null) ?? embed;
		let offset: number;
		try {
			offset = cm.posAtDOM(block);
		} catch (error) {
			new Notice("Couldn't find this embed in the note");
			return;
		}
		const editor = view.editor;
		const pos = editor.offsetToPos(offset);
		const lineText = editor.getLine(pos.line);
		editor.focus();
		editor.setSelection({ line: pos.line, ch: 0 }, { line: pos.line, ch: lineText.length });
		editor.scrollIntoView({ from: { line: pos.line, ch: 0 }, to: { line: pos.line, ch: 0 } }, true);
	}

	/**
	 * Set the embed's height. A #height= in the link always wins.
	 * Otherwise use the setting: Obsidian's default, a fixed height,
	 * fit to writing, or fit to all pages (up to maxFitHeight).
	 */
	async sizeEmbed(embed: HTMLElement, pdfFile: TFile, options: EmbedOptions) {
		if (options.height) return; // obsidian already applied it
		if (embed.classList.contains("pdf-embed-collapsed")) return;
		const mode = this.settings.heightMode;
		if (mode === "obsidian") {
			if (embed.dataset.hnSized) {
				this.setEmbedHeight(embed, null);
				delete embed.dataset.hnSized;
			}
			return;
		}
		if (mode === "fixed") {
			const key = `fixed:${this.settings.fixedHeight}`;
			if (embed.dataset.hnSized === key) return;
			this.setEmbedHeight(embed, this.settings.fixedHeight);
			embed.dataset.hnSized = key;
			return;
		}
		const width = embed.clientWidth;
		if (width === 0) {
			// not laid out yet, look again shortly
			this.scheduleRefresh(300);
			return;
		}
		const key = `${mode}:${width}:${pdfFile.stat.mtime}:${this.settings.maxFitHeight}`;
		if (embed.dataset.hnSized === key) return;

		const info = await getPdfInfo(this.app, pdfFile);
		if (!info) return;
		// the compact toolbar floats over the page, so it takes no height
		const toolbar = embed.querySelector(".pdf-toolbar") as HTMLElement | null;
		const toolbarHeight = this.settings.compactToolbar ? 0 : toolbar?.offsetHeight || 40;
		// pdf.js fits pages to the width, minus a bit of padding, with a gap between pages
		const pageHeight = (width - 20) * info.ratio;
		const gap = 12;
		let total = toolbarHeight + info.pages * (pageHeight + gap) + gap;
		if (mode === "written") {
			let last = -1;
			for (let i = 0; i < info.written.length; i++) {
				if (info.written[i] > 0) last = i;
			}
			if (last < 0) {
				// blank note, just a short strip so it doesn't take over the screen
				total = toolbarHeight + gap + Math.min(pageHeight / 3, 160);
			} else {
				const room = 0.05;
				const partial = Math.min(1, info.written[last] + room) * pageHeight;
				total = toolbarHeight + gap + last * (pageHeight + gap) + partial;
			}
		}
		const height = Math.max(150, Math.min(total, this.settings.maxFitHeight));
		this.setEmbedHeight(embed, Math.round(height));
		embed.dataset.hnSized = key;
	}

	/**
	 * Obsidian's own css and code also set the embed height (on mobile it
	 * won), so set it through a css variable with an !important rule.
	 * null hands control back to Obsidian.
	 */
	setEmbedHeight(embed: HTMLElement, px: number | null) {
		if (px === null) {
			embed.removeClass("hn-sized");
			embed.style.removeProperty("--hn-embed-height");
			return;
		}
		embed.addClass("hn-sized");
		embed.style.setProperty("--hn-embed-height", `${px}px`);
	}

	// Defer auto-add-page until Obsidian is focused/visible so we never mutate a PDF
	// while iPadOS Markup still has it open.
	scheduleAfterSave(file: TFile) {
		if (!this.settings.autoAddPage) return;
		const when = this.snapshots.editedHere[file.path];
		// only on the device that did the editing, so a synced copy doesn't also add pages
		if (!when || Date.now() - when > 3 * 60 * 60 * 1000) return;

		if (document.visibilityState === "hidden" || !document.hasFocus()) {
			this.pendingAutoAdd.add(file.path);
			return;
		}
		this.scheduleAutoAddTimer(file, 4000);
	}

	private scheduleAutoAddTimer(file: TFile, delayMs: number) {
		window.clearTimeout(this.afterSaveTimers[file.path]);
		this.afterSaveTimers[file.path] = window.setTimeout(() => {
			delete this.afterSaveTimers[file.path];
			this.afterSave(file).catch((error) => console.error("Handwritten notes:", error));
		}, delayMs);
	}

	async afterSave(file: TFile) {
		if (!this.settings.autoAddPage) return;
		const info = await getPdfInfo(this.app, file);
		if (!info) return;
		if (lastPageFull(info, this.settings.autoAddThreshold)) {
			await this.snapshots.snapshot(file, "before add page");
			this.snapshots.markOwnWrite(file.path);
			const pages = await addBlankPageLikeLast(this.app, file);
			this.snapshots.autoAdded[file.path] = pages;
			new Notice(`${file.basename}: last page was nearly full, added page ${pages}`);
		}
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
		// pages aren't laid out yet; MutationObserver will re-trigger when pdf.js renders them
		if (!scroller || !target || target.offsetHeight === 0) return;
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

// options after the # in an embed link, e.g. #height=300&invert or #noinvert
interface EmbedOptions {
	height: number | null;
	invert: boolean | null; // null = inherit global setting
}

function parseEmbedOptions(subpath: string): EmbedOptions {
	const options: EmbedOptions = { height: null, invert: null };
	const raw = (subpath || "").replace(/^#/, "");
	for (const part of raw.split(/[&#]/)) {
		const [key, value] = part.split("=");
		if (key === "height" && value) options.height = Number(value) || null;
		if (key === "invert") {
			options.invert = value === "0" || value === "false" ? false : true;
		}
		if (key === "noinvert") options.invert = false;
	}
	return options;
}
