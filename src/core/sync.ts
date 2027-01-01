// Sync engine, independent of Obsidian: decides which entries become/updated notes.
import type { WallabagEntry } from './types';
import { annotationsMarkdown, entryVariables, noteFileName, noteText, type HtmlToMarkdown } from './note';
import { WallabagError } from './api';
import { findPictures, PictureSaver, sameEitherWay, isDue, type Pending, type PicturePort } from './pictures';
import { checkTail, joinOwn, splitOwn } from './own';
import { hashText, renderTemplate, sameText, sanitizeFileName } from './text';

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
	savePictures?: boolean; // save the pictures of the notes in the vault
	moveNotes?: boolean; // templated folder: move an existing note when its folder changes (e.g. unread -> archived)
	exportPdf?: boolean; // save Wallabag's PDF export next to each new note (old plugin's "Export as PDF")
	pdfFolder?: string; // where PDFs go; empty = the note's folder
}

/** What the plugin remembers per synced entry (kept in plugin data). Fields marked optional are missing in records written before 0.8.0. */
export interface SyncedRecord {
	path: string; // '' after the user deleted the note: never recreated
	was?: string; // where the note was when a sync did not find it: it may still arrive from another device
	updatedAt: string; // the entry's updated_at when we last wrote or checked the note
	signature?: string; // updated_at + annotations + output settings: changes when any of them changes
	hash?: string; // hash of the text we last wrote; a different text on disk means the user edited the note
	created?: string; // the entry's creation time: after a move to another server the same id is a different article
	pics?: Pending; // pictures are missing that may come later
	kept?: string; // signature of the change we did not apply because the user edited the note
	unclear?: string; // hash of the whole note when we could not tell whose the text below ours is (goes with `kept`)
	dir?: string; // the folder we chose; a note that is somewhere else was moved by the user and stays there
	pdf?: string; // the PDF we saved for it
	text?: boolean; // the note has the article text
}

export interface VaultPort {
	ensureFolder(path: string): Promise<string>; // returns the folder's real path (its case can differ on macOS and Windows)
	exists(path: string): Promise<boolean>; // is the name taken? (on macOS and Windows also when only the case differs)
	isNote(path: string): boolean; // exactly this path is a file in the vault
	create(path: string, text: string): Promise<void>;
	/** Replace the text only if the current text still has this hash; false = it changed in the meantime. */
	replace(path: string, text: string, expectedHash: string): Promise<boolean>;
	read(path: string): Promise<string>;
	/** Path of a note anywhere in the vault with this wallabag_id. Its url must be one of urls; a note without one counts only if needUrl is false. */
	findNote?(id: number, urls: string[], needUrl: boolean): string | null;
	rename(from: string, to: string): Promise<void>; // move a note (keeps links up to date in Obsidian)
	createBinary?(path: string, data: ArrayBuffer): Promise<void>; // new binary file (PDF export)
}

