import { App, htmlToMarkdown, Modal, normalizePath, Notice, Plugin, requireApiVersion, requestUrl, Setting, TFile, TFolder } from 'obsidian';
import { WallabagClient, WallabagError } from './core/api';
import { entryUrls, isStillOurs, ownsNote, parseTagList, scopeToQuery, syncEntries, type SyncedRecord, type VaultPort } from './core/sync';
import { hashText } from './core/text';
import { picturePort } from './picture-port';
import type { HttpFn, WallabagEntry } from './core/types';
import { DEFAULT_SETTINGS, WallabagSettingTab, type PluginSettings } from './settings';

export default class WallabagSyncPlugin extends Plugin {
	settings: PluginSettings = { ...DEFAULT_SETTINGS };
	private running = false;
	private unloaded = false;
	private atStart: Record<string, SyncedRecord> = {}; // the records when the running sync started
	private autoSyncTimer: number | null = null;
	private later = 0; // a background sync put off while settings are typed
	private insist = { path: '', at: 0 }; // "Discard my edits" was refused for this note; a second time in a row means the user is sure
	settingsTyped = 0; // when a setting was last changed in the settings tab
	private lastQuietError = ''; // background syncs show the same error once, not every interval

	async onload() {
		await this.loadSettings();
		this.addSettingTab(new WallabagSettingTab(this.app, this));
		this.addCommand({ id: 'sync', name: 'Sync articles', callback: () => this.sync() });
		this.addRibbonIcon('book-down', 'Sync Wallabag articles', () => this.sync());
		this.addCommand({ id: 'archive-current', name: 'Archive this article in Wallabag', checkCallback: (checking) => this.entryCommand(checking, { archive: 1 }, 'archived') });
		this.addCommand({ id: 'star-current', name: 'Star this article in Wallabag', checkCallback: (checking) => this.entryCommand(checking, { starred: 1 }, 'starred') });
		this.addCommand({ id: 'tag-current', name: 'Add tags to this article in Wallabag', checkCallback: (checking) => this.withEntry(checking, (e, client) => {
			new TextPromptModal(this.app, `Add tags to "${e.title || e.url || `article ${e.id}`}" in Wallabag`, 'Comma-separated tags', 'Add', (v) => {
				const tags = parseTagList(v);
				if (!tags.length) return;
				client.addTags(e.id, tags)
					.then(() => new Notice(`Wallabag: added ${tags.join(', ')}.`))
					.catch((err: unknown) => new Notice('Wallabag: ' + (err as Error).message, 10000));
			}).open();
		}) });
		this.addCommand({ id: 'delete-current', name: 'Delete this article in Wallabag', checkCallback: (checking) => this.withEntry(checking, (e, client) => {
			new ConfirmModal(this.app, 'Delete in Wallabag?', `"${e.title || e.url || `Article ${e.id}`}" is deleted on your Wallabag server. This note stays in your vault.`, 'Delete', () => {
				client.deleteEntry(e.id)
					.then(() => new Notice('Wallabag: article deleted. The note was kept.'))
					.catch((err: unknown) => new Notice('Wallabag: ' + (err as Error).message, 10000));
			}).open();
		}) });
		this.addCommand({ id: 'discard-edits-current', name: 'Discard my edits and update this note from Wallabag', checkCallback: (checking) => {
			const id = this.activeEntryId();
			const f = this.app.workspace.getActiveFile();
			if (id === null || !f || !this.settings.serverUrl || this.running) return false;
			if (!checking) void this.sync(false, { id, path: f.path });
			return true;
		} });
		if (this.settings.syncOnStartup) {
			this.app.workspace.onLayoutReady(() => { void this.sync(true); });
		}
		// Keep track of notes the user moves, renames or deletes, so a sync never recreates them at the old path.
		// Folders too: a moved folder moves the paths of all synced notes inside it.
		this.registerEvent(this.app.vault.on('rename', (f, oldPath) => {
			let changed = false;
			for (const r of Object.values(this.settings.synced)) {
				if (r.pdf === oldPath) { r.pdf = f.path; changed = true; }
				if (r.path === oldPath) { r.path = f.path; changed = true; }
				else if (r.path.startsWith(oldPath + '/')) { r.path = f.path + r.path.slice(oldPath.length); changed = true; }
				if (r.was === oldPath || r.was?.startsWith(oldPath + '/')) { r.was = f.path + r.was.slice(oldPath.length); changed = true; }
			}
			if (changed) void this.saveSettings();
		}));
		this.registerEvent(this.app.vault.on('delete', (f) => {
			let changed = false;
			for (const r of Object.values(this.settings.synced)) {
				if (r.path && (r.path === f.path || r.path.startsWith(f.path + '/'))) { r.path = ''; changed = true; }
			}
			if (changed) void this.saveSettings();
		}));
		this.scheduleAutoSync();
	}

