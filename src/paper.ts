import { Modal, Notice, Setting, normalizePath } from "obsidian";
import { PDFDocument, rgb } from "pdf-lib";
import type NotePDF from "./main";
import { toArrayBuffer } from "./utils/pdfInfo";
import { getTemplatesFolder } from "./utils/utils";

const MM = 72 / 25.4; // points per mm

// page sizes in points, width x height
export const PAPER_SIZES: { [key: string]: { label: string; w: number; h: number } } = {
	"ipad-11": { label: 'iPad Pro 11" portrait', w: 595.28, h: 852.14 },
	"ipad-11-landscape": { label: 'iPad Pro 11" landscape', w: 852.14, h: 595.28 },
	"a4": { label: "A4 portrait", w: 595.28, h: 841.89 },
	"a4-landscape": { label: "A4 landscape", w: 841.89, h: 595.28 },
	"a5": { label: "A5 portrait", w: 419.53, h: 595.28 },
	"a5-landscape": { label: "A5 landscape", w: 595.28, h: 419.53 },
	"ipad": { label: 'iPad 13" (4:3 portrait)', w: 595.28, h: 793.7 },
	"strip-half": { label: "Half strip (A4 wide, half height)", w: 595.28, h: 420.95 },
	"strip": { label: "Strip (A4 wide, a few lines)", w: 595.28, h: 210.47 },
};

export type PaperStyle = "ruled" | "dots" | "grid" | "blank";

