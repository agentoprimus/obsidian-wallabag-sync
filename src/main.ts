import { App, htmlToMarkdown, Modal, normalizePath, Notice, Plugin, requireApiVersion, requestUrl, Setting, TFile } from 'obsidian';
import { WallabagClient, WallabagError } from './core/api';
import { parseTagList, scopeToQuery, syncEntries, type VaultPort } from './core/sync';
import type { HttpFn } from './core/types';
import { openDuplicateFinder } from './dupes-modal';
import { DEFAULT_SETTINGS, WallabagSettingTab, type PluginSettings } from './settings';

export default class WallabagSyncPlugin extends Plugin {
	settings: PluginSettings = { ...DEFAULT_SETTINGS };
	private running = false;
	private autoSyncTimer: number | null = null;
	private lastQuietError = ''; // background syncs show the same error once, not every interval

	async onload() {
		await this.loadSettings();
		this.addSettingTab(new WallabagSettingTab(this.app, this));
		this.addCommand({ id: 'sync', name: 'Sync articles', callback: () => this.sync() });
		this.addCommand({ id: 'find-duplicates', name: 'Find duplicate notes', callback: () => openDuplicateFinder(this.app, this.settings.synced) });
		this.addRibbonIcon('book-down', 'Sync Wallabag articles', () => this.sync());
		this.addCommand({ id: 'archive-current', name: 'Archive this article in Wallabag', checkCallback: (checking) => this.entryCommand(checking, { archive: 1 }, 'archived') });
		this.addCommand({ id: 'star-current', name: 'Star this article in Wallabag', checkCallback: (checking) => this.entryCommand(checking, { starred: 1 }, 'starred') });
		this.addCommand({ id: 'tag-current', name: 'Add tags to this article in Wallabag', checkCallback: (checking) => this.withEntry(checking, (id) => {
			new TextPromptModal(this.app, 'Add tags in Wallabag', 'Comma-separated tags', 'Add', (v) => {
				const tags = parseTagList(v);
				if (!tags.length) return;
				this.client().addTags(id, tags)
					.then(() => new Notice(`Wallabag: added ${tags.join(', ')}.`))
					.catch((e: unknown) => new Notice('Wallabag: ' + (e as Error).message, 10000));
			}).open();
		}) });
		this.addCommand({ id: 'delete-current', name: 'Delete this article in Wallabag', checkCallback: (checking) => this.withEntry(checking, (id) => {
			new ConfirmModal(this.app, 'Delete in Wallabag?', 'The article is deleted on your Wallabag server. This note stays in your vault.', 'Delete', () => {
				this.client().deleteEntry(id)
					.then(() => new Notice('Wallabag: article deleted. The note was kept.'))
					.catch((e: unknown) => new Notice('Wallabag: ' + (e as Error).message, 10000));
			}).open();
		}) });
		if (this.settings.syncOnStartup) {
			this.app.workspace.onLayoutReady(() => { void this.sync(true); });
		}
		this.scheduleAutoSync();
	}

	/** (Re)start the periodic background sync; 0 minutes = off. */
	scheduleAutoSync() {
		if (this.autoSyncTimer !== null) window.clearInterval(this.autoSyncTimer);
		this.autoSyncTimer = null;
		const min = this.settings.autoSyncMinutes;
		if (min > 0) {
			this.autoSyncTimer = window.setInterval(() => { if (!this.running) void this.sync(true); }, min * 60_000);
			this.registerInterval(this.autoSyncTimer);
		}
	}

	async loadSettings() {
		const data = (await this.loadData()) as Partial<PluginSettings> | null;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, data ?? {});
		this.settings.synced ??= {};
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	private http: HttpFn = async (req) => {
		const res = await requestUrl({
			url: req.url, method: req.method, headers: req.headers, body: req.body, contentType: req.contentType, throw: false,
		});
		let json: unknown = null;
		try { json = res.json; } catch { /* non-JSON error page */ }
		return { status: res.status, json, arrayBuffer: res.arrayBuffer };
	};

