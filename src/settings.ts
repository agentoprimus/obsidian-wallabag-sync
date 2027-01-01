import { App, PluginSettingTab, Setting, SettingDefinitionItem, requireApiVersion } from 'obsidian';
import type WallabagSyncPlugin from './main';
import type { Scope, SyncedRecord, UpdateMode } from './core/sync';
import type { TokenSet } from './core/types';
import { DEFAULT_FILENAME_TEMPLATE, DEFAULT_NOTE_TEMPLATE } from './core/note';
import { normalizeServerUrl } from './core/text';

export interface PluginSettings {
	serverUrl: string;
	clientId: string;
	clientSecret: string;
	username: string;
	password: string;
	folder: string;
	scope: Scope;
	sinceDays: number;
	updateMode: UpdateMode;
	savePictures: boolean;
	onlyWithAnnotations: boolean;
	includeTags: string; // comma-separated
	excludeTags: string; // comma-separated
	fileNameTemplate: string;
	noteTemplateFile: string; // optional path to a template note in the vault
	tagPrefix: string;
	moveNotes: boolean;
	exportPdf: boolean;
	pdfFolder: string;
	syncOnStartup: boolean;
	autoSyncMinutes: number; // 0 = off
	tokens: TokenSet | null;
	synced: Record<string, SyncedRecord>;
}

export const DEFAULT_SETTINGS: PluginSettings = {
	serverUrl: '',
	clientId: '',
	clientSecret: '',
	username: '',
	password: '',
	folder: 'Wallabag',
	scope: 'all',
	sinceDays: 0,
	updateMode: 'create-once',
	savePictures: false,
	onlyWithAnnotations: false,
	includeTags: '',
	excludeTags: '',
	fileNameTemplate: DEFAULT_FILENAME_TEMPLATE,
	noteTemplateFile: '',
	tagPrefix: '',
	moveNotes: true,
	exportPdf: false,
	pdfFolder: '',
	syncOnStartup: false,
	autoSyncMinutes: 0,
	tokens: null,
	synced: {},
};

// render may return the Setting (chainable); its return value is ignored.
type Row = { name: string; desc?: string; render: (setting: Setting) => unknown };
type Section = { heading: string; rows: Row[] };

export class WallabagSettingTab extends PluginSettingTab {
	constructor(app: App, private plugin: WallabagSyncPlugin) {
		super(app, plugin);
	}

