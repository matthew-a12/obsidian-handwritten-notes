import {
	type App,
	ButtonComponent,
	normalizePath,
	Notice,
	type Plugin,
	TFile,
} from "obsidian";
import type NotePDF from "src/main";
import { makePaper } from "../paper";
import { DEFAULT_TEMPLATE_DIR } from "./constants";
import { toArrayBuffer } from "./pdfInfo";

/**
 * Loads the PDF template from the specified path.
 */
export async function loadPdfTemplate(
	app: App,
	path: string,
): Promise<ArrayBuffer> {
	return app.vault.adapter.readBinary(normalizePath(path));
}

/**
 * Creates a binary file in the specified path.
 */
export async function createBinaryFile(
	app: App,
	template: ArrayBuffer,
	path: string,
): Promise<void> {
	try {
		await app.vault.createBinary(path, template);
	} catch (e) {
		new Notice(
			e.message.includes("already exists")
				? "File already exists!"
				: `Error creating file! Note: ${e.message}`,
		);
		console.error(e);
	}
}

/**
 * Opens a file in the obsidian app.
 */
export async function openCreatedFile(app: App, path: string, newTab?: boolean): Promise<void> {
	const leaf = app.workspace.getLeaf(newTab);
	const file = app.vault.getAbstractFileByPath(path);

	if (file instanceof TFile) {
		await leaf.openFile(file, { active: newTab });
	}
}

/**
 * Appends an 'Annotate' button to the specified toolbar.
 */
export function appendAnnotateButton(
	toolbar: HTMLElement,
	onClick: () => Promise<void>,
): void {
	const matchingChild = toolbar.querySelector(".pdf-annotate-button");
	if (matchingChild) return;

	const button = new ButtonComponent(toolbar).setIcon("pen-tool");
	button.setTooltip("Annotate");
	button.setClass("pdf-annotate-button");
	button.setClass("clickable-icon");

	button.onClick(async () => {
		try {
			await onClick();
		} catch (error) {
			console.error("Error handling async onClick:", error);
		}
	});
}

/**
 * Initializes the templates folder if it doesn't exist and generates default
 * starter templates locally (no network required).
 */
export async function initTemplatesFolder(plugin: Plugin): Promise<void> {
	const templatesFolder = await getTemplatesFolder(plugin as NotePDF);

	try {
		await plugin.app.vault.createFolder(templatesFolder);
	} catch (e) {
		// Ignore error if folder already exists
	}

	const defaultTemplatePath = normalizePath(`${templatesFolder}/blank.pdf`);
	if (!(await fileExists(plugin.app, defaultTemplatePath))) {
		const bytes = await makePaper({ size: "a4", style: "blank", spacingMm: 7 });
		await plugin.app.vault.adapter.writeBinary(defaultTemplatePath, toArrayBuffer(bytes));
	}
}

/**
 * Checks if a file exists in the vault (including hidden/plugin folders).
 */
export async function fileExists(app: App, path: string): Promise<boolean> {
	try {
		return await app.vault.adapter.exists(path);
	} catch (err) {
		console.error("Error checking file existence");
		return false;
	}
}

/**
 * Gets the path of the template folder based on the current settings.
 */
export async function getTemplatesFolder(plugin: NotePDF): Promise<string> {
	const settings = plugin.settings;
	return settings.templatesAtCustom
		? normalizePath(settings.templatesPath)
		: normalizePath(plugin.manifest.dir + DEFAULT_TEMPLATE_DIR);
}

/**
 * Adds an icon button to a pdf toolbar once, identified by its class.
 */
export function appendToolbarButton(
	toolbar: HTMLElement,
	cls: string,
	icon: string,
	tooltip: string,
	onClick: () => void | Promise<void>,
): void {
	if (toolbar.querySelector(`.${cls}`)) return;
	const button = new ButtonComponent(toolbar).setIcon(icon);
	button.setTooltip(tooltip);
	button.setClass(cls);
	button.setClass("clickable-icon");
	button.onClick(async () => {
		try {
			await onClick();
		} catch (error) {
			console.error(`Handwritten notes: ${tooltip} failed`, error);
		}
	});
}
