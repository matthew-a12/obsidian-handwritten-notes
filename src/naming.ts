import { type App, type Editor, TFile, normalizePath } from "obsidian";

// characters that can't go in file names on windows, mac or ios, plus link breakers
const BAD_CHARS = /[\\/:*?"<>|#^[\]]/g;

function clean(text: string): string {
	return text.replace(BAD_CHARS, " ").replace(/\s+/g, " ").trim().slice(0, 80);
}

// heading the cursor sits under, or "" if there isn't one
function headingAboveCursor(app: App, editor: Editor | undefined): string {
	const file = app.workspace.getActiveFile();
	if (!editor || !file) return "";
	const line = editor.getCursor().line;
	const headings = app.metadataCache.getFileCache(file)?.headings ?? [];
	let found = "";
	for (const h of headings) {
		if (h.position.start.line <= line) found = h.heading;
		else break;
	}
	return found;
}

/**
 * Name for a new handwritten pdf: "<note> - <heading>", or just "<note>"
 * at the top of a note. Falls back to the date with no note open.
 */
export function suggestName(app: App, editor?: Editor): string {
	const note = app.workspace.getActiveFile();
	const base = note && note.extension === "md" ? clean(note.basename) : "";
	const heading = clean(headingAboveCursor(app, editor));
	if (base && heading && heading !== base) return `${base} - ${heading}`;
	if (base) return base;
	return `Handwritten ${new Date().toISOString().split("T")[0]}`;
}

// add " 2", " 3"... until the path is free
export function uniquePdfPath(app: App, folder: string, name: string): string {
	let path = normalizePath(`${folder}/${name}.pdf`);
	let n = 2;
	while (app.vault.getAbstractFileByPath(path)) {
		path = normalizePath(`${folder}/${name} ${n}.pdf`);
		n++;
	}
	return path;
}

/**
 * When a note is renamed, rename the pdfs it embeds that were named after it.
 * Matches "<old>.pdf", "<old> - anything.pdf", "<old> 2.pdf" and the old
 * plugin's "<old>-note-<date>.pdf". Uses fileManager so links update.
 */
export async function renameEmbeddedPdfs(
	app: App,
	note: TFile,
	oldPath: string,
): Promise<number> {
	const oldBase = clean(oldPath.split("/").pop()?.replace(/\.md$/, "") ?? "");
	const newBase = clean(note.basename);
	if (!oldBase || oldBase === newBase) return 0;

	const embeds = app.metadataCache.getFileCache(note)?.embeds ?? [];
	let renamed = 0;
	for (const embed of embeds) {
		const target = app.metadataCache.getFirstLinkpathDest(
			embed.link.split("#")[0],
			note.path,
		);
		if (!(target instanceof TFile) || target.extension !== "pdf") continue;
		const name = target.basename;
		if (name !== oldBase && name.indexOf(`${oldBase} `) !== 0 && name.indexOf(`${oldBase}-note-`) !== 0) {
			continue;
		}
		const rest = name.slice(oldBase.length);
		const folder = target.parent?.path ?? "";
		const wanted = `${newBase}${rest}`;
		let path = normalizePath(`${folder}/${wanted}.pdf`);
		if (app.vault.getAbstractFileByPath(path)) path = uniquePdfPath(app, folder, wanted);
		// the png preview next to it, if there is one, follows along
		const preview = app.vault.getAbstractFileByPath(normalizePath(`${folder}/${name}.png`));
		await app.fileManager.renameFile(target, path);
		if (preview instanceof TFile) {
			const newPreview = path.replace(/\.pdf$/, ".png");
			if (!app.vault.getAbstractFileByPath(newPreview)) {
				await app.fileManager.renameFile(preview, newPreview);
			}
		}
		renamed++;
	}
	return renamed;
}