	/** One definition of every setting, used by both the settings search API (Obsidian 1.13+) and display() (older versions). */
	private sections(): Section[] {
		const s = this.plugin.settings;
		const save = async () => { this.plugin.settingsTyped = Date.now(); await this.plugin.saveSettings(); };
		const forgetDesc = () => `The plugin remembers ${Object.keys(s.synced).length} synced articles. After this, the next sync checks every article again: notes you deleted are created again, and notes you edited stay as they are.`;
		return [
			{ heading: 'Connection', rows: [
				{ name: 'API client', desc: 'Create an API client in Wallabag under "API clients management", then enter its client ID and secret here. ' +
					'These values and your password are stored in this plugin\'s data file in your vault. The plugin only talks to the server you enter (with "Save pictures in the vault", also to the websites the pictures are on).', render: () => {} },
				{ name: 'Server URL', desc: 'For example https://app.wallabag.it or your own server.', render: (st) => st
					.addText((t) => t.setPlaceholder('https://app.wallabag.it').setValue(s.serverUrl).onChange(async (v) => {
						s.serverUrl = normalizeServerUrl(v); s.tokens = null; await save();
					})) },
				{ name: 'Client ID', render: (st) => st.addText((t) => t.setValue(s.clientId).onChange(async (v) => { s.clientId = v.trim(); s.tokens = null; await save(); })) },
				{ name: 'Client secret', render: (st) => st.addText((t) => { t.inputEl.type = 'password'; t.setValue(s.clientSecret).onChange(async (v) => { s.clientSecret = v.trim(); s.tokens = null; await save(); }); }) },
				{ name: 'Username', render: (st) => st.addText((t) => t.setValue(s.username).onChange(async (v) => { s.username = v.trim(); s.tokens = null; await save(); })) },
				{ name: 'Password', render: (st) => st.addText((t) => { t.inputEl.type = 'password'; t.setValue(s.password).onChange(async (v) => { s.password = v; s.tokens = null; await save(); }); }) },
				{ name: 'Test connection', render: (st) => st.addButton((b) => b.setButtonText('Test').onClick(() => this.plugin.testConnection())) },
			] },
			{ heading: 'What to sync', rows: [
				{ name: 'Folder', desc: 'Created if it does not exist. Can use variables to sort notes into subfolders, e.g. Wallabag/{{status}} (unread/archived), Wallabag/{{created_year}} or Wallabag/{{first_tag}}.', render: (st) => st
					.addText((t) => t.setValue(s.folder).onChange(async (v) => { s.folder = v.trim(); await save(); })) },
				{ name: 'Move notes when their folder changes', desc: 'Only with variables in the folder. Example: with Wallabag/{{status}}, archiving an article in Wallabag moves its note from unread/ to archived/ on the next sync. Needs Articles = All.', render: (st) => st
					.addToggle((t) => t.setValue(s.moveNotes).onChange(async (v) => { s.moveNotes = v; await save(); })) },
				{ name: 'Articles', render: (st) => st.addDropdown((d) => d
					.addOptions({ all: 'All', unread: 'Unread only', archived: 'Archived only', starred: 'Starred only' })
					.setValue(s.scope).onChange(async (v) => { s.scope = v as Scope; await save(); })) },
				{ name: 'Only articles from the last N days', desc: '0 = all, including articles saved before you installed the plugin. With a number, new annotations on articles that have not changed for longer than that are not fetched: Wallabag does not count an annotation as a change.', render: (st) => st
					.addText((t) => t.setValue(String(s.sinceDays)).onChange(async (v) => { s.sinceDays = Math.max(0, parseInt(v) || 0); await save(); })) },
				{ name: 'Only articles with annotations', render: (st) => st.addToggle((t) => t.setValue(s.onlyWithAnnotations).onChange(async (v) => { s.onlyWithAnnotations = v; await save(); })) },
				{ name: 'Only articles with these tags', desc: 'Comma-separated. Empty = no tag restriction.', render: (st) => st
					.addText((t) => t.setPlaceholder('read, research').setValue(s.includeTags).onChange(async (v) => { s.includeTags = v; await save(); })) },
				{ name: 'Skip articles with these tags', desc: 'Comma-separated. Wins over the setting above.', render: (st) => st
					.addText((t) => t.setPlaceholder('later, links').setValue(s.excludeTags).onChange(async (v) => { s.excludeTags = v; await save(); })) },
				{ name: 'When an article changes in Wallabag', desc: '"Keep my note" does not change a note after it is created. "Update the note" rewrites it from the template when the article, its annotations or your template change, and keeps what you wrote below it. If you edited anything else in the note, it is left alone. Notes you delete are not created again.', render: (st) => st
					.addDropdown((d) => d.addOptions({ 'create-once': 'Keep my note', update: 'Update the note' })
						.setValue(s.updateMode).onChange(async (v) => { s.updateMode = v as UpdateMode; await save(); })) },
				{ name: 'Save pictures in the vault', desc: 'Saves the pictures in new and updated notes as files, so they are there offline and after the website is gone. They go where Obsidian puts your attachments. The plugin loads them from the websites they are on. What cannot be loaded keeps its web address; if a site does not answer, the plugin tries again later.', render: (st) => st
					.addToggle((t) => t.setValue(s.savePictures).onChange(async (v) => { s.savePictures = v; await save(); })) },
				{ name: 'Save a PDF of each article', desc: 'Downloads Wallabag\'s PDF export for each new note. Link it from your note template with {{pdf_link}}, e.g. "annotation-target: {{pdf_link}}" for the Annotator plugin.', render: (st) => st
					.addToggle((t) => t.setValue(s.exportPdf).onChange(async (v) => { s.exportPdf = v; await save(); })) },
				{ name: 'PDF folder', desc: 'Empty = next to the note. Example: Wallabag/PDF.', render: (st) => st
					.addText((t) => t.setPlaceholder('next to the note').setValue(s.pdfFolder).onChange(async (v) => { s.pdfFolder = v.trim(); await save(); })) },
				{ name: 'Sync when Obsidian starts', render: (st) => st.addToggle((t) => t.setValue(s.syncOnStartup).onChange(async (v) => { s.syncOnStartup = v; await save(); })) },
				{ name: 'Sync every N minutes', desc: 'Syncs in the background while Obsidian is open. 0 = off, minimum 5. A notice appears only when notes were added or changed.', render: (st) => st
					.addText((t) => t.setPlaceholder('0').setValue(String(s.autoSyncMinutes)).onChange(async (v) => {
						const n = Math.max(0, parseInt(v) || 0);
						s.autoSyncMinutes = n > 0 && n < 5 ? 5 : n;
						await save();
						this.plugin.scheduleAutoSync();
					})) },
			] },
			{ heading: 'Notes', rows: [
				{ name: 'File name template', desc: 'Variables like {{title}}, {{created_date}}, {{domain}}, {{id}}. Unsafe characters are removed.', render: (st) => st
					.addText((t) => t.setValue(s.fileNameTemplate).onChange(async (v) => { s.fileNameTemplate = v || DEFAULT_FILENAME_TEMPLATE; await save(); })) },
				{ name: 'Note template file', desc: 'Optional: path to a note in your vault used as the template. Leave empty for the built-in template. Keep "wallabag_id: {{id}}" in its front matter, so the plugin can find notes you move.', render: (st) => st
					.addText((t) => t.setPlaceholder('Templates/Wallabag.md').setValue(s.noteTemplateFile).onChange(async (v) => { s.noteTemplateFile = v.trim(); await save(); })) },
				{ name: 'Tag prefix', desc: 'Optional, e.g. "wallabag/" turns tag "news" into #wallabag/news.', render: (st) => st
					.addText((t) => t.setValue(s.tagPrefix).onChange(async (v) => { s.tagPrefix = v.trim(); await save(); })) },
				{ name: 'Template variables', desc: 'Variables you can use in the note template, and the built-in template.', render: (st) => {
					const details = st.descEl.createEl('details');
					details.createEl('summary', { text: 'Show' });
					details.createEl('p', { text: 'Variables: title, title_yaml, url, url_yaml, wallabag_link, domain, authors, authors_yaml, authors_links, tags, tags_yaml, tag_labels, created_date, published_date, archived_date, updated_at, reading_time, is_archived, is_starred, language, preview_picture, annotations, content, id, synced_date, pdf_link, pdf_path. Use the *_yaml variants inside front matter.' });
					details.createEl('pre', { text: DEFAULT_NOTE_TEMPLATE });
				} },
			] },
			{ heading: 'Maintenance', rows: [
				{ name: 'Check everything again', desc: forgetDesc(), render: (st) => st
					.addButton((b) => {
						b.setButtonText('Start over');
						if (requireApiVersion('1.13.0')) b.setDestructive(); else b.setWarning();
						b.onClick(async () => { await this.plugin.startOver(); st.setDesc(forgetDesc()); });
					}) },
			] },
		];
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		return this.sections().map((sec) => ({
			type: 'group' as const,
			heading: sec.heading,
			items: sec.rows.map((r) => ({ name: r.name, desc: r.desc, render: (st: Setting) => { r.render(st); } })),
		}));
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		for (const sec of this.sections()) {
			new Setting(containerEl).setName(sec.heading).setHeading();
			for (const r of sec.rows) {
				const st = new Setting(containerEl).setName(r.name);
				if (r.desc) st.setDesc(r.desc);
				r.render(st);
			}
		}
	}
}
