import { type App, FuzzySuggestModal, TFile } from "obsidian";

// pick a pdf from the vault, pdfs embedded in the open note come first
export class PdfPickerModal extends FuzzySuggestModal<TFile> {
	onChoose: (file: TFile) => void;
	firstPaths: string[];

	constructor(app: App, firstPaths: string[], onChoose: (file: TFile) => void) {
		super(app);
		this.onChoose = onChoose;
		this.firstPaths = firstPaths;
		this.setPlaceholder("Pick a handwritten note PDF");
	}

	getItems(): TFile[] {
		const pdfs = this.app.vault.getFiles().filter((f) => f.extension === "pdf");
		const first: TFile[] = [];
		const rest: TFile[] = [];
		for (const f of pdfs) {
			if (this.firstPaths.indexOf(f.path) >= 0) first.push(f);
			else rest.push(f);
		}
		rest.sort((a, b) => b.stat.mtime - a.stat.mtime);
		return first.concat(rest);
	}

	getItemText(file: TFile): string {
		return file.path;
	}

	onChooseItem(file: TFile): void {
		this.onChoose(file);
	}
}

// pdfs embedded in the active note, used to put them at the top of the picker
export function embeddedPdfPaths(app: App): string[] {
	const active = app.workspace.getActiveFile();
	if (!active) return [];
	if (active.extension === "pdf") return [active.path];
	const cache = app.metadataCache.getFileCache(active);
	const paths: string[] = [];
	for (const embed of cache?.embeds ?? []) {
		const target = app.metadataCache.getFirstLinkpathDest(
			embed.link.split("#")[0],
			active.path,
		);
		if (target instanceof TFile && target.extension === "pdf") paths.push(target.path);
	}
	return paths;
}
