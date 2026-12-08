import { type App, Notice, TFile, normalizePath } from "obsidian";
import type NotePDF from "./main";
import { SnapshotModal } from "./dialogs/SnapshotModal";
import { type PdfInfo, getPdfInfo, invalidatePdfInfo, pdfInfoFromBytes } from "./utils/pdfInfo";

// one saved copy of a pdf
export interface Snapshot {
	path: string; // where the snapshot file lives
	time: number; // when it was taken, ms
	pages: number;
	size: number;
	reason: string; // why it was taken, e.g. "before edit"
}

// pad a number with zeros, padStart isn't in our es2015 lib
function pad(n: number, width: number): string {
	let s = String(n);
	while (s.length < width) s = `0${s}`;
	return s;
}

// filesystem safe timestamp, sorts in time order
function stamp(d: Date): string {
	return `${d.getFullYear()}${pad(d.getMonth() + 1, 2)}${pad(d.getDate(), 2)}-${pad(d.getHours(), 2)}${pad(d.getMinutes(), 2)}${pad(d.getSeconds(), 2)}-${pad(d.getMilliseconds(), 3)}`;
}

// reverse of stamp(), returns 0 if the name doesn't match
function parseStamp(s: string): number {
	const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-(\d{3})/.exec(s);
	if (!m) return 0;
	return new Date(
		Number(m[1]),
		Number(m[2]) - 1,
		Number(m[3]),
		Number(m[4]),
		Number(m[5]),
		Number(m[6]),
		Number(m[7]),
	).getTime();
}

/**
 * Keeps a rolling history of every handwritten pdf, so a bad save from
 * Markup, Preview or a sync can be undone. Snapshots live in a hidden
 * folder at the vault root, so they stay on this device and don't sync.
 */
export class SnapshotManager {
	plugin: NotePDF;
	app: App;
	// last known good state of each pdf we've seen this session
	known: { [path: string]: PdfInfo } = {};
	// files we just wrote ourselves, so our own saves don't trigger warnings
	ownWrites: { [path: string]: number } = {};
	// files that already have at least one snapshot
	hasBaseline: { [path: string]: boolean } = {};
	// files opened with the pen on this device, and when
	editedHere: { [path: string]: number } = {};
	// page count right after we auto added a blank page
	autoAdded: { [path: string]: number } = {};
	// per-file debounce timers for external modifies
	modifyTimers: { [path: string]: number } = {};
	// per-file serial promise queue so concurrent saves don't race
	locks: { [path: string]: Promise<void> } = {};

	constructor(plugin: NotePDF) {
		this.plugin = plugin;
		this.app = plugin.app;
	}

	cleanup(): void {
		for (const path in this.modifyTimers) {
			window.clearTimeout(this.modifyTimers[path]);
		}
		this.modifyTimers = {};
	}

	// run async work for one file path one at a time
	private serialize<T>(path: string, fn: () => Promise<T>): Promise<T> {
		const key = normalizePath(path);
		const prev = this.locks[key] ?? Promise.resolve();
		let result!: T;
		const next = prev
			.catch(() => {})
			.then(async () => {
				result = await fn();
			});
		this.locks[key] = next.finally(() => {
			if (this.locks[key] === next) delete this.locks[key];
		});
		return next.then(() => result);
	}

	get enabled(): boolean {
		return this.plugin.settings.snapshotsEnabled;
	}

	get root(): string {
		return normalizePath(this.plugin.settings.snapshotFolder);
	}

