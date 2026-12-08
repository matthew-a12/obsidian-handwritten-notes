import {
	Modal,
	type PluginManifest,
	type SearchComponent,
	Setting,
} from "obsidian";
import type NotePDF from "../main";
import type { NewNote } from "../utils/types";
import { ChooseDestinationSearch } from "./PathModals";

export class PDFCreatorModal extends Modal {
	result: NewNote = {
		name: "New note",
		template: "blank.pdf",
	};
	manifest: PluginManifest;
	plugin: NotePDF;
	favoriteTemplate: string;
	onSubmitCallback: (result: NewNote) => void;
	onCancelCallback?: () => void;
	templatesFolder: string;
	chooseDest = false;
	inEditor = false;
	private submitted = false;

	constructor(
		plugin: NotePDF,
		templatesFolder: string,
		onSubmit: (result: NewNote) => void,
		chooseDest?: boolean,
		inEditor?: boolean,
		onCancel?: () => void,
	) {
		super(plugin.app);
		this.onSubmitCallback = onSubmit;
		this.onCancelCallback = onCancel;
		this.manifest = plugin.manifest;
		this.favoriteTemplate = plugin.settings.favoriteTemplate;
		this.templatesFolder = templatesFolder;
		this.chooseDest = Boolean(chooseDest);
		this.plugin = plugin;
		this.inEditor = Boolean(inEditor);
	}

	async onOpen() {
		const { contentEl } = this;
		this.setTitle("Create new note from template");
		new Setting(contentEl).setName("Name").addText((text) => {
			text.setValue(this.result.name);
			text.onChange((value) => {
				this.result.name = value;
			});
			// on enter, submit the modal
			text.inputEl.addEventListener("keydown", (e) => {
				if (e.key === "Enter") {
					this.submit();
				}
			});
		});

		// TEMPLATE DROPDOWN
		new Setting(contentEl).setName("Template").addDropdown(async (dropDown) => {
			const files = (await this.app.vault.adapter.list(this.templatesFolder)).files;
			const pdfNames: string[] = [];
			for (const filePath of files) {
				const fileName = filePath.split("/").pop();
				if (!fileName || !/\.pdf$/i.test(fileName)) continue;
				pdfNames.push(fileName);
			}
			pdfNames.sort();
			for (const fileName of pdfNames) {
				const base = fileName.replace(/\.pdf$/i, "");
				const label = base.charAt(0).toUpperCase() + base.slice(1);
				dropDown.addOption(fileName, label);
			}
			const chosen =
				pdfNames.indexOf(this.favoriteTemplate) >= 0
					? this.favoriteTemplate
					: (pdfNames[0] ?? this.favoriteTemplate);
			dropDown.setValue(chosen);
			this.result.template = chosen;
			dropDown.onChange((value) => {
				this.result.template = value;
			});
		});

		// ONLY IF CHOOSEDEST IS TRUE
		if (this.chooseDest) {
			this.result.path = this.inEditor
				? await this.plugin.getDestFolder()
				: this.plugin.settings.defaultPath;
			let search: SearchComponent | null = null;
			new Setting(contentEl)
				.setName("Destination")
				.addSearch((cb) => {
					search = cb;
					cb.setPlaceholder("Choose a folder");
					cb.setValue(this.result.path ?? "");
					new ChooseDestinationSearch(cb.inputEl, this.app, (value) => {
						this.result.path = value;
					});
					cb.clearButtonEl.onclick = (_e: MouseEvent) => {
						this.result.path = undefined;
					};
					cb.onChange((value) => {
						this.result.path = value;
					});
				})
				.addExtraButton((btn) =>
					btn
						.setIcon("refresh-ccw")
						.setTooltip("Set to default")
						.onClick(async () => {
							this.result.path = this.plugin.settings.defaultPath;
							search?.setValue(this.result.path);
						}),
				);
		}

		// SUBMIT BUTTON
		new Setting(contentEl).addButton((btn) =>
			btn
				.setButtonText("Submit")
				.setCta()
				.onClick(() => this.submit()),
		);
	}

	private submit() {
		this.submitted = true;
		this.close();
		this.result.path =
			!this.result.path || this.result.path.trim().length === 0
				? undefined
				: this.result.path;
		this.onSubmitCallback(this.result);
	}

	onClose() {
		const { contentEl } = this;
		contentEl.empty();
		if (!this.submitted && this.onCancelCallback) {
			this.onCancelCallback();
		}
	}
}