export interface SyncResult {
	created: number;
	updated: number;
	skipped: number;
	moved: number;
	pictures?: number; // saved in the vault
	picturesFailed?: number;
	kept: number; // changed in Wallabag, but the user edited the note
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

/** Short stable hash (djb2) of the settings that change a note's text. */
export function outputKey(s: Pick<SyncSettings, 'noteTemplate' | 'tagPrefix' | 'savePictures'>): string {
	const str = `${s.noteTemplate}\u0000${s.tagPrefix}${s.savePictures ? '\u0000pictures' : ''}`; // nothing added when off: existing notes keep their signature
	let h = 5381;
	for (let i = 0; i < str.length; i++) h = ((h * 33) ^ str.charCodeAt(i)) >>> 0;
	return h.toString(36);
}

/** Wallabag does not touch an article's updated_at when an annotation is added, edited or deleted, so annotations are part of the signature. */
export function signature(e: WallabagEntry, key = ''): string {
	return [e.updated_at, ...(e.annotations ?? []).map((a) => `${a.id}:${hashText(`${a.quote}\u0000${a.text}`)}`).sort(), key].join('|');
}

/** Values the url property of this entry's note can have. */
export function entryUrls(e: WallabagEntry, serverUrl: string): string[] {
	return [e.url, e.given_url, `${serverUrl}/view/${e.id}`].filter((u): u is string => !!u);
}

/** Our note for this article? Looks only at the front matter: the id must match, and the url too if there is one. */
export function ownsNote(text: string, id: number, urls: string[], needUrl = false): boolean {
	if (!hasId(text, id)) return false;
	const u = /^url:[ \t]*(\S.*?)[ \t]*$/m.exec(frontMatter(text))?.[1];
	if (u === undefined) return !needUrl;
	return urls.some((x) => u.replace(/^(["'])(.*)\1$/, '$2') === x || u === JSON.stringify(x));
}

const splitPath = (p: string): [string, string] => { const i = p.lastIndexOf('/'); return [i < 0 ? '' : p.slice(0, i), p.slice(i + 1)]; };
const nfc = (p: string) => p.normalize('NFC');
const cleanFolder = (p: string) => p.replace(/^\/+|\/+$/g, '');

/** First free name: "Title.md", "Title (7).md", "Title (7-2).md"… */
async function freePath(want: string, id: number, vault: VaultPort, ours?: (path: string) => Promise<boolean>): Promise<{ path: string; ours: boolean }> {
	const [, stem = want, ext = ''] = /^(.*)(\.\w+)$/s.exec(want) ?? [];
	let path = want;
	for (let n = 1; await vault.exists(path); n++) {
		if (await ours?.(path)) return { path, ours: true };
		path = `${stem} (${n === 1 ? id : `${id}-${n}`})${ext}`;
	}
	return { path, ours: false };
}

const frontMatter = (text: string) => /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';

/** Does the note's front matter carry this article's id? */
export function hasId(text: string, id: number): boolean {
	return /^wallabag_id:[ \t]*["']?([^"'\s]+)["']?[ \t]*$/m.exec(frontMatter(text))?.[1] === String(id);
}

/** Do notes from this template carry the id? ('' = built-in: yes.) Without it, the recorded path is all we have to know a note by. */
const writesId = (template: string) => !template || /^wallabag_id:/m.test(frontMatter(template));

/** Is the file at the record's path still this article's note, and not another file that took its name? */
export function isStillOurs(text: string, rec: SyncedRecord, noteTemplate: string, id: number): boolean {
	return (!!rec.hash && !!splitOwn(text, rec.hash)) || hasId(text, id) || !writesId(noteTemplate);
}

const writesText = (template: string) => !template || /\{\{\s*content/.test(template);

/** Could replacing the note lose article text the server no longer has? Unknown for notes of older versions: then the user may insist. */
function textAtRisk(prev: SyncedRecord | undefined, noteTemplate: string, anyway: boolean): boolean {
	if (!writesText(noteTemplate)) return !!prev?.text && !anyway; // the text is from an earlier template
	return prev?.text ?? !anyway;
}
const INSIST = ' To replace it anyway, run the command again within a minute.';

/** A note that is gone gives up its path, so that the next file with that name is not taken for it. */
export function forgetLostPaths(synced: Record<string, SyncedRecord>, noteTemplate: string, isNote: (path: string) => boolean): void {
	if (writesId(noteTemplate)) for (const [k, r] of Object.entries(synced)) if (r.path && !isNote(r.path)) synced[k] = { ...r, path: '', was: r.path };
}

/** A note belongs to one article. `key` has just been found to own this one, so an older record that still points there is out of date. */
function claimer(synced: Record<string, SyncedRecord>): (path: string, key: string) => void {
	const owner = new Map(Object.entries(synced).filter(([, r]) => r.path).map(([k, r]) => [r.path, k]));
	return (path, key) => {
		const k = owner.get(path), r = k === undefined ? undefined : synced[k];
		if (k !== undefined && k !== key && r?.path === path) synced[k] = { ...r, path: '', was: undefined };
		owner.set(path, key);
	};
}

/** Back at its old place (it arrived late from another device)? Its text is what we wrote, or it carries this article's id. */
async function backAgain(prev: SyncedRecord, vault: VaultPort, ours: (text: string) => boolean): Promise<string | null> {
	if (!prev.was || !vault.isNote(prev.was)) return null;
	const text = await vault.read(prev.was);
	return ours(text) || (!!prev.hash && !!splitOwn(text, prev.hash)) ? prev.was : null;
}

const MARK = '\u0001';
const ANYDATE = 'ANYSYNCDATE';
/** The date of the sync is no reason to move a note: any date may stand where the folder has {{synced_date}}. */
const sameButSyncDate = (folder: string, pattern: string) => pattern.includes(ANYDATE)
	&& new RegExp('^' + nfc(pattern).split(ANYDATE).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\d{4}-\\d\\d-\\d\\d') + '$', 'i').test(nfc(folder));
const ELSEWHERE = '?'; // as a record's dir: the user chose the note's place
const CHECKPOINT_EVERY = 25;

/** Pictures that could not be loaded earlier: another try, unless the user has edited the note. null = the plugin was switched off. */
async function latePictures(rec: SyncedRecord, vault: VaultPort, pictures: PictureSaver, article: string | null, cancelled?: () => boolean): Promise<SyncedRecord | null> {
	const full = await vault.read(rec.path), own = splitOwn(full, rec.hash ?? '');
	if (!own) return { ...rec, pics: undefined };
	const old = own.ours;
	const text = await pictures.localize(old, rec.path, article);
	if (cancelled?.()) return null;
	stillThere(vault, rec.path);
	if (text !== old && !(await vault.replace(rec.path, joinOwn(text, own.tail), hashText(full)))) return splitOwn(await vault.read(rec.path), rec.hash ?? '') ? rec : { ...rec, pics: undefined }; // text added below meanwhile: again next time
	const now: SyncedRecord = { ...rec, hash: hashText(text), pics: pictures.pending(rec.pics) };
	return now;
}

function stillThere(vault: VaultPort, path: string): void {
	if (!vault.isNote(path)) throw new Error('the note was moved or deleted while its pictures were loaded; the next sync goes on');
}

export async function syncEntries(
	entries: WallabagEntry[],
	settings: SyncSettings,
	synced: Record<string, SyncedRecord>,
	vault: VaultPort,
	serverUrl: string,
	htmlToMd: HtmlToMarkdown,
	fetchPdf?: (id: number) => Promise<ArrayBuffer>,
	onCheckpoint?: () => Promise<void>, // called every 25 changes, so an interrupted sync keeps its records
	cancelled?: () => boolean, // the plugin was switched off
	discardEditsIn?: string, // the user asked to replace this note, edits included; entries must hold only its article
	discardAnyway = false, // also if we cannot tell whether article text is lost
	picturePort?: PicturePort
): Promise<SyncResult> {
	const r: SyncResult = { created: 0, updated: 0, skipped: 0, moved: 0, kept: 0, pdfs: 0, errors: [] };
	const pictures = settings.savePictures && picturePort ? new PictureSaver(picturePort, serverUrl, cancelled) : null;
	const seen = new Set<string>();
	const sameNote = (a: string, b: string, date: string) => (pictures ? sameText(sameEitherWay(a), sameEitherWay(b), date) : sameText(a, b, date));
	/** "Keep my note", and the record was lost, for example because the app was closed during a sync: pictures may still be missing. */
	const asFound = async (path: string, vars: Record<string, string>): Promise<Partial<SyncedRecord>> => {
		const text = pictures ? await vault.read(path) : '';
		return findPictures(text).length && sameNote(text, noteText({ ...vars, synced_date: MARK }, settings.noteTemplate), MARK) ? { hash: hashText(text), pics: [0, 0] } : {};
	};
	const known = (t: string) => (pictures ? pictures.known(t) : t); // with the pictures that are here already
	const templated = settings.folder.includes('{{');
	const force = discardEditsIn !== undefined;
	const keep = settings.updateMode === 'create-once';
	const outKey = outputKey(settings);
	const fixedFolder = templated || force ? '' : await vault.ensureFolder(settings.folder); // old plugin issue #36: missing folder lost notes
	let changed = 0, noAnswer = 0;
	forgetLostPaths(synced, settings.noteTemplate, (p) => vault.isNote(p));
	const claim = claimer(synced);
	const checkpoint = async () => { if (onCheckpoint && ++changed % CHECKPOINT_EVERY === 0) await onCheckpoint(); };
	for (const e of entries) {
		if (cancelled?.()) break;
		try {
			const id = String(e.id), urls = entryUrls(e, serverUrl), created = (e.created_at ?? '').slice(0, 19); // without the time zone
			seen.add(id);
			let prev: SyncedRecord | undefined = synced[id];
			// Same id but another creation time: the user moved to another Wallabag server. Leave the old note alone.
			const otherEntry = !!prev?.created && !!created && prev.created !== created;
			if (otherEntry) prev = undefined;
			if (force) {
				// Only a note that certainly belongs to this article: the one we recorded, or one with the same id and url.
				const text = await vault.read(discardEditsIn);
				if (!(prev?.created && prev.path === discardEditsIn && isStillOurs(text, prev, settings.noteTemplate, e.id)) && !ownsNote(text, e.id, urls, true)) {
					throw new Error('this note does not belong to that article, so it was not changed');
				}
				prev = { ...prev, path: discardEditsIn, updatedAt: '' };
			} else {
				if (settings.onlyWithAnnotations && !prev && !(e.annotations?.length)) { r.skipped++; continue; }
				if (!passesTagFilter(e, settings.includeTags, settings.excludeTags)) { r.skipped++; continue; }
			}
			if (prev && (!prev.path || !vault.isNote(prev.path))) {
				// Deleted or moved, maybe while Obsidian was closed (or the note has not arrived from another device yet).
				const back = await backAgain(prev, vault, (t) => ownsNote(t, e.id, urls));
				const found = back ?? vault.findNote?.(e.id, urls, false);
				if (!found) { r.skipped++; continue; }
				prev = synced[id] = { ...prev, path: found, was: undefined, dir: prev.dir ?? (back ? undefined : ELSEWHERE) }; // the user chose this place
				claim(found, id);
			}
			if (prev && !prev.created && !force) {
				// A record from before 0.8.0. If the note's url contradicts, the user has moved to another server: leave the old note alone.
				const text = await vault.read(prev.path);
				if (hasId(text, e.id) && !ownsNote(text, e.id, urls)) { r.skipped++; continue; }
				prev = synced[id] = { ...prev, created };
			}
			if (prev && templated && settings.moveNotes && !force) {
				// issue #1: notes follow the entry, e.g. Wallabag/{{status}} moves a note from unread/ to archived/
				const vars = entryVariables(e, serverUrl, () => '', settings.tagPrefix);
				let target = cleanFolder(entryFolder(settings.folder, vars));
				const [current, name] = splitPath(prev.path);
				const chosen = prev.dir ?? current;
				if (nfc(current) === nfc(target) || sameButSyncDate(current, cleanFolder(entryFolder(settings.folder, { ...vars, synced_date: ANYDATE })))) target = current;
				const move = current !== target && current === chosen
					&& isStillOurs(await vault.read(prev.path), prev, settings.noteTemplate, e.id);
				if (move) target = cleanFolder(await vault.ensureFolder(target));
				if (move && current !== target) {
					const { path: to } = await freePath(joinPath(target, name), e.id, vault);
					const oldPdf = prev.path.replace(/\.md$/, '.pdf'); // versions before 0.8.0 did not remember it
					if (!prev.hash && !prev.pdf && settings.exportPdf && !settings.pdfFolder?.trim() && await vault.exists(oldPdf)) prev = { ...prev, pdf: oldPdf };
					await vault.rename(prev.path, to);
					prev = { ...prev, path: to };
					r.moved++;
					await checkpoint();
				}
				if (splitPath(prev.path)[0] === target && prev.dir !== target) prev = { ...prev, dir: target };
				synced[id] = prev;
			}
			if (prev?.hash && pictures && !force && isDue(prev.pics)) {
				const now = await latePictures(prev, vault, pictures, e.url ?? '', cancelled);
				if (!now) break;
				prev = synced[id] = now;
			}
			if (prev && keep && !force) { r.skipped++; continue; } // keeps the user's edits, needs no reading
			const sig = signature(e, outKey);
			let current = '', edited = false, whole = '', tail = '', unclear = false;
			if (prev) {
				if (!force && !prev.kept && prev.signature === sig && prev.hash) { r.skipped++; continue; }
				current = whole = await vault.read(prev.path);
				if (prev.hash) {
					const own = splitOwn(whole, prev.hash);
					edited = !own;
					if (own && !force) ({ ours: current, tail } = own); // what the user added below our part stays there
				}
				if (!force && prev.kept === sig && (edited || !prev.hash || prev.unclear === hashText(whole))) {
					// The user edited this note (or we can't tell): never overwrite it.
					r.skipped++;
					continue;
				}
			}
			const vars = entryVariables(e, serverUrl, htmlToMd, settings.tagPrefix);
			if (!vars.content && (force ? textAtRisk(prev, settings.noteTemplate, discardAnyway) : prev?.text)) {
				if (force) throw new Error('Wallabag has no text for this article, and text in the note could be lost, so the note was not changed.' + (prev?.text && writesText(settings.noteTemplate) ? '' : INSIST));
				r.skipped++;
				continue;
			}
			let path = prev?.path ?? '', dir = prev?.dir;
			if (!prev) {
				const found = vault.findNote?.(e.id, urls, otherEntry); // e.g. after "Start over": the note may have been moved or renamed
				if (found) { prev = { path: found, updatedAt: '', dir: ELSEWHERE }; claim(found, id); }
				else {
					if (cancelled?.()) break;
					const folder = templated ? await vault.ensureFolder(entryFolder(settings.folder, vars)) : fixedFolder;
					// Never overwrite a file we don't know. Adopt it if it is our note for this article (after an interrupted
					// sync or "Start over"), otherwise pick a free name (another article with the same title).
					const free = await freePath(joinPath(folder, noteFileName(vars, settings.fileNameTemplate)), e.id, vault,
						async (p) => ownsNote(await vault.read(p), e.id, urls, otherEntry));
					path = free.path;
					if (free.ours) { prev = { path, updatedAt: '' }; claim(path, id); }
					dir = cleanFolder(folder);
				}
				if (prev) {
					path = prev.path;
					dir = prev.dir ?? dir;
					if (keep) {
						synced[id] = { path, updatedAt: e.updated_at, created, dir, ...await asFound(path, vars) };
						seen.delete(id); // missing pictures: in the last pass
						r.skipped++;
						await checkpoint();
						continue;
					}
					current = whole = await vault.read(path);
				}
			}

			let adopted = false, behind = false; // behind: our record is older than the note
			const ownPdf = (p: string) => p || joinPath(cleanFolder(settings.pdfFolder?.trim() ?? '') || splitPath(path)[0], splitPath(path)[1].replace(/\.md$/, '.pdf'));
			if (prev && !force) {
				const now = noteText({ ...vars, pdf_link: settings.exportPdf ? `[[${ownPdf(prev.pdf ?? '')}]]` : '', pdf_path: settings.exportPdf ? ownPdf(prev.pdf ?? '') : '' }, settings.noteTemplate);
				if (tail) {
					const own = checkTail({ ours: current, tail }, now);
					if (own) { behind = !own.tail; ({ ours: current, tail } = own); } else { current = whole; tail = ''; edited = unclear = true; }
				}
				if (edited || !prev.hash) {
					// Another device has written what we would write now, and the user added something below it.
					const own = splitOwn(whole, hashText(known(now)));
					if (own?.tail.trim()) { ({ ours: current, tail } = own); edited = unclear = false; adopted = behind = true; }
				}
			}

			// The PDF's place is known before it is downloaded, because the note links to it.
			vars.pdf_link = vars.pdf_path = '';
			let pdf = '', havePdf = false;
			if (settings.exportPdf && fetchPdf && vault.createBinary) {
				const [noteDir, name] = splitPath(path);
				const pdfDir = cleanFolder(settings.pdfFolder?.trim() ?? '') || noteDir;
				pdf = prev?.pdf || joinPath(pdfDir, name.replace(/\.md$/, '.pdf'));
				havePdf = await vault.exists(pdf);
				if (havePdf && (!prev || (prev.hash && !prev.pdf && !edited && !behind) || Object.entries(synced).some(([k, x]) => k !== id && x.pdf === pdf))) { pdf = (await freePath(pdf, e.id, vault)).path; havePdf = false; } // another article's PDF
			}
			const setPdf = (p: string) => { vars.pdf_link = p ? `[[${p}]]` : ''; vars.pdf_path = p; };
			setPdf(havePdf ? pdf : '');

			if (prev && (!prev.hash || edited) && !force && !adopted) {
				// The text is not what we remember writing. It is still untouched if it is what we would write now: the last sync was
				// interrupted before it saved its records, or another device wrote the note. Notes from before 0.8.0 have no hash;
				// they may lack the newest annotations, which those versions did not notice, or show an earlier status.
				const list = e.annotations ?? [];
				let same = false;
				for (let n = list.length; n >= (edited ? list.length : 0) && !same; n--) {
					const now: Record<string, string> = { ...vars, annotations: annotationsMarkdown(list.slice(0, n)) };
					const variants: Record<string, string>[] = [now];
					if (!edited && prev.updatedAt !== e.updated_at) for (const archived of [true, false]) for (const starred of [true, false]) {
						const old = { ...now, status: archived ? 'archived' : 'unread', is_archived: String(archived), is_starred: String(starred), updated_at: prev.updatedAt || (now.updated_at ?? '') };
						variants.push(old, { ...old, archived_date: '' });
					}
					same = variants.some((v) => sameNote(current, noteText({ ...v, synced_date: MARK }, settings.noteTemplate), MARK));
				}
				if (!same) {
					// Without a hash we can't tell what changed; stay quiet only if it is surely nothing in Wallabag.
					if (prev.kept !== sig && (edited ? prev.signature !== sig : prev.updatedAt !== e.updated_at || list.length > 0)) r.kept++; else r.skipped++;
					synced[id] = { ...prev, path, created, dir, kept: sig, unclear: unclear ? hashText(whole) : undefined };
					continue;
				}
			}
			if (cancelled?.()) break;
			let pics = prev?.pics;
			if (pictures && prev) { // before anything is written
				await pictures.localize(noteText(vars, settings.noteTemplate), path, e.url ?? '');
				if (cancelled?.()) break;
				stillThere(vault, path);
				pics = pictures.pending();
			}
			if (pdf && !havePdf && fetchPdf && vault.createBinary) {
				try {
					const data = await fetchPdf(e.id);
					noAnswer = 0;
					const [pdfDir, name] = splitPath(pdf);
					pdf = joinPath(await vault.ensureFolder(pdfDir), name);
					await vault.createBinary(pdf, data);
					r.pdfs = (r.pdfs ?? 0) + 1;
					setPdf(pdf);
					if (prev) prev = synced[id] = { ...prev, pdf }; // whatever happens next
				} catch (err) {
					// Several in a row without an answer: the server is the problem, so stop. The next sync goes on from here.
					if (err instanceof WallabagError && (err.status === undefined || err.status === 401) && ++noAnswer >= 3) throw err;
					// Otherwise the note is still written; the PDF is retried when the note is next rewritten.
					pdf = '';
					r.errors.push(`#${e.id} ${e.title}: PDF: ${(err as Error).message}`);
				}
			}
			const text = known(noteText(vars, settings.noteTemplate));
			const record: SyncedRecord = { path, updatedAt: e.updated_at, signature: sig, hash: hashText(text), created, dir, text: !!vars.content, ...(pics ? { pics } : {}) };
			if (pdf || prev?.pdf) record.pdf = pdf || prev?.pdf;
			if (cancelled?.()) break;
			if (!prev) {
				await vault.create(path, text);
				if (pictures) {
					// Only now, because Obsidian can place attachments next to a note only when the note is there.
					synced[id] = { ...record, pics: [0, 0] }; // interrupted: the next sync goes on
					const full = await pictures.localize(text, path, e.url ?? '');
					if (cancelled?.()) { r.created++; break; }
					stillThere(vault, path);
					if (full === text || await vault.replace(path, full, hashText(text))) { record.hash = hashText(full); record.pics = pictures.pending(); }
					else if (splitOwn(await vault.read(path), record.hash ?? '')) record.pics = [0, 0]; // text added below meanwhile: the next sync goes on
					else record.kept = sig; // the user was faster
				}
				r.created++;
			} else if (!force && sameText(current, known(noteText({ ...vars, synced_date: MARK }, settings.noteTemplate)), MARK)) { // at most the date of the sync differs: nothing to write
				record.hash = hashText(current);
				r.skipped++;
			} else if (await vault.replace(path, joinOwn(text, tail), hashText(whole))) {
				r.updated++;
			} else { // edited while we were working
				synced[id] = { ...prev, path, created, dir, kept: sig, unclear: undefined };
				r.kept++;
				continue;
			}
			synced[id] = record;
			await checkpoint();
		} catch (err) {
			if (err instanceof WallabagError && noAnswer >= 3) throw err;
			r.errors.push(`#${e.id} ${e.title}: ${(err as Error).message}`);
		}
	}
	// Pictures of notes whose article was not in the list this time, for example because it is no longer starred.
	if (pictures && !force) for (const id of Object.keys(synced)) {
		if (cancelled?.()) break;
		const rec = synced[id];
		if (!rec || seen.has(id) || !rec.hash || !rec.path || !isDue(rec.pics) || !vault.isNote(rec.path)) continue;
		try {
			const now = await latePictures(rec, vault, pictures, null, cancelled);
			if (now && synced[id] === rec) synced[id] = now; // not over a newer record from another device
		} catch (err) { r.errors.push(`${rec.path}: ${(err as Error).message}`); }
	}
	r.pictures = pictures?.saved;
	r.picturesFailed = pictures?.failed;
	return r;
}
