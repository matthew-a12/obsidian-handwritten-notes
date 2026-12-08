import type { PluginSettings } from "./types";

export const DEFAULT_TEMPLATE_DIR = "/templates/";

export const DEFAULT_TEMPLATE = "blank.pdf";

export const DEFAULT_ASSET_PATH = "/handwritten-notes/";

export const DEFAULT_SETTINGS: PluginSettings = {
	defaultPath: DEFAULT_ASSET_PATH,
	useRelativePaths: false,
	showWelcomeModal: true,
	collapseEmbeds: false,
	favoriteTemplate: DEFAULT_TEMPLATE,
	templatesAtCustom: false,
	templatesPath: DEFAULT_TEMPLATE_DIR,
	openInNewTab: false,
	createFolderIfNotExists: true,
	snapshotsEnabled: true,
	snapshotFolder: ".handwritten-notes-history",
	snapshotsPerFile: 20,
	snapshotMaxAgeDays: 0,
	warnOnLoss: true,
	heightMode: "written",
	fixedHeight: 600,
	maxFitHeight: 1600,
	invertInDarkMode: false,
	scrollToLastPage: true,
	compactToolbar: true,
	autoAddPage: true,
	autoAddThreshold: 0.85,
	renameWithNote: true,
};
