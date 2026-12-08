import { type App, type TFile } from "obsidian";
import { PDFDocument, PDFName } from "pdf-lib";
import { type PdfInfo, toArrayBuffer } from "./utils/pdfInfo";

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