	private client(): WallabagClient {
		const s = this.settings;
		return new WallabagClient(this.http,
			{ serverUrl: s.serverUrl, clientId: s.clientId, clientSecret: s.clientSecret, username: s.username, password: s.password },
			s.tokens,
			async (t) => { this.settings.tokens = t; await this.saveSettings(); });
	}

	async testConnection() {
		try {
			await this.client().login();
			new Notice('Wallabag: connected.');
		} catch (e) {
			new Notice('Wallabag: ' + (e as Error).message, 10000);
		}
	}

	private vaultPort(): VaultPort {
		const vault = this.app.vault;
		return {
			ensureFolder: async (p) => {
				const path = normalizePath(p || '/');
				if (path === '/' || vault.getAbstractFileByPath(path)) return;
				let cur = '';
				for (const seg of path.split('/')) { // create parents one by one (folder templates like Wallabag/{{status}})
					cur = cur ? `${cur}/${seg}` : seg;
					if (!vault.getAbstractFileByPath(cur)) await vault.createFolder(cur);
				}
			},
			exists: async (p) => !!vault.getAbstractFileByPath(normalizePath(p)),
			writeBinary: async (p, data) => {
				const path = normalizePath(p);
				const f = vault.getAbstractFileByPath(path);
				if (f instanceof TFile) await vault.modifyBinary(f, data);
				else await vault.createBinary(path, data);
			},
			read: async (p) => {
				const f = vault.getAbstractFileByPath(normalizePath(p));
				return f instanceof TFile ? vault.cachedRead(f) : '';
			},
			write: async (p, text) => {
				const path = normalizePath(p);
				const f = vault.getAbstractFileByPath(path);
				if (f instanceof TFile) await vault.process(f, () => text);
				else await vault.create(path, text);
			},
			rename: async (from, to) => {
				const f = vault.getAbstractFileByPath(normalizePath(from));
				if (!(f instanceof TFile)) return;
				// fileManager.renameFile asks "Update links?" per note unless the user chose "Always update internal links";
				// a background sync must not open dialogs, so otherwise move without rewriting links (the file name is unchanged,
				// so [[name]] links keep resolving).
				const cfg = (vault as unknown as { getConfig?: (k: string) => unknown }).getConfig?.('alwaysUpdateLinks');
				if (cfg === true) await this.app.fileManager.renameFile(f, normalizePath(to));
				else await vault.rename(f, normalizePath(to));
			},
		};
	}

	private async noteTemplate(): Promise<string> {
		const p = this.settings.noteTemplateFile;
		if (!p) return '';
		const f = this.app.vault.getAbstractFileByPath(normalizePath(p.endsWith('.md') ? p : p + '.md'));
		if (f instanceof TFile) return this.app.vault.read(f);
		new Notice(`Wallabag: template file "${p}" not found, using the built-in template.`);
		return '';
	}

	/** wallabag_id from the active note's front matter, or from the plugin's synced map. */
	private activeEntryId(): number | null {
		const f = this.app.workspace.getActiveFile();
		if (!f) return null;
		const fm = this.app.metadataCache.getFileCache(f)?.frontmatter;
		const fromFm = Number(fm?.wallabag_id);
		if (Number.isInteger(fromFm) && fromFm > 0) return fromFm;
		const hit = Object.entries(this.settings.synced).find(([, r]) => r.path === f.path);
		return hit ? Number(hit[0]) : null;
	}

	private entryCommand(checking: boolean, changes: { archive?: 0 | 1; starred?: 0 | 1 }, label: string): boolean {
		const id = this.activeEntryId();
		if (id === null) return false;
		if (!checking) {
			this.client().updateEntry(id, changes)
				.then(() => new Notice(`Wallabag: article ${label}.`))
				.catch((e: unknown) => new Notice('Wallabag: ' + (e as Error).message, 10000));
		}
		return true;
	}

	private withEntry(checking: boolean, run: (id: number) => void): boolean {
		const id = this.activeEntryId();
		if (id === null) return false;
		if (!checking) run(id);
		return true;
	}