export interface PaperSpec {
	size: string;
	style: PaperStyle;
	spacingMm: number;
	marginLine?: boolean;
	// 0.1 (very faint) to 0.6 (darker), default 0.25
	darkness?: number;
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
	const darkness = Math.max(0.08, Math.min(0.6, spec.darkness ?? 0.25));
	const lineShade = 1 - darkness;
	const dotShade = Math.max(0.25, 1 - darkness * 1.6);
	const lineColour = rgb(lineShade, lineShade, lineShade);
	const dotColour = rgb(dotShade, dotShade, dotShade);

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
		if (spec.marginLine) {
			const marginX = 25 * MM;
			if (marginX < size.w * 0.4) {
				page.drawLine({
					start: { x: marginX, y: 0 },
					end: { x: marginX, y: size.h },
					thickness: 0.5,
					color: rgb(0.85, 0.55, 0.55),
				});
			}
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
	const margin = spec.style === "ruled" && spec.marginLine ? " margin" : "";
	return `${size} ${spec.style}${margin} ${spec.spacingMm}mm`;
}

// modal to make a paper template and drop it in the templates folder
export class PaperModal extends Modal {
	plugin: NotePDF;
	spec: PaperSpec = {
		size: "ipad-11",
		style: "ruled",
		spacingMm: 7,
		marginLine: false,
		darkness: 0.25,
	};
	makeFavourite = true;
	previewCanvas: HTMLCanvasElement | null = null;
	previewNameEl: HTMLElement | null = null;
	spacingSettingEl: HTMLElement | null = null;
	marginSettingEl: HTMLElement | null = null;
	darknessSettingEl: HTMLElement | null = null;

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
				this.renderPreview();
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
					this.updateVisibility();
					this.renderPreview();
				}),
		);
		const spacingSetting = new Setting(contentEl)
			.setName("Spacing (mm)")
			.setDesc("7 is college ruled, 5 is a common dot grid (2–30 mm)")
			.addText((t) => {
				t.inputEl.type = "number";
				t.inputEl.step = "0.5";
				t.inputEl.min = "2";
				t.inputEl.max = "30";
				t.setValue(String(this.spec.spacingMm)).onChange((v) => {
					const n = Number(v);
					if (Number.isFinite(n) && n >= 2 && n <= 30) {
						this.spec.spacingMm = n;
						t.inputEl.removeClass("hn-input-invalid");
						this.renderPreview();
					} else {
						t.inputEl.addClass("hn-input-invalid");
					}
				});
			});
		this.spacingSettingEl = spacingSetting.settingEl;

		const marginSetting = new Setting(contentEl)
			.setName("Left margin line")
			.setDesc("Adds a subtle vertical margin line 25 mm from the left edge")
			.addToggle((t) =>
				t.setValue(Boolean(this.spec.marginLine)).onChange((v) => {
					this.spec.marginLine = v;
					this.renderPreview();
				}),
			);
		this.marginSettingEl = marginSetting.settingEl;

		const darknessSetting = new Setting(contentEl)
			.setName("Line darkness")
			.setDesc("Lighter lines look cleaner when inverted in dark mode")
			.addSlider((sl) =>
				sl
					.setLimits(10, 55, 5)
					.setValue(Math.round((this.spec.darkness ?? 0.25) * 100))
					.setDynamicTooltip()
					.onChange((v) => {
						this.spec.darkness = v / 100;
						this.renderPreview();
					}),
			);
		this.darknessSettingEl = darknessSetting.settingEl;

		const previewWrap = contentEl.createDiv({ cls: "hn-paper-preview-wrap" });
		this.previewCanvas = previewWrap.createEl("canvas", { cls: "hn-paper-preview" });
		this.previewNameEl = previewWrap.createDiv({ cls: "hn-page-label" });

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

		this.updateVisibility();
		this.renderPreview();
	}

	updateVisibility() {
		const isBlank = this.spec.style === "blank";
		const isRuled = this.spec.style === "ruled";
		if (this.spacingSettingEl) this.spacingSettingEl.toggleClass("hn-hidden", isBlank);
		if (this.darknessSettingEl) this.darknessSettingEl.toggleClass("hn-hidden", isBlank);
		if (this.marginSettingEl) this.marginSettingEl.toggleClass("hn-hidden", !isRuled);
	}

	renderPreview() {
		if (!this.previewCanvas) return;
		const size = PAPER_SIZES[this.spec.size] ?? PAPER_SIZES.a4;
		const maxW = 180;
		const maxH = 190;
		const scale = Math.min(maxW / size.w, maxH / size.h);
		const dpr = window.devicePixelRatio || 1;
		const cssW = Math.round(size.w * scale);
		const cssH = Math.round(size.h * scale);
		this.previewCanvas.style.width = `${cssW}px`;
		this.previewCanvas.style.height = `${cssH}px`;
		this.previewCanvas.width = Math.round(cssW * dpr);
		this.previewCanvas.height = Math.round(cssH * dpr);
		const ctx = this.previewCanvas.getContext("2d");
		if (!ctx) return;

		ctx.scale(dpr * scale, dpr * scale);
		ctx.fillStyle = "#ffffff";
		ctx.fillRect(0, 0, size.w, size.h);

		const gap = Math.max(2, this.spec.spacingMm) * MM;
		const darkness = Math.max(0.08, Math.min(0.6, this.spec.darkness ?? 0.25));
		const lineByte = Math.round((1 - darkness) * 255);
		const dotByte = Math.round(Math.max(0.25, 1 - darkness * 1.6) * 255);

		if (this.spec.style === "ruled") {
			ctx.strokeStyle = `rgb(${lineByte},${lineByte},${lineByte})`;
			ctx.lineWidth = Math.max(0.8, 0.4 / scale);
			for (let y = gap; y < size.h - gap / 2; y += gap) {
				ctx.beginPath();
				ctx.moveTo(0, y);
				ctx.lineTo(size.w, y);
				ctx.stroke();
			}
			if (this.spec.marginLine) {
				const marginX = 25 * MM;
				if (marginX < size.w * 0.4) {
					ctx.strokeStyle = "rgb(217,140,140)";
					ctx.beginPath();
					ctx.moveTo(marginX, 0);
					ctx.lineTo(marginX, size.h);
					ctx.stroke();
				}
			}
		} else if (this.spec.style === "grid") {
			ctx.strokeStyle = `rgb(${lineByte},${lineByte},${lineByte})`;
			ctx.lineWidth = Math.max(0.7, 0.3 / scale);
			for (let y = gap; y < size.h; y += gap) {
				ctx.beginPath();
				ctx.moveTo(0, y);
				ctx.lineTo(size.w, y);
				ctx.stroke();
			}
			for (let x = gap; x < size.w; x += gap) {
				ctx.beginPath();
				ctx.moveTo(x, 0);
				ctx.lineTo(x, size.h);
				ctx.stroke();
			}
		} else if (this.spec.style === "dots") {
			ctx.fillStyle = `rgb(${dotByte},${dotByte},${dotByte})`;
			const r = Math.max(0.9, 0.6 / scale);
			for (let y = gap; y < size.h - gap / 2; y += gap) {
				for (let x = gap; x < size.w - gap / 2; x += gap) {
					ctx.beginPath();
					ctx.arc(x, y, r, 0, Math.PI * 2);
					ctx.fill();
				}
			}
		}
		if (this.previewNameEl) {
			this.previewNameEl.setText(`${paperName(this.spec)}.pdf`);
		}
	}

	async make() {
		try {
			const folder = await getTemplatesFolder(this.plugin);
			const name = `${paperName(this.spec)}.pdf`;
			const path = normalizePath(`${folder}/${name}`);
			const existed = await this.app.vault.adapter.exists(path);
			const bytes = await makePaper(this.spec);
			await this.app.vault.adapter.writeBinary(path, toArrayBuffer(bytes));
			if (this.makeFavourite) {
				this.plugin.settings.favoriteTemplate = name;
				await this.plugin.saveSettings();
			}
			const verb = existed ? "Updated" : "Made";
			new Notice(`${verb} ${name}${this.makeFavourite ? ", new notes will use it" : ""}`);
		} catch (error) {
			new Notice(`Couldn't make paper: ${error.message}`);
		}
	}

	onClose() {
		this.contentEl.empty();
	}
}
