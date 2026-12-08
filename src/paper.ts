import { Modal, Notice, Setting, normalizePath } from "obsidian";
import { PDFDocument, rgb } from "pdf-lib";
import type NotePDF from "./main";
import { toArrayBuffer } from "./utils/pdfInfo";
import { getTemplatesFolder } from "./utils/utils";

const MM = 72 / 25.4; // points per mm

// page sizes in points, width x height
export const PAPER_SIZES: { [key: string]: { label: string; w: number; h: number } } = {
	"a4": { label: "A4 portrait", w: 595.28, h: 841.89 },
	"a4-landscape": { label: "A4 landscape", w: 841.89, h: 595.28 },
	"a5": { label: "A5 portrait", w: 419.53, h: 595.28 },
	"a5-landscape": { label: "A5 landscape", w: 595.28, h: 419.53 },
	"ipad": { label: "iPad screen (4:3 portrait)", w: 595.28, h: 793.7 },
	"strip-half": { label: "Half strip (A4 wide, half height)", w: 595.28, h: 420.95 },
	"strip": { label: "Strip (A4 wide, a few lines)", w: 595.28, h: 210.47 },
};

export type PaperStyle = "ruled" | "dots" | "grid" | "blank";

export interface PaperSpec {
	size: string;
	style: PaperStyle;
	spacingMm: number;
}

// draw the paper as a one page pdf. no background fill, so only the lines
// get inverted in dark mode
export async function makePaper(spec: PaperSpec): Promise<Uint8Array> {
	const size = PAPER_SIZES[spec.size] ?? PAPER_SIZES.a4;
	const doc = await PDFDocument.create();
	doc.setTitle(paperName(spec));
	doc.setProducer("Handwritten Notes");
	const page = doc.addPage([size.w, size.h]);
	const gap = Math.max(2, spec.spacingMm) * MM;
	const lineColour = rgb(0.75, 0.75, 0.75);
	const dotColour = rgb(0.55, 0.55, 0.55);

	if (spec.style === "ruled") {
		// first line one gap down, leave a gap at the bottom
		for (let y = size.h - gap; y > gap / 2; y -= gap) {
			page.drawLine({
				start: { x: 0, y },
				end: { x: size.w, y },
				thickness: 0.4,
				color: lineColour,
			});
		}
	} else if (spec.style === "grid") {
		for (let y = size.h - gap; y > 0; y -= gap) {
			page.drawLine({ start: { x: 0, y }, end: { x: size.w, y }, thickness: 0.3, color: lineColour });
		}
		for (let x = gap; x < size.w; x += gap) {
			page.drawLine({ start: { x, y: 0 }, end: { x, y: size.h }, thickness: 0.3, color: lineColour });
		}
	} else if (spec.style === "dots") {
		for (let y = size.h - gap; y > gap / 2; y -= gap) {
			for (let x = gap; x < size.w - gap / 2; x += gap) {
				page.drawCircle({ x, y, size: 0.6, color: dotColour });
			}
		}
	}
	return doc.save();
}

export function paperName(spec: PaperSpec): string {
	const size = spec.size.replace(/-/g, " ");
	if (spec.style === "blank") return `${size} blank`;
	return `${size} ${spec.style} ${spec.spacingMm}mm`;
}

// modal to make a paper template and drop it in the templates folder
export class PaperModal extends Modal {
	plugin: NotePDF;
	spec: PaperSpec = { size: "a4", style: "ruled", spacingMm: 7 };
	makeFavourite = true;

	constructor(plugin: NotePDF) {
		super(plugin.app);
		this.plugin = plugin;
	}

	onOpen() {
		const { contentEl } = this;
		this.setTitle("Make paper");
		new Setting(contentEl).setName("Size").addDropdown((dd) => {
			for (const key in PAPER_SIZES) dd.addOption(key, PAPER_SIZES[key].label);
			dd.setValue(this.spec.size).onChange((v) => {
				this.spec.size = v;
			});
		});
		new Setting(contentEl).setName("Style").addDropdown((dd) =>
			dd
				.addOption("ruled", "Ruled lines")
				.addOption("dots", "Dot grid")
				.addOption("grid", "Squares")
				.addOption("blank", "Blank")
				.setValue(this.spec.style)
				.onChange((v) => {
					this.spec.style = v as PaperStyle;
				}),
		);
		new Setting(contentEl)
			.setName("Spacing (mm)")
			.setDesc("7 is college ruled, 5 is a common dot grid")
			.addText((t) => {
				t.inputEl.type = "number";
				t.setValue(String(this.spec.spacingMm)).onChange((v) => {
					const n = Number(v);
					if (Number.isFinite(n) && n >= 2 && n <= 30) this.spec.spacingMm = n;
				});
			});
		new Setting(contentEl).setName("Use it for new notes").addToggle((t) =>
			t.setValue(this.makeFavourite).onChange((v) => {
				this.makeFavourite = v;
			}),
		);
		new Setting(contentEl).addButton((btn) =>
			btn
				.setButtonText("Make")
				.setCta()
				.onClick(async () => {
					await this.make();
					this.close();
				}),
		);
	}

	async make() {
		try {
			const folder = await getTemplatesFolder(this.plugin);
			const name = `${paperName(this.spec)}.pdf`;
			const path = normalizePath(`${folder}/${name}`);
			const bytes = await makePaper(this.spec);
			await this.app.vault.adapter.writeBinary(path, toArrayBuffer(bytes));
			if (this.makeFavourite) {
				this.plugin.settings.favoriteTemplate = name;
				await this.plugin.saveSettings();
			}
			new Notice(`Made ${name}${this.makeFavourite ? ", new notes will use it" : ""}`);
		} catch (error) {
			new Notice(`Couldn't make paper: ${error.message}`);
		}
	}

	onClose() {
		this.contentEl.empty();
	}
}