	/** Save progress during a long sync, at most every 30 s: Obsidian empties data.json before rewriting it, so if the app is
	 * killed at that moment the settings are lost. Frequent saves would make that likely. */
	private lastCheckpoint = 0;
	private async checkpoint() {
		if (Date.now() - this.lastCheckpoint < 30000) return;
		this.lastCheckpoint = Date.now();
		await this.saveSettings();
	}

	async sync(quiet = false) {
		if (this.running) { if (!quiet) new Notice('Wallabag: a sync is already running.'); return; }
		this.running = true;
		this.lastCheckpoint = Date.now();
		const s = this.settings;
		const notice = quiet ? null : new Notice('Wallabag: syncing…', 0);
		try {
			const since = s.sinceDays > 0 ? Math.floor(Date.now() / 1000) - s.sinceDays * 86400 : undefined;
			const entries = await this.client().listEntries({
				...scopeToQuery(s.scope), since,
				onPage: (page, pages) => notice?.setMessage(`Wallabag: fetching page ${page} of ${pages}…`),
			});
			const r = await syncEntries(entries, {
				folder: s.folder, scope: s.scope, sinceDays: s.sinceDays, updateMode: s.updateMode,
				onlyWithAnnotations: s.onlyWithAnnotations, fileNameTemplate: s.fileNameTemplate,
				includeTags: parseTagList(s.includeTags ?? ''), excludeTags: parseTagList(s.excludeTags ?? ''),
				noteTemplate: await this.noteTemplate(), tagPrefix: s.tagPrefix, moveNotes: s.moveNotes,
				exportPdf: s.exportPdf, pdfFolder: s.pdfFolder,
			}, s.synced, this.vaultPort(), s.serverUrl, htmlToMarkdown, (id) => this.client().exportPdf(id), () => this.checkpoint());
			await this.saveSettings();
			const msg = `Wallabag: ${r.created} new, ${r.updated} updated, ` + (r.moved ? `${r.moved} moved, ` : '') + (r.pdfs ? `${r.pdfs} PDFs, ` : '') + `${r.skipped} unchanged` + (r.errors.length ? `, ${r.errors.length} failed (see console)` : '.');
			r.errors.forEach((e) => console.error('[wallabag-sync]', e));
			notice?.hide();
			if (!quiet || r.created || r.updated || r.moved || r.errors.length) new Notice(msg, 8000);
			this.lastQuietError = '';
		} catch (e) {
			notice?.hide();
			const m = e instanceof WallabagError ? e.message : 'unexpected error, see console';
			console.error('[wallabag-sync]', e);
			if (!quiet || m !== this.lastQuietError) new Notice('Wallabag: ' + m, 10000);
			if (quiet) this.lastQuietError = m;
		} finally {
			this.running = false;
		}
	}
}

class TextPromptModal extends Modal {
	private value = '';
	constructor(app: App, private heading: string, private placeholder: string, private cta: string, private onSubmit: (v: string) => void) {
		super(app);
	}
	onOpen() {
		this.titleEl.setText(this.heading);
		new Setting(this.contentEl).addText((t) => {
			t.setPlaceholder(this.placeholder).onChange((v) => { this.value = v; });
			t.inputEl.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); this.submit(); } });
			window.setTimeout(() => t.inputEl.focus(), 0);
		});
		new Setting(this.contentEl).addButton((b) => b.setButtonText(this.cta).setCta().onClick(() => this.submit()));
	}
	private submit() { this.close(); this.onSubmit(this.value); }
	onClose() { this.contentEl.empty(); }
}

class ConfirmModal extends Modal {
	constructor(app: App, private heading: string, private text: string, private cta: string, private onConfirm: () => void) {
		super(app);
	}
	onOpen() {
		this.titleEl.setText(this.heading);
		this.contentEl.createEl('p', { text: this.text });
		new Setting(this.contentEl)
			.addButton((b) => b.setButtonText('Cancel').onClick(() => this.close()))
			.addButton((b) => {
				b.setButtonText(this.cta).onClick(() => { this.close(); this.onConfirm(); });
				if (requireApiVersion('1.13.0')) b.setDestructive(); else b.setWarning();
			});
	}
	onClose() { this.contentEl.empty(); }
}
