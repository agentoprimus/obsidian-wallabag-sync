import { App, Modal, Notice, requireApiVersion, Setting, TFile } from 'obsidian';
import { findDuplicates, type DuplicateGroup } from './core/dupes';

const SHOW = 40;

/** "Find duplicate notes": lists notes with the same wallabag_id, keeps one, and moves the others to the trash after a confirmation. */
export function openDuplicateFinder(app: App, tracked: Record<string, { path: string }>): void {
	const notes = app.vault.getMarkdownFiles().map((f) => {
		const v = app.metadataCache.getFileCache(f)?.frontmatter?.wallabag_id as unknown;
		return { path: f.path, id: typeof v === 'string' || typeof v === 'number' ? String(v) : '', mtime: f.stat.mtime };
	});
	const groups = findDuplicates(notes, tracked);
	if (!groups.length) { new Notice('Wallabag: no duplicate notes found.'); return; }
	new DuplicateModal(app, groups).open();
}

class DuplicateModal extends Modal {
	constructor(app: App, private groups: DuplicateGroup[]) { super(app); }
	onOpen() {
		const copies = this.groups.reduce((n, g) => n + g.copies.length, 0);
		this.titleEl.setText(`Duplicate notes: ${copies}`);
		this.contentEl.createEl('p', { text: `${this.groups.length} articles have more than one note. The first note of each is kept; the others go to the trash, where you can restore them. If you edited a copy, move your changes first.` });
		const list = this.contentEl.createEl('ul');
		const day = (t: number) => new Date(t).toISOString().slice(0, 10);
		for (const g of this.groups.slice(0, SHOW)) {
			const li = list.createEl('li');
			li.createDiv({ text: `Keep: ${g.keep.path} (${day(g.keep.mtime)})` });
			for (const c of g.copies) li.createDiv({ text: `Trash: ${c.path} (${day(c.mtime)})`, cls: 'mod-warning' });
		}
		if (this.groups.length > SHOW) this.contentEl.createEl('p', { text: `…and ${this.groups.length - SHOW} more articles.` });
		new Setting(this.contentEl)
			.addButton((b) => b.setButtonText('Cancel').onClick(() => this.close()))
			.addButton((b) => {
				b.setButtonText(`Move ${copies} to trash`).onClick(() => { this.close(); void this.trash(); });
				if (requireApiVersion('1.13.0')) b.setDestructive(); else b.setWarning();
			});
	}
	private async trash() {
		let n = 0;
		for (const g of this.groups) for (const c of g.copies) {
			const f = this.app.vault.getAbstractFileByPath(c.path);
			if (!(f instanceof TFile)) continue;
			if (requireApiVersion('1.6.6')) await this.app.fileManager.trashFile(f); else await this.app.vault.trash(f, true);
			n++;
		}
		new Notice(`Wallabag: moved ${n} duplicate notes to the trash.`);
	}
	onClose() { this.contentEl.empty(); }
}