	// folder holding the snapshots of one pdf
	folderFor(pdfPath: string): string {
		const key = normalizePath(pdfPath).replace(/\//g, "__");
		return normalizePath(`${this.root}/${key}`);
	}

	// make a folder and its parents through the adapter (works for hidden folders)
	async ensureFolder(path: string): Promise<void> {
		const parts = normalizePath(path).split("/");
		let current = "";
		for (const part of parts) {
			current = current ? `${current}/${part}` : part;
			if (!(await this.app.vault.adapter.exists(current))) {
				await this.app.vault.adapter.mkdir(current);
			}
		}
	}

	// call before we change a pdf ourselves, so the change isn't flagged
	markOwnWrite(path: string): void {
		this.ownWrites[normalizePath(path)] = Date.now();
	}

	// list snapshots of a pdf, newest first
	async list(pdfPath: string): Promise<Snapshot[]> {
		const folder = this.folderFor(pdfPath);
		if (!(await this.app.vault.adapter.exists(folder))) return [];
		const { files } = await this.app.vault.adapter.list(folder);
		const snapshots: Snapshot[] = [];
		for (const file of files) {
			const name = file.split("/").pop() ?? "";
			// name looks like 20261208-101500-123_p3_before-edit.pdf
			const m = /^(\d{8}-\d{6}-\d{3})_p(\d+)_([a-z-]+)\.pdf$/.exec(name);
			if (!m) continue;
			const stat = await this.app.vault.adapter.stat(file);
			snapshots.push({
				path: file,
				time: parseStamp(m[1]),
				pages: Number(m[2]),
				size: stat?.size ?? 0,
				reason: m[3].replace(/-/g, " "),
			});
		}
		snapshots.sort((a, b) => b.time - a.time);
		return snapshots;
	}

	/**
	 * Save a copy of the pdf as it is right now.
	 * Skips it if the newest snapshot is byte for byte the same.
	 */
	async snapshot(file: TFile, reason: string): Promise<Snapshot | null> {
		if (!this.enabled) return null;
		return this.serialize(file.path, () => this.snapshotUnlocked(file, reason));
	}

	private async snapshotUnlocked(file: TFile, reason: string): Promise<Snapshot | null> {
		try {
			const bytes = await this.app.vault.adapter.readBinary(file.path);
			const info = await pdfInfoFromBytes(bytes).catch(() => null);
			const existing = await this.list(file.path);
			if (existing.length > 0 && existing[0].size === bytes.byteLength) {
				const last = await this.app.vault.adapter.readBinary(existing[0].path);
				if (sameBytes(last, bytes)) {
					this.hasBaseline[file.path] = true;
					if (info) this.known[file.path] = info;
					return existing[0];
				}
			}
			const folder = this.folderFor(file.path);
			await this.ensureFolder(folder);
			const pages = info ? info.pages : 0;
			const slug = reason.toLowerCase().replace(/[^a-z]+/g, "-").replace(/^-|-$/g, "");
			const name = `${stamp(new Date())}_p${pages}_${slug || "copy"}.pdf`;
			const path = normalizePath(`${folder}/${name}`);
			await this.app.vault.adapter.writeBinary(path, bytes);
			this.hasBaseline[file.path] = true;
			if (info) this.known[file.path] = info;
			await this.prune(file.path);
			return { path, time: Date.now(), pages, size: bytes.byteLength, reason };
		} catch (error) {
			console.error("Handwritten notes: snapshot failed", error);
			new Notice(`Couldn't back up ${file.name} before editing: ${error.message}`);
			return null;
		}
	}

	// keep only the newest N snapshots of a pdf (and optional max age in days)
	async prune(pdfPath: string, maxAgeDays?: number): Promise<number> {
		const keep = Math.max(1, this.plugin.settings.snapshotsPerFile);
		const days = maxAgeDays ?? this.plugin.settings.snapshotMaxAgeDays;
		const all = await this.list(pdfPath);
		const cutoff = days > 0 ? Date.now() - days * 86400 * 1000 : 0;
		let removed = 0;
		for (let i = 0; i < all.length; i++) {
			const tooMany = i >= keep;
			const tooOld = i >= 1 && cutoff > 0 && all[i].time > 0 && all[i].time < cutoff;
			if (tooMany || tooOld) {
				await this.app.vault.adapter.remove(all[i].path);
				removed++;
			}
		}
		return removed;
	}

	// follow pdf renames so backup history isn't orphaned
	async onRename(oldPath: string, newPath: string): Promise<void> {
		const oldNorm = normalizePath(oldPath);
		const newNorm = normalizePath(newPath);
		invalidatePdfInfo(oldNorm);
		if (oldNorm === newNorm) return;

		if (this.known[oldNorm]) {
			this.known[newNorm] = this.known[oldNorm];
			delete this.known[oldNorm];
		}
		if (this.hasBaseline[oldNorm]) {
			this.hasBaseline[newNorm] = true;
			delete this.hasBaseline[oldNorm];
		}
		if (this.editedHere[oldNorm]) {
			this.editedHere[newNorm] = this.editedHere[oldNorm];
			delete this.editedHere[oldNorm];
		}
		if (this.autoAdded[oldNorm] !== undefined) {
			this.autoAdded[newNorm] = this.autoAdded[oldNorm];
			delete this.autoAdded[oldNorm];
		}
		if (this.ownWrites[oldNorm]) {
			this.ownWrites[newNorm] = this.ownWrites[oldNorm];
			delete this.ownWrites[oldNorm];
		}
		if (this.modifyTimers[oldNorm]) {
			window.clearTimeout(this.modifyTimers[oldNorm]);
			delete this.modifyTimers[oldNorm];
		}

		const oldFolder = this.folderFor(oldNorm);
		const newFolder = this.folderFor(newNorm);
		if (oldFolder === newFolder) return;
		try {
			if (!(await this.app.vault.adapter.exists(oldFolder))) return;
			await this.ensureFolder(newFolder);
			const { files } = await this.app.vault.adapter.list(oldFolder);
			for (const f of files) {
				const name = f.split("/").pop();
				if (!name) continue;
				const dest = normalizePath(`${newFolder}/${name}`);
				if (!(await this.app.vault.adapter.exists(dest))) {
					await this.app.vault.adapter.rename(f, dest);
				} else {
					await this.app.vault.adapter.remove(f);
				}
			}
			await this.app.vault.adapter.rmdir(oldFolder, true);
		} catch (error) {
			console.warn("Handwritten notes: could not move backups on rename", error);
		}
	}

	// scan total backup storage on disk
	async totalStorage(): Promise<{ files: number; bytes: number }> {
		let files = 0;
		let bytes = 0;
		if (!(await this.app.vault.adapter.exists(this.root))) return { files, bytes };
		const rootList = await this.app.vault.adapter.list(this.root);
		for (const folder of rootList.folders) {
			const sub = await this.app.vault.adapter.list(folder);
			for (const f of sub.files) {
				const stat = await this.app.vault.adapter.stat(f);
				files++;
				bytes += stat?.size ?? 0;
			}
		}
		return { files, bytes };
	}

	// prune all backup folders according to snapshotsPerFile and optional maxAgeDays
	async pruneAll(maxAgeDays?: number): Promise<number> {
		if (!(await this.app.vault.adapter.exists(this.root))) return 0;
		const rootList = await this.app.vault.adapter.list(this.root);
		const keep = Math.max(1, this.plugin.settings.snapshotsPerFile);
		const cutoff = maxAgeDays && maxAgeDays > 0 ? Date.now() - maxAgeDays * 86400 * 1000 : 0;
		let removed = 0;
		for (const folder of rootList.folders) {
			const sub = await this.app.vault.adapter.list(folder);
			const items: { path: string; time: number }[] = [];
			for (const f of sub.files) {
				const name = f.split("/").pop() ?? "";
				const m = /^(\d{8}-\d{6}-\d{3})_p(\d+)_([a-z-]+)\.pdf$/.exec(name);
				items.push({ path: f, time: m ? parseStamp(m[1]) : 0 });
			}
			items.sort((a, b) => b.time - a.time);
			for (let i = 0; i < items.length; i++) {
				const tooMany = i >= keep;
				const tooOld = i >= 1 && cutoff > 0 && items[i].time > 0 && items[i].time < cutoff;
				if (tooMany || tooOld) {
					await this.app.vault.adapter.remove(items[i].path);
					removed++;
				}
			}
		}
		return removed;
	}

	// delete every backup on this device
	async clearAll(): Promise<void> {
		if (!(await this.app.vault.adapter.exists(this.root))) return;
		await this.app.vault.adapter.rmdir(this.root, true);
		this.hasBaseline = {};
	}

	// true if snapshot bytes match the current pdf on disk
	async matchesCurrent(file: TFile, snap: Snapshot): Promise<boolean> {
		try {
			if (file.stat.size !== snap.size) return false;
			const [cur, old] = await Promise.all([
				this.app.vault.adapter.readBinary(file.path),
				this.app.vault.adapter.readBinary(snap.path),
			]);
			return sameBytes(cur, old);
		} catch {
			return false;
		}
	}

	// make sure a pdf has a starting snapshot, so the first bad save can be undone
	async ensureBaseline(file: TFile): Promise<void> {
		if (!this.enabled || this.hasBaseline[file.path]) return;
		this.hasBaseline[file.path] = true; // set early so repeated triggers don't pile up
		const existing = await this.list(file.path);
		if (existing.length === 0) {
			await this.snapshot(file, "first seen");
		} else {
			const info = await getPdfInfo(this.app, file);
			if (info && !this.known[file.path]) this.known[file.path] = info;
		}
	}

	// put a snapshot back, after saving the current version so this can be undone too
	async restore(file: TFile, snap: Snapshot): Promise<void> {
		await this.snapshot(file, "before restore");
		const bytes = await this.app.vault.adapter.readBinary(snap.path);
		this.markOwnWrite(file.path);
		this.editedHere[file.path] = Date.now();
		await this.app.vault.modifyBinary(file, bytes);
		invalidatePdfInfo(file.path);
		this.known[file.path] = await pdfInfoFromBytes(bytes);
		new Notice(`Restored ${file.name} (${snap.pages} pages)`);
	}

	/**
	 * Debounced entry point for vault modify events. Coalesces rapid
	 * multi-write bursts from iOS Markup / iCloud before inspecting the PDF.
	 */
	onModify(file: TFile): void {
		if (!this.enabled || file.extension !== "pdf") return;
		const path = file.path;
		window.clearTimeout(this.modifyTimers[path]);
		this.modifyTimers[path] = window.setTimeout(() => {
			delete this.modifyTimers[path];
			this.serialize(path, () => this.handleModify(file)).catch((error) => {
				console.error("Handwritten notes: onModify failed", error);
			});
		}, 700);
	}

	private async handleModify(file: TFile): Promise<void> {
		if (!this.enabled || file.extension !== "pdf") return;
		if (!(await this.isTracked(file))) return;
		invalidatePdfInfo(file.path);

		const own = this.ownWrites[file.path];
		if (own && Date.now() - own < 5000) {
			delete this.ownWrites[file.path];
			await this.snapshotUnlocked(file, "plugin edit");
			return;
		}

		const before = this.known[file.path];
		// newest backup from before this save, the thing to restore if it went bad
		const previous = (await this.list(file.path))[0] ?? null;
		let after: PdfInfo | null = null;
		try {
			const bytes = await this.app.vault.adapter.readBinary(file.path);
			after = await pdfInfoFromBytes(bytes);
		} catch (error) {
			// broken pdf after a save is the worst case, always warn
			this.warn(file, "it can't be opened as a PDF anymore", previous);
			return;
		}

		// an editor that still had the file open can save over our auto added blank
		// page, that's not a real loss
		const autoAddedLost = this.autoAdded[file.path] === before?.pages && after.pages === before.pages - 1;
		delete this.autoAdded[file.path];
		if (before && this.plugin.settings.warnOnLoss && !autoAddedLost) {
			if (after.pages < before.pages) {
				const lost = before.pages - after.pages;
				this.warn(file, `${lost} page${lost > 1 ? "s" : ""} went missing (${before.pages} to ${after.pages})`, previous);
			} else if (before.size > 50000 && after.size < before.size * 0.6) {
				this.warn(file, `it shrank from ${kb(before.size)} to ${kb(after.size)}`, previous);
			}
		}
		await this.snapshotUnlocked(file, "after save");
	}

	// watch pdfs in the handwritten notes folder, ones seen this session, or ones
	// that already have a backup folder from a previous session
	async isTracked(file: TFile): Promise<boolean> {
		if (this.hasBaseline[file.path]) return true;
		const folder = normalizePath(this.plugin.settings.defaultPath).replace(/^\/+/, "");
		if (folder && folder !== "/" && file.path.indexOf(`${folder}/`) === 0) return true;
		if (await this.app.vault.adapter.exists(this.folderFor(file.path))) {
			this.hasBaseline[file.path] = true;
			return true;
		}
		return false;
	}

	// sticky notice with restore and history buttons
	warn(file: TFile, what: string, previous: Snapshot | null): void {
		const frag = document.createDocumentFragment();
		const text = frag.createDiv();
		text.setText(`${file.name} just changed and ${what}. The version before this save is backed up.`);
		const buttons = frag.createDiv({ cls: "hn-notice-buttons" });
		const restoreBtn = buttons.createEl("button", { text: "Restore previous" });
		const historyBtn = buttons.createEl("button", { text: "History" });
		const notice = new Notice(frag, 0);
		restoreBtn.onclick = async () => {
			notice.hide();
			if (!previous) {
				new Notice("No backup found for this file");
				return;
			}
			await this.restore(file, previous);
		};
		historyBtn.onclick = () => {
			notice.hide();
			new SnapshotModal(this.plugin, file).open();
		};
	}
}

function sameBytes(a: ArrayBuffer, b: ArrayBuffer): boolean {
	if (a.byteLength !== b.byteLength) return false;
	const x = new Uint8Array(a);
	const y = new Uint8Array(b);
	for (let i = 0; i < x.length; i++) {
		if (x[i] !== y[i]) return false;
	}
	return true;
}

function kb(bytes: number): string {
	if (bytes > 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
	return `${Math.round(bytes / 1024)} KB`;
}
