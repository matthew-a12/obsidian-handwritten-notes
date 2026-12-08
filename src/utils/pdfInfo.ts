import { type App, TFile, normalizePath } from "obsidian";
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber } from "pdf-lib";

// basic facts about a pdf, used for loss checks and embed sizing
export interface PdfInfo {
	pages: number;
	size: number;
	// height / width of the first page, for sizing embeds
	ratio: number;
	// for each page, how far down the writing goes, as a fraction of the page
	// height (0 = nothing written). Markup saves ink as annotations, so this
	// reads their rectangles. Ink flattened into the page itself isn't seen.
	written: number[];
}

// annotation types that aren't writing
const NOT_WRITING = ["/Link", "/Popup", "/Widget"];

// lowest point of the writing on a page, as a fraction of page height from the top
function writtenDepth(page: ReturnType<PDFDocument["getPage"]>): number {
	const { height } = page.getSize();
	if (height <= 0) return 0;
	const annots = page.node.lookup(PDFName.of("Annots"));
	if (!(annots instanceof PDFArray)) return 0;
	// mediabox can start above 0, measure from its top
	const box = page.getMediaBox();
	const top = box.y + box.height;
	let lowest = top;
	for (let i = 0; i < annots.size(); i++) {
		const annot = annots.lookup(i);
		if (!(annot instanceof PDFDict)) continue;
		const subtype = String(annot.get(PDFName.of("Subtype")));
		if (NOT_WRITING.indexOf(subtype) >= 0) continue;
		const rect = annot.lookup(PDFName.of("Rect"));
		if (!(rect instanceof PDFArray) || rect.size() < 4) continue;
		const ys = [rect.lookup(1), rect.lookup(3)]
			.filter((n): n is PDFNumber => n instanceof PDFNumber)
			.map((n) => n.asNumber());
		for (const y of ys) if (y < lowest) lowest = y;
	}
	const depth = (top - lowest) / height;
	return Math.max(0, Math.min(1, depth));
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
	const written: number[] = [];
	for (let i = 0; i < pages; i++) {
		try {
			written.push(writtenDepth(doc.getPage(i)));
		} catch (error) {
			written.push(0);
		}
	}
	return { pages, size: bytes.byteLength, ratio, written };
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
