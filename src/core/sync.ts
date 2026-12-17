// Sync engine, independent of Obsidian: decides which entries become/updated notes.
import type { WallabagEntry } from './types';
import { entryVariables, noteFileName, noteText, type HtmlToMarkdown } from './note';
import { renderTemplate, sanitizeFileName } from './text';

export type Scope = 'unread' | 'archived' | 'starred' | 'all';
export type UpdateMode = 'create-once' | 'update';

export interface SyncSettings {
	folder: string;
	scope: Scope;
	sinceDays: number; // 0 = no limit
	updateMode: UpdateMode;
	onlyWithAnnotations: boolean;
	includeTags?: string[]; // only entries with at least one of these tags (label or slug, case-insensitive)
	excludeTags?: string[]; // never entries with any of these tags
	fileNameTemplate: string;
	noteTemplate: string;
	tagPrefix: string;
	moveNotes?: boolean; // templated folder: move an existing note when its folder changes (e.g. unread -> archived)
	exportPdf?: boolean; // save Wallabag's PDF export next to each new note (old plugin's "Export as PDF")
	pdfFolder?: string; // where PDFs go; empty = the note's folder
}

/** What the plugin remembers per synced entry (kept in plugin data, so it travels with Obsidian Sync). */
export interface SyncedRecord {
	path: string;
	updatedAt: string;
}

export interface VaultPort {
	ensureFolder(path: string): Promise<void>;
	exists(path: string): Promise<boolean>;
	write(path: string, text: string): Promise<void>; // create or overwrite
	rename(from: string, to: string): Promise<void>; // move a note (keeps links up to date in Obsidian)
	writeBinary?(path: string, data: ArrayBuffer): Promise<void>; // create or overwrite a binary file (PDF export)
}

export interface SyncResult {
	created: number;
	updated: number;
	skipped: number;
	moved: number;
	pdfs?: number;
	errors: string[];
}

export function scopeToQuery(scope: Scope): { archive?: 0 | 1; starred?: 0 | 1 } {
	if (scope === 'unread') return { archive: 0 };
	if (scope === 'archived') return { archive: 1 };
	if (scope === 'starred') return { starred: 1 };
	return {};
}

/** Parse a comma-separated tag list from settings. */
export function parseTagList(s: string): string[] {
	return s.split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
}

/** Tag filter (fork issue quantumgardener#7): include = any-of, exclude wins over include. */
export function passesTagFilter(e: WallabagEntry, include: string[] = [], exclude: string[] = []): boolean {
	const tags = new Set((e.tags ?? []).flatMap((t) => [t.label, t.slug].filter(Boolean).map((x) => String(x).toLowerCase())));
	if (exclude.some((t) => tags.has(t))) return false;
	return include.length === 0 || include.some((t) => tags.has(t));
}

/** Folder for one entry: the folder setting may contain variables, e.g. "Wallabag/{{status}}" or "Wallabag/{{created_year}}".
 * Each path segment is rendered and sanitised; empty segments (e.g. no tags) are dropped. */
export function entryFolder(folderTemplate: string, vars: Record<string, string>): string {
	if (!folderTemplate.includes('{{')) return folderTemplate;
	return folderTemplate.split('/')
		.map((seg) => (seg.includes('{{') ? renderTemplate(seg, vars).trim() : seg))
		.filter((seg) => seg !== '')
		.map((seg) => sanitizeFileName(seg, 80))
		.join('/');
}

function joinPath(folder: string, name: string): string {
	const f = folder.replace(/^\/+|\/+$/g, '');
	return f ? `${f}/${name}` : name;
}

export async function syncEntries(
	entries: WallabagEntry[],
	settings: SyncSettings,
	synced: Record<string, SyncedRecord>,
	vault: VaultPort,
	serverUrl: string,
	htmlToMd: HtmlToMarkdown,
	fetchPdf?: (id: number) => Promise<ArrayBuffer>
): Promise<SyncResult> {
	const r: SyncResult = { created: 0, updated: 0, skipped: 0, moved: 0, pdfs: 0, errors: [] };
	const templated = settings.folder.includes('{{');
	if (!templated) await vault.ensureFolder(settings.folder); // old plugin issue #36: missing folder lost notes
	for (const e of entries) {
		try {
			if (settings.onlyWithAnnotations && !(e.annotations?.length)) { r.skipped++; continue; }
			if (!passesTagFilter(e, settings.includeTags, settings.excludeTags)) { r.skipped++; continue; }
			const key = String(e.id);
			let prev = synced[key];
			if (prev && templated && settings.moveNotes) {
				// issue #1: notes follow the entry, e.g. Wallabag/{{status}} moves a note from unread/ to archived/
				const target = entryFolder(settings.folder, entryVariables(e, serverUrl, htmlToMd, settings.tagPrefix));
				const name = prev.path.split('/').pop() as string;
				const current = prev.path.slice(0, prev.path.length - name.length).replace(/\/+$/, '');
				if (current !== target.replace(/^\/+|\/+$/g, '') && (await vault.exists(prev.path))) {
					await vault.ensureFolder(target);
					let to = joinPath(target, name);
					if (await vault.exists(to)) to = to.replace(/\.md$/, ` (${e.id}).md`);
					await vault.rename(prev.path, to);
					prev = synced[key] = { path: to, updatedAt: prev.updatedAt };
					r.moved++;
				}
			}
			if (prev && (settings.updateMode === 'create-once' || prev.updatedAt === e.updated_at)) {
				// create-once keeps the user's edits (and respects deleted notes); unchanged entries need no rewrite
				r.skipped++;
				continue;
			}
			const vars = entryVariables(e, serverUrl, htmlToMd, settings.tagPrefix);
			const folder = templated ? entryFolder(settings.folder, vars) : settings.folder;
			if (templated && !prev) await vault.ensureFolder(folder); // nested folders created as needed
			let path = prev?.path ?? joinPath(folder, noteFileName(vars, settings.fileNameTemplate));
			if (!prev && (await vault.exists(path))) {
				// different article with the same title: add the id instead of overwriting someone's note
				path = path.replace(/\.md$/, ` (${e.id}).md`);
			}
			vars.pdf_link = '';
			vars.pdf_path = '';
			if (settings.exportPdf && fetchPdf && vault.writeBinary) {
				const name = path.split('/').pop() as string;
				const pdfDir = settings.pdfFolder?.trim() || path.slice(0, path.length - name.length);
				const pdfPath = joinPath(pdfDir, name.replace(/\.md$/, '.pdf'));
				try {
					if (!(await vault.exists(pdfPath))) {
						if (settings.pdfFolder?.trim()) await vault.ensureFolder(pdfDir);
						await vault.writeBinary(pdfPath, await fetchPdf(e.id));
						r.pdfs = (r.pdfs ?? 0) + 1;
					}
					vars.pdf_link = `[[${pdfPath}]]`;
					vars.pdf_path = pdfPath;
				} catch (err) {
					// the note is still written; the PDF is retried when the note is next rewritten
					r.errors.push(`#${e.id} ${e.title}: PDF: ${(err as Error).message}`);
				}
			}
			await vault.write(path, noteText(vars, settings.noteTemplate));
			synced[key] = { path, updatedAt: e.updated_at };
			if (prev) r.updated++; else r.created++;
		} catch (err) {
			r.errors.push(`#${e.id} ${e.title}: ${(err as Error).message}`);
		}
	}
	return r;
}
