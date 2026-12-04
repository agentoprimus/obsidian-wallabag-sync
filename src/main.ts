import { htmlToMarkdown, normalizePath, Notice, Plugin, requestUrl, TFile } from 'obsidian';
import { WallabagClient, WallabagError } from './core/api';
import { scopeToQuery, syncEntries, type VaultPort } from './core/sync';
import type { HttpFn } from './core/types';
import { DEFAULT_SETTINGS, WallabagSettingTab, type PluginSettings } from './settings';

export default class WallabagSyncPlugin extends Plugin {
	settings: PluginSettings = { ...DEFAULT_SETTINGS };
	private running = false;

	async onload() {
		await this.loadSettings();
		this.addSettingTab(new WallabagSettingTab(this.app, this));
		this.addCommand({ id: 'sync', name: 'Sync articles', callback: () => this.sync() });
		this.addRibbonIcon('book-down', 'Sync Wallabag articles', () => this.sync());
		this.addCommand({ id: 'archive-current', name: 'Archive this article in Wallabag', checkCallback: (checking) => this.entryCommand(checking, { archive: 1 }, 'archived') });
		this.addCommand({ id: 'star-current', name: 'Star this article in Wallabag', checkCallback: (checking) => this.entryCommand(checking, { starred: 1 }, 'starred') });
		if (this.settings.syncOnStartup) {
			this.app.workspace.onLayoutReady(() => { void this.sync(true); });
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
		return { status: res.status, json };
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
				await vault.createFolder(path);
			},
			exists: async (p) => !!vault.getAbstractFileByPath(normalizePath(p)),
			write: async (p, text) => {
				const path = normalizePath(p);
				const f = vault.getAbstractFileByPath(path);
				if (f instanceof TFile) await vault.process(f, () => text);
				else await vault.create(path, text);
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

	async sync(quiet = false) {
		if (this.running) { new Notice('Wallabag: a sync is already running.'); return; }
		this.running = true;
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
				noteTemplate: await this.noteTemplate(), tagPrefix: s.tagPrefix,
			}, s.synced, this.vaultPort(), s.serverUrl, htmlToMarkdown);
			await this.saveSettings();
			const msg = `Wallabag: ${r.created} new, ${r.updated} updated, ${r.skipped} unchanged` + (r.errors.length ? `, ${r.errors.length} failed (see console)` : '.');
			r.errors.forEach((e) => console.error('[wallabag-sync]', e));
			notice?.hide();
			if (!quiet || r.created || r.updated || r.errors.length) new Notice(msg, 8000);
		} catch (e) {
			notice?.hide();
			const m = e instanceof WallabagError ? e.message : 'unexpected error, see console';
			console.error('[wallabag-sync]', e);
			new Notice('Wallabag: ' + m, 10000);
		} finally {
			this.running = false;
		}
	}
}
