import { App, PluginSettingTab, Setting } from 'obsidian';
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
	onlyWithAnnotations: boolean;
	includeTags: string; // comma-separated
	excludeTags: string; // comma-separated
	fileNameTemplate: string;
	noteTemplateFile: string; // optional path to a template note in the vault
	tagPrefix: string;
	moveNotes: boolean;
	syncOnStartup: boolean;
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
	onlyWithAnnotations: false,
	includeTags: '',
	excludeTags: '',
	fileNameTemplate: DEFAULT_FILENAME_TEMPLATE,
	noteTemplateFile: '',
	tagPrefix: '',
	moveNotes: true,
	syncOnStartup: false,
	tokens: null,
	synced: {},
};

export class WallabagSettingTab extends PluginSettingTab {
	constructor(app: App, private plugin: WallabagSyncPlugin) {
		super(app, plugin);
	}

	display(): void {
		const { containerEl } = this;
		const s = this.plugin.settings;
		const save = async () => this.plugin.saveSettings();
		containerEl.empty();

		new Setting(containerEl).setName('Connection').setHeading();
		containerEl.createEl('p', {
			text: 'Create an API client in Wallabag under "API clients management", then enter its client ID and secret here. ' +
				'These values and your password are stored in this plugin\'s data file in your vault. The plugin only talks to the server you enter.',
			cls: 'setting-item-description',
		});
		new Setting(containerEl).setName('Server URL').setDesc('For example https://app.wallabag.it or your own server.')
			.addText((t) => t.setPlaceholder('https://app.wallabag.it').setValue(s.serverUrl).onChange(async (v) => {
				s.serverUrl = normalizeServerUrl(v); s.tokens = null; await save();
			}));
		new Setting(containerEl).setName('Client ID').addText((t) => t.setValue(s.clientId).onChange(async (v) => { s.clientId = v.trim(); s.tokens = null; await save(); }));
		new Setting(containerEl).setName('Client secret').addText((t) => { t.inputEl.type = 'password'; t.setValue(s.clientSecret).onChange(async (v) => { s.clientSecret = v.trim(); s.tokens = null; await save(); }); });
		new Setting(containerEl).setName('Username').addText((t) => t.setValue(s.username).onChange(async (v) => { s.username = v.trim(); s.tokens = null; await save(); }));
		new Setting(containerEl).setName('Password').addText((t) => { t.inputEl.type = 'password'; t.setValue(s.password).onChange(async (v) => { s.password = v; s.tokens = null; await save(); }); });
		new Setting(containerEl).setName('Test connection').addButton((b) => b.setButtonText('Test').onClick(() => this.plugin.testConnection()));

		new Setting(containerEl).setName('What to sync').setHeading();
		new Setting(containerEl).setName('Folder').setDesc('Created if it does not exist. Can use variables to sort notes into subfolders, e.g. Wallabag/{{status}} (unread/archived), Wallabag/{{created_year}} or Wallabag/{{first_tag}}.')
			.addText((t) => t.setValue(s.folder).onChange(async (v) => { s.folder = v.trim(); await save(); }));
		new Setting(containerEl).setName('Move notes when their folder changes')
			.setDesc('Only with variables in the folder. Example: with Wallabag/{{status}}, archiving an article in Wallabag moves its note from unread/ to archived/ on the next sync. Needs Articles = All.')
			.addToggle((t) => t.setValue(s.moveNotes).onChange(async (v) => { s.moveNotes = v; await save(); }));
		new Setting(containerEl).setName('Articles').addDropdown((d) => d
			.addOptions({ all: 'All', unread: 'Unread only', archived: 'Archived only', starred: 'Starred only' })
			.setValue(s.scope).onChange(async (v) => { s.scope = v as Scope; await save(); }));
		new Setting(containerEl).setName('Only articles from the last N days').setDesc('0 = all, including articles saved before you installed the plugin.')
			.addText((t) => t.setValue(String(s.sinceDays)).onChange(async (v) => { s.sinceDays = Math.max(0, parseInt(v) || 0); await save(); }));
		new Setting(containerEl).setName('Only articles with annotations').addToggle((t) => t.setValue(s.onlyWithAnnotations).onChange(async (v) => { s.onlyWithAnnotations = v; await save(); }));
		new Setting(containerEl).setName('Only articles with these tags').setDesc('Comma-separated. Empty = no tag restriction.')
			.addText((t) => t.setPlaceholder('read, research').setValue(s.includeTags).onChange(async (v) => { s.includeTags = v; await save(); }));
		new Setting(containerEl).setName('Skip articles with these tags').setDesc('Comma-separated. Wins over the setting above.')
			.addText((t) => t.setPlaceholder('later, links').setValue(s.excludeTags).onChange(async (v) => { s.excludeTags = v; await save(); }));
		new Setting(containerEl).setName('When an article changes in Wallabag')
			.setDesc('"Keep my note" never overwrites a note after it is created (your edits are safe). "Update the note" rewrites it from the template when the article or its annotations change.')
			.addDropdown((d) => d.addOptions({ 'create-once': 'Keep my note', update: 'Update the note' })
				.setValue(s.updateMode).onChange(async (v) => { s.updateMode = v as UpdateMode; await save(); }));
		new Setting(containerEl).setName('Sync when Obsidian starts').addToggle((t) => t.setValue(s.syncOnStartup).onChange(async (v) => { s.syncOnStartup = v; await save(); }));

		new Setting(containerEl).setName('Notes').setHeading();
		new Setting(containerEl).setName('File name template').setDesc('Variables like {{title}}, {{created_date}}, {{domain}}, {{id}}. Unsafe characters are removed.')
			.addText((t) => t.setValue(s.fileNameTemplate).onChange(async (v) => { s.fileNameTemplate = v || DEFAULT_FILENAME_TEMPLATE; await save(); }));
		new Setting(containerEl).setName('Note template file').setDesc('Optional: path to a note in your vault used as the template. Leave empty for the built-in template.')
			.addText((t) => t.setPlaceholder('Templates/Wallabag.md').setValue(s.noteTemplateFile).onChange(async (v) => { s.noteTemplateFile = v.trim(); await save(); }));
		new Setting(containerEl).setName('Tag prefix').setDesc('Optional, e.g. "wallabag/" turns tag "news" into #wallabag/news.')
			.addText((t) => t.setValue(s.tagPrefix).onChange(async (v) => { s.tagPrefix = v.trim(); await save(); }));
		const details = containerEl.createEl('details');
		details.createEl('summary', { text: 'Template variables and the built-in template' });
		details.createEl('p', { text: 'Variables: title, title_yaml, url, url_yaml, wallabag_link, domain, authors, authors_yaml, authors_links, tags, tags_yaml, tag_labels, created_date, published_date, archived_date, updated_at, reading_time, is_archived, is_starred, language, preview_picture, annotations, content, id, synced_date. Use the *_yaml variants inside front matter.' });
		details.createEl('pre', { text: DEFAULT_NOTE_TEMPLATE });

		new Setting(containerEl).setName('Maintenance').setHeading();
		new Setting(containerEl).setName('Forget synced articles')
			.setDesc(`The plugin remembers ${Object.keys(s.synced).length} synced articles. Forgetting them makes the next sync treat every article as new (existing notes with the same name get an id suffix instead of being overwritten).`)
			.addButton((b) => b.setButtonText('Forget').setWarning().onClick(async () => { s.synced = {}; await save(); this.display(); }));
	}
}
