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
const NOT_WRITING = ["/Link", "/Popup", "/Widget", "/Watermark"];

// extract visual depth (0 = top, 1 = bottom) of a point in unrotated PDF coords
function pointDepth(
	x: number,
	y: number,
	box: { x: number; y: number; width: number; height: number },
	rot: number,
): number {
	if (rot === 90) return (x - box.x) / box.width;
	if (rot === 180) return (y - box.y) / box.height;
	if (rot === 270) return (box.x + box.width - x) / box.width;
	return (box.y + box.height - y) / box.height;
}

// lowest point of the writing on a page, as a fraction of page height from the top
function writtenDepth(page: ReturnType<PDFDocument["getPage"]>): number {
	const box = page.getCropBox() ?? page.getMediaBox();
	if (box.width <= 0 || box.height <= 0) return 0;
	const annots = page.node.lookup(PDFName.of("Annots"));
	if (!(annots instanceof PDFArray)) return 0;
	const rot = ((page.getRotation().angle % 360) + 360) % 360;

	let maxDepth = 0;
	for (let i = 0; i < annots.size(); i++) {
		const annot = annots.lookup(i);
		if (!(annot instanceof PDFDict)) continue;
		const subtype = String(annot.get(PDFName.of("Subtype")));
		if (NOT_WRITING.indexOf(subtype) >= 0) continue;

		// Prefer actual InkList stroke points when present (Apple Markup sometimes
		// writes a loose or full-page Rect around ink annotations).
		const inkList = annot.lookup(PDFName.of("InkList"));
		if (inkList instanceof PDFArray && inkList.size() > 0) {
			let usedInk = false;
			for (let s = 0; s < inkList.size(); s++) {
				const stroke = inkList.lookup(s);
				if (!(stroke instanceof PDFArray)) continue;
				for (let p = 0; p + 1 < stroke.size(); p += 2) {
					const xn = stroke.lookup(p);
					const yn = stroke.lookup(p + 1);
					if (xn instanceof PDFNumber && yn instanceof PDFNumber) {
						usedInk = true;
						const d = pointDepth(xn.asNumber(), yn.asNumber(), box, rot);
						if (d > maxDepth) maxDepth = d;
					}
				}
			}
			if (usedInk) continue;
		}

		const rect = annot.lookup(PDFName.of("Rect"));
		if (!(rect instanceof PDFArray) || rect.size() < 4) continue;
		const x0 = rect.lookup(0);
		const y0 = rect.lookup(1);
		const x1 = rect.lookup(2);
		const y1 = rect.lookup(3);
		if (
			!(x0 instanceof PDFNumber) ||
			!(y0 instanceof PDFNumber) ||
			!(x1 instanceof PDFNumber) ||
			!(y1 instanceof PDFNumber)
		) {
			continue;
		}
		const xs = [x0.asNumber(), x1.asNumber()];
		const ys = [y0.asNumber(), y1.asNumber()];
		// Skip full-page stamp/background rects that cover >98% of both axes
		if (
			subtype === "/Stamp" &&
			Math.abs(xs[1] - xs[0]) >= box.width * 0.98 &&
			Math.abs(ys[1] - ys[0]) >= box.height * 0.98
		) {
			continue;
		}
		for (const x of xs) {
			for (const y of ys) {
				const d = pointDepth(x, y, box, rot);
				if (d > maxDepth) maxDepth = d;
			}
		}
	}
	return Math.max(0, Math.min(1, maxDepth));
}

// cache keyed by path, thrown away when the file's mtime changes (caches failures too)
const cache: { [path: string]: { mtime: number; info: PdfInfo | null } } = {};
// coalesce concurrent reads of the same path+mtime
const inFlight: { [key: string]: Promise<PdfInfo | null> } = {};

export function invalidatePdfInfo(path: string): void {
	delete cache[normalizePath(path)];
}

// read page count and page shape straight from bytes
export async function pdfInfoFromBytes(bytes: ArrayBuffer): Promise<PdfInfo> {
	const doc = await PDFDocument.load(bytes, {
		ignoreEncryption: true,
		updateMetadata: false,
	});
	const pages = doc.getPageCount();
	let ratio = 1.414;
	if (pages > 0) {
		const first = doc.getPage(0);
		const box = first.getCropBox() ?? first.getMediaBox();
		const rot = ((first.getRotation().angle % 360) + 360) % 360;
		const w = rot === 90 || rot === 270 ? box.height : box.width;
		const h = rot === 90 || rot === 270 ? box.width : box.height;
		if (w > 0) ratio = h / w;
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
	const norm = normalizePath(file.path);
	const mtime = file.stat.mtime;
	const hit = cache[norm];
	if (hit && hit.mtime === mtime) return hit.info;

	const flightKey = `${norm}:${mtime}`;
	if (inFlight[flightKey]) return inFlight[flightKey];

	const p = (async () => {
		try {
			const bytes = await app.vault.adapter.readBinary(norm);
			const info = await pdfInfoFromBytes(bytes);
			cache[norm] = { mtime, info };
			return info;
		} catch (error) {
			// a half written or broken pdf, cache null for this mtime so we don't spin
			console.warn("Handwritten notes: could not read pdf", file.path, error);
			cache[norm] = { mtime, info: null };
			return null;
		} finally {
			delete inFlight[flightKey];
		}
	})();
	inFlight[flightKey] = p;
	return p;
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