	onunload() {
		if (this.running) void this.saveSettings(); // the records so far
		window.clearTimeout(this.later);
		this.unloaded = true; // a running sync stops at the next link and no longer saves over newer settings
	}

	/** data.json was changed from outside, usually by a sync tool: take over the settings and records of the other device. */
	async onExternalSettingsChange() {
		const data = (await this.loadData()) as Partial<PluginSettings> | null;
		if (!data) return;
		const { synced, ...rest } = data;
		Object.assign(this.settings, rest);
		const mine = this.settings.synced; // same object on purpose: a running sync and the settings tab hold on to it
		if (!this.running) for (const k of Object.keys(mine)) delete mine[k];
		// During a sync, keep only the records this sync has written itself.
		for (const [k, v] of Object.entries(synced ?? {})) if (!this.running || mine[k] === this.atStart[k]) mine[k] = v;
		this.scheduleAutoSync();
	}

	/** "Check everything again": deleted notes are created again, untouched notes are refreshed, edited ones stay as they are. */
	async startOver() {
		const synced = this.settings.synced;
		for (const [k, r] of Object.entries(synced)) {
			if (!r.path || !(this.app.vault.getAbstractFileByPath(r.path) instanceof TFile)) delete synced[k];
			else synced[k] = { ...r, signature: '', kept: undefined };
		}
		await this.saveSettings();
	}

	/** (Re)start the periodic background sync; 0 minutes = off. */
	scheduleAutoSync() {
		if (this.autoSyncTimer !== null) window.clearInterval(this.autoSyncTimer);
		this.autoSyncTimer = null;
		const min = this.settings.autoSyncMinutes;
		if (!(min > 0)) window.clearTimeout(this.later);
		if (min > 0) {
			this.autoSyncTimer = window.setInterval(() => { if (!this.running) void this.sync(true); }, Math.min(min, 30_000) * 60_000); // longer timers overflow
			this.registerInterval(this.autoSyncTimer);
		}
	}

	async loadSettings() {
		const data = (await this.loadData()) as Partial<PluginSettings> | null;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, data ?? {});
		this.settings.synced ??= {};
		// Early versions did not notice moves, so a later note could get the same path: it belongs to the newest record.
		const last = new Map(Object.entries(this.settings.synced).map(([k, r]) => [r.path, k]));
		for (const [k, r] of Object.entries(this.settings.synced)) if (r.path && last.get(r.path) !== k) r.path = '';
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	private http: HttpFn = async (req) => {
		let timer = 0;
		const timeout = new Promise<never>((_, reject) => {
			timer = window.setTimeout(() => reject(new WallabagError('The server did not answer in time.')), req.url.endsWith('.pdf') ? 300_000 : 120_000);
		});
		const res = await Promise.race([
			requestUrl({ url: req.url, method: req.method, headers: req.headers, body: req.body, contentType: req.contentType, throw: false })
				.catch((e: unknown) => { throw new WallabagError(`Could not reach the server (${(e as Error).message}).`); }),
			timeout,
		]).finally(() => window.clearTimeout(timer));
		let json: unknown = null;
		try { json = res.json; } catch { /* non-JSON body */ }
		return { status: res.status, json, arrayBuffer: res.arrayBuffer };
	};

