import { Notice } from "obsidian";

// Parameters needed to create a new note
export interface NewNote {
	name: string;
	template: string;
	path?: string;
}

export interface PluginSettings {
	defaultPath: string;
	useRelativePaths: boolean;
	showWelcomeModal: boolean;
	collapseEmbeds: boolean;
	favoriteTemplate: string;
	templatesAtCustom: boolean;
	templatesPath: string;
	openInNewTab: boolean;
	createFolderIfNotExists: boolean;
	// safety net
	snapshotsEnabled: boolean;
	snapshotFolder: string;
	snapshotsPerFile: number;
	snapshotMaxAgeDays: number; // 0 = keep by count only
	warnOnLoss: boolean;
	// embeds
	heightMode: "obsidian" | "fixed" | "fit" | "written";
	fixedHeight: number;
	maxFitHeight: number;
	invertInDarkMode: boolean;
	scrollToLastPage: boolean;
	compactToolbar: boolean;
	// quality of life
	autoAddPage: boolean;
	autoAddThreshold: number; // 0 to 1, how full the last page must be
	renameWithNote: boolean;
}

export class FileExistsError extends Error {
	constructor(message?: string) {
		super(message);
		this.name = "FileExistsError";
		new Notice(message);
	}
}

export class TemplateNotFoundError extends Error {
	constructor(message?: string) {
		super(message);
		this.name = "TemplateNotFoundError";
		new Notice(message);
	}
}
