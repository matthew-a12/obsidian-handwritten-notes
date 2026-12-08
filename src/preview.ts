import { type App, TFile, loadPdfJs, normalizePath } from "obsidian";
import { PDFDocument, PDFName } from "pdf-lib";
import { type PdfInfo, pdfInfoFromBytes, toArrayBuffer } from "./utils/pdfInfo";

const PREVIEW_WIDTH = 1000; // px, wide enough to read on any screen
const MAX_PREVIEW_HEIGHT = 12000; // px, stop stacking pages past this
const ROOM_BELOW = 0.05; // extra page height kept under the last writing

// where the png for a pdf goes: same folder, same name
export function previewPath(file: TFile): string {
	const folder = file.parent?.path ?? "";
	return normalizePath(`${folder}/${file.basename}.png`);
}

/**
 * Render the pdf to one png: every page down to the last one written on,
 * and that last page cropped just under the writing. White background,
 * so it reads like paper. Returns null for a blank note.
 */
export async function renderPreview(app: App, file: TFile): Promise<ArrayBuffer | null> {
	const bytes = await app.vault.adapter.readBinary(file.path);
	const info = await pdfInfoFromBytes(bytes);
	let last = -1;
	for (let i = 0; i < info.written.length; i++) if (info.written[i] > 0) last = i;
	if (last < 0) return null;

	const pdfjs = await loadPdfJs();
	const pdf = await pdfjs.getDocument({ data: new Uint8Array(bytes.slice(0)) }).promise;
	try {
		// render each page, keeping only the part we want
		const parts: HTMLCanvasElement[] = [];
		let total = 0;
		for (let i = 0; i <= last; i++) {
			const page = await pdf.getPage(i + 1);
			const base = page.getViewport({ scale: 1 });
			const viewport = page.getViewport({ scale: PREVIEW_WIDTH / base.width });
			const canvas = document.createElement("canvas");
			canvas.width = Math.ceil(viewport.width);
			canvas.height = Math.ceil(viewport.height);
			const ctx = canvas.getContext("2d");
			if (!ctx) continue;
			ctx.fillStyle = "#ffffff";
			ctx.fillRect(0, 0, canvas.width, canvas.height);
			await page.render({ canvasContext: ctx, viewport }).promise;
			let keep = canvas.height;
			if (i === last) keep = Math.ceil(Math.min(1, info.written[i] + ROOM_BELOW) * canvas.height);
			if (total + keep > MAX_PREVIEW_HEIGHT) keep = MAX_PREVIEW_HEIGHT - total;
			if (keep <= 0) break;
			const cropped = document.createElement("canvas");
			cropped.width = canvas.width;
			cropped.height = keep;
			cropped.getContext("2d")?.drawImage(canvas, 0, 0);
			parts.push(cropped);
			total += keep;
		}
		if (parts.length === 0) return null;

		// stack the pages with a thin grey gap between them
		const gap = 8;
		const out = document.createElement("canvas");
		out.width = PREVIEW_WIDTH;
		out.height = total + gap * (parts.length - 1);
		const ctx = out.getContext("2d");
		if (!ctx) return null;
		ctx.fillStyle = "#dddddd";
		ctx.fillRect(0, 0, out.width, out.height);
		let y = 0;
		for (const part of parts) {
			ctx.drawImage(part, 0, y);
			y += part.height + gap;
		}
		const blob: Blob | null = await new Promise((resolve) => out.toBlob(resolve, "image/png"));
		return blob ? await blob.arrayBuffer() : null;
	} finally {
		pdf.destroy();
	}
}

// write (or update) the png next to the pdf
export async function savePreview(app: App, file: TFile): Promise<boolean> {
	const png = await renderPreview(app, file);
	if (!png) return false;
	const path = previewPath(file);
	const existing = app.vault.getAbstractFileByPath(path);
	if (existing instanceof TFile) await app.vault.modifyBinary(existing, png);
	else await app.vault.createBinary(path, png);
	return true;
}

/**
 * Add a blank page that looks like the last one: copy the last page and
 * strip its annotations, which is where Markup keeps the ink, so only the
 * paper is left. Returns the new page count.
 */
export async function addBlankPageLikeLast(app: App, file: TFile): Promise<number> {
	const bytes = await app.vault.adapter.readBinary(file.path);
	const doc = await PDFDocument.load(bytes, { ignoreEncryption: true });
	const copySource = await PDFDocument.load(bytes, { ignoreEncryption: true });
	const last = doc.getPageCount() - 1;
	const [page] = await doc.copyPages(copySource, [last]);
	page.node.delete(PDFName.of("Annots"));
	doc.addPage(page);
	await app.vault.modifyBinary(file, toArrayBuffer(await doc.save()));
	return doc.getPageCount();
}

// true if the last page is written down past the threshold
export function lastPageFull(info: PdfInfo, threshold: number): boolean {
	if (info.pages === 0) return false;
	return info.written[info.pages - 1] >= threshold;
}