	private client(): WallabagClient {
		const s = this.settings;
		return new WallabagClient(this.http,
			{ serverUrl: s.serverUrl, clientId: s.clientId, clientSecret: s.clientSecret, username: s.username, password: s.password },
			s.tokens,
			async (t) => { this.settings.tokens = t; if (!this.unloaded) await this.saveSettings(); });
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
		let index: Map<number, { path: string; url: unknown }[]> | null = null; // built once per sync
		const file = (p: string) => {
			const f = vault.getAbstractFileByPath(normalizePath(p));
			if (!(f instanceof TFile)) throw new Error(`"${p}" is not a note`);
			return f;
		};
		return {
			ensureFolder: async (p) => {
				const path = normalizePath(p || '/');
				if (path === '/' || vault.getAbstractFileByPath(path)) return path === '/' ? '' : path;
				let cur = '';
				for (const seg of path.split('/')) {
					const next = cur ? `${cur}/${seg}` : seg;
					if (vault.getAbstractFileByPath(next)) { cur = next; continue; }
					// On macOS and Windows "Links" and "links" are the same folder: use the one that is there.
					const parent = cur ? vault.getAbstractFileByPath(cur) : vault.getRoot();
					const twin = parent instanceof TFolder && (await vault.adapter.exists(next))
						? parent.children.find((c) => c instanceof TFolder && c.name.toLowerCase() === seg.toLowerCase()) : undefined;
					if (twin) { cur = twin.path; continue; }
					await vault.createFolder(next);
					cur = next;
				}
				return cur;
			},
			isNote: (p) => vault.getAbstractFileByPath(normalizePath(p)) instanceof TFile,
			// The second check finds names that differ only in case on macOS and Windows.
			exists: async (p) => !!vault.getAbstractFileByPath(normalizePath(p)) || vault.adapter.exists(normalizePath(p)),
			findNote: (id, urls, needUrl) => {
				if (!index) {
					index = new Map();
					for (const f of vault.getMarkdownFiles()) {
						const fm = this.app.metadataCache.getFileCache(f)?.frontmatter;
						const v = Number(fm?.wallabag_id);
						if (!fm || !Number.isInteger(v) || v <= 0) continue;
						index.set(v, [...(index.get(v) ?? []), { path: f.path, url: fm.url }]);
					}
				}
				return index.get(id)?.find((n) => urls.includes(String(n.url)) || (!needUrl && (n.url === undefined || n.url === null)))?.path ?? null;
			},
			read: async (p) => {
				const f = vault.getAbstractFileByPath(normalizePath(p));
				return f instanceof TFile ? vault.read(f) : '';
			},
			create: async (p, text) => { await vault.create(normalizePath(p), text); },
			replace: async (p, text, expectedHash) => {
				let ok = false;
				await vault.process(file(p), (cur) => { ok = hashText(cur) === expectedHash; return ok ? text : cur; });
				return ok;
			},
			createBinary: async (p, data) => { await vault.createBinary(normalizePath(p), data); },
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

	/** The user's template; '' = built-in. A missing or empty file stops the sync: rewriting every note with another template would be worse. */
	private async noteTemplate(): Promise<string> {
		const p = this.settings.noteTemplateFile;
		if (!p) return '';
		const f = this.app.vault.getAbstractFileByPath(normalizePath(p.endsWith('.md') ? p : p + '.md'));
		const text = f instanceof TFile ? await this.app.vault.read(f) : '';
		if (!text.trim()) throw new WallabagError(`template note "${p}" is missing or empty, so nothing was synced. Correct the path in the settings, or clear it to use the built-in template.`);
		return text;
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
			const client = this.client();
			this.articleOfNote(id, client).then(() => client.updateEntry(id, changes))
				.then(() => new Notice(`Wallabag: article ${label}.`))
				.catch((e: unknown) => new Notice('Wallabag: ' + (e as Error).message, 10000));
		}
		return true;
	}

	private withEntry(checking: boolean, run: (e: WallabagEntry, client: WallabagClient) => void): boolean {
		const id = this.activeEntryId();
		if (id === null) return false;
		if (!checking) {
			const client = this.client(); // the same server for the check and the change
			this.articleOfNote(id, client).then((e) => run(e, client)).catch((e: unknown) => new Notice('Wallabag: ' + (e as Error).message, 10000));
		}
		return true;
	}

	/** The article the active note is about. After a move to another server the same id is a different article: never touch that one. */
	private async articleOfNote(id: number, client: WallabagClient): Promise<WallabagEntry> {
		const f = this.app.workspace.getActiveFile(), rec = this.settings.synced[String(id)];
		const text = f ? await this.app.vault.read(f) : '';
		const e = await client.getEntry(id), urls = entryUrls(e, this.settings.serverUrl);
		if (f && rec?.path === f.path) {
			if (rec.created) {
				const template = await this.noteTemplate().catch(() => '');
				if (rec.created === (e.created_at ?? '').slice(0, 19) && isStillOurs(text, rec, template, id)) return e;
			} else if (ownsNote(text, id, urls)) return e; // recorded before 0.8.0, and no url in the note that says otherwise
		}
		if (ownsNote(text, id, urls, true)) return e;
		throw new WallabagError(`article ${id} on the server is "${e.title || e.url || ''}", and this note does not seem to belong to it. Nothing was changed.`);
	}

	/** Save progress during a long sync, at most every 30 s: Obsidian empties data.json before rewriting it, so if the app is
	 * killed at that moment the settings are lost. Frequent saves would make that likely. */
	private lastCheckpoint = 0;
	private async checkpoint() {
		if (this.unloaded || Date.now() - this.lastCheckpoint < 30000) return;
		this.lastCheckpoint = Date.now();
		await this.saveSettings();
	}

	async sync(quiet = false, discard?: { id: number; path: string }) {
		if (this.running) { if (!quiet) new Notice('Wallabag: a sync is already running.'); return; }
		// Not while settings are being typed: a half-typed address must not get the password, and a half-typed folder no notes.
		if (this.unloaded) return;
		const wait = quiet ? this.settingsTyped + 60_000 - Date.now() : 0;
		if (wait > 0) { window.clearTimeout(this.later); this.later = window.setTimeout(() => { void this.sync(true); }, wait); return; }
		this.running = true;
		this.lastCheckpoint = Date.now();
		this.atStart = { ...this.settings.synced };
		const s = this.settings;
		const notice = quiet ? null : new Notice('Wallabag: syncing…', 0);
		try {
			const client = this.client();
			const noteTemplate = await this.noteTemplate();
			const since = s.sinceDays > 0 ? Math.floor(Date.now() / 1000) - s.sinceDays * 86400 : undefined;
			const entries = discard ? [await client.getEntry(discard.id)] : await client.listEntries({
				...scopeToQuery(s.scope), since,
				onPage: (page, pages) => notice?.setMessage(`Wallabag: fetching page ${page} of ${pages}…`),
			});
			const r = await syncEntries(entries, {
				folder: s.folder, scope: s.scope, sinceDays: s.sinceDays, updateMode: s.updateMode,
				onlyWithAnnotations: s.onlyWithAnnotations, fileNameTemplate: s.fileNameTemplate,
				includeTags: parseTagList(s.includeTags ?? ''), excludeTags: parseTagList(s.excludeTags ?? ''),
				noteTemplate, tagPrefix: s.tagPrefix, savePictures: s.savePictures, moveNotes: s.moveNotes,
				exportPdf: s.exportPdf, pdfFolder: s.pdfFolder,
			}, s.synced, this.vaultPort(), s.serverUrl, htmlToMarkdown, (id) => client.exportPdf(id), () => this.checkpoint(),
			() => this.unloaded, discard?.path, !!discard && this.insist.path === discard.path && Date.now() - this.insist.at < 60_000, s.savePictures ? picturePort(this.app) : undefined);
			if (discard) this.insist = { path: r.errors.some((e) => e.includes('run the command again')) ? discard.path : '', at: Date.now() };
			if (this.unloaded) { notice?.hide(); return; }
			const msg = `Wallabag: ${r.created} new, ${r.updated} updated, ` + (r.moved ? `${r.moved} moved, ` : '') + (r.pdfs ? `${r.pdfs} PDFs, ` : '') + `${r.skipped} unchanged` + (r.kept ? `, ${r.kept} changed in Wallabag but left alone because the note has (or may have) your edits` : '') + (r.pictures ? `, ${r.pictures} pictures saved` : '') + (r.picturesFailed ? `, ${r.picturesFailed} pictures not available` : '') + (r.errors.length ? `, ${r.errors.length} failed (see console)` : '.');
			r.errors.forEach((e) => console.error('[wallabag-sync]', e));
			notice?.hide();
			if (!quiet || r.created || r.updated || r.moved || r.kept || (r.errors.length && r.errors.join('\n') !== this.lastQuietError)) new Notice(discard && r.errors[0] ? `Wallabag: ${r.errors[0]}` : msg, 8000);
			this.lastQuietError = r.errors.join('\n');
		} catch (e) {
			notice?.hide();
			const m = e instanceof WallabagError ? e.message : 'unexpected error, see console';
			console.error('[wallabag-sync]', e);
			if (!quiet || m !== this.lastQuietError) new Notice('Wallabag: ' + m, 10000);
			if (quiet) this.lastQuietError = m;
		} finally {
			if (!this.unloaded) await this.saveSettings(); // also after errors: keeps the records of notes already written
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
