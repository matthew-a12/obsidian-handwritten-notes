import { type App, TFile, normalizePath } from "obsidian";
import { PDFDocument } from "pdf-lib";

// basic facts about a pdf, used for loss checks and embed sizing
export interface PdfInfo {
	pages: number;
	size: number;
	// height / width of the first page, for sizing embeds
	ratio: number;
}

// cache keyed by path, thrown away when the file's mtime changes
const cache: { [path: string]: { mtime: number; info: PdfInfo } } = {};

// read page count and page shape straight from bytes
export async function pdfInfoFromBytes(bytes: ArrayBuffer): Promise<PdfInfo> {
	const doc = await PDFDocument.load(bytes, {
		ignoreEncryption: true,
		updateMetadata: false,
	});
	const pages = doc.getPageCount();
	let ratio = 1.414;
	if (pages > 0) {
		const { width, height } = doc.getPage(0).getSize();
		if (width > 0) ratio = height / width;
	}
	return { pages, size: bytes.byteLength, ratio };
}

// page info for a vault file, cached until the file changes
export async function getPdfInfo(app: App, file: TFile): Promise<PdfInfo | null> {
	const hit = cache[file.path];
	if (hit && hit.mtime === file.stat.mtime) return hit.info;
	try {
		const bytes = await app.vault.adapter.readBinary(normalizePath(file.path));
		const info = await pdfInfoFromBytes(bytes);
		cache[file.path] = { mtime: file.stat.mtime, info };
		return info;
	} catch (error) {
		// a half written or broken pdf, treat as unknown
		console.warn("Handwritten notes: could not read pdf", file.path, error);
		return null;
	}
}

// turn a Uint8Array from pdf-lib into a standalone ArrayBuffer
export function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	return bytes.buffer.slice(
		bytes.byteOffset,
		bytes.byteOffset + bytes.byteLength,
	) as ArrayBuffer;
}

// resolve a vault path to a pdf TFile, or null
export function getPdfFile(app: App, path: string): TFile | null {
	const file = app.vault.getAbstractFileByPath(normalizePath(path));
	if (file instanceof TFile && file.extension === "pdf") return file;
	return null;
}
