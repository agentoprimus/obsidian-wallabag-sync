// Tests for the Obsidian-independent core. Unit tests always run; integration tests run against the
// local test Wallabag when WB_URL etc. are set (see test/README.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import './faults';
import './faults-own';
import './unsaved';
import { checkTail, joinOwn, splitOwn } from '../src/core/own';
import { hashText, normalizeServerUrl, sanitizeFileName, yamlString, renderTemplate } from '../src/core/text';
import { entryVariables, noteFileName, noteText } from '../src/core/note';
import { WallabagClient, WallabagError } from '../src/core/api';
import { ownsNote, syncEntries, scopeToQuery, parseTagList, passesTagFilter, entryFolder, type SyncSettings, type SyncedRecord } from '../src/core/sync';
import type { HttpFn, WallabagEntry } from '../src/core/types';

const md = (h: string) => h.replace(/<[^>]+>/g, '').trim();

/** An edit inside our part of the note: right after the properties. */
const inside = (t: string, words: string) => t.replace(/\n---\n/, (m) => `${m}${words}\n`);

test('server URL normalisation (old issues #39, #45)', () => {
	assert.equal(normalizeServerUrl('app.wallabag.it/'), 'https://app.wallabag.it');
	assert.equal(normalizeServerUrl('http://h:8090//'), 'http://h:8090');
	assert.equal(normalizeServerUrl('https://x.org/api'), 'https://x.org');
});

test('YAML-safe titles (colon, quotes, question mark)', () => {
	const t = `Lord of the Rings: Why it's a "good" book?`;
	assert.equal(JSON.parse(yamlString(t)), t);
});

test('file names are sanitised', () => {
	assert.equal(sanitizeFileName('A/B testing: notes #1 [draft]'), 'A B testing notes 1 draft');
	assert.equal(sanitizeFileName('...'), 'Untitled');
});

test('templates', () => {
	assert.equal(renderTemplate('{{ created_date }} {{title}} {{nope}}', { created_date: '2026-12-04', title: 'X' }), '2026-12-04 X ');
});

const entry = (o: Partial<WallabagEntry> = {}): WallabagEntry => ({
	id: 7, url: 'https://e.com/a', title: 'T: x', content: '<p>Hi</p>', is_archived: 0, is_starred: 1,
	tags: [{ id: 1, label: 'reading list', slug: 'reading-list' }], annotations: [], published_by: ['Ann Author'],
	published_at: null, created_at: '2026-12-01T10:00:00+0000', updated_at: '2026-12-01T10:00:00+0000',
	archived_at: null, starred_at: null, reading_time: 3, domain_name: 'e.com', preview_picture: null, language: 'en', ...o,
});

test('note variables: tag labels not slugs (#53), authors (#47)', () => {
	const v = entryVariables(entry(), 'https://w', md);
	assert.equal(v.tags_yaml, '["reading-list"]');
	assert.equal(v.tag_labels, 'reading list');
	assert.equal(v.authors_yaml, '["Ann Author"]');
	assert.equal(v.wallabag_link, 'https://w/view/7');
	assert.equal(v.content_html, '<p>Hi</p>');
	assert.equal(noteFileName(v, '{{created_date}} {{title}}'), '2026-12-01 T x.md');
	assert.match(noteText(v, ''), /title: "T: x"/);
});

function memVault() {
	const files = new Map<string, string>(); const folders = new Set<string>(); const bins = new Map<string, ArrayBuffer>();
	return {
		files, folders, bins,
		ensureFolder: async (p: string) => { folders.add(p); return p; },
		exists: async (p: string) => files.has(p) || bins.has(p),
		isNote: (p: string) => files.has(p),
		read: async (p: string) => files.get(p) ?? '',
		create: async (p: string, t: string) => { assert.ok(!files.has(p), 'create over ' + p); files.set(p, t); },
		replace: async (p: string, t: string, h: string) => { if (hashText(files.get(p) as string) !== h) return false; files.set(p, t); return true; },
		findNote: (id: number, urls: string[], need: boolean) => [...files].find(([, t]) => ownsNote(t, id, urls, need))?.[0] ?? null,
		rename: async (a: string, b: string) => { assert.ok(!files.has(b)); files.set(b, files.get(a) as string); files.delete(a); },
		createBinary: async (p: string, d: ArrayBuffer) => { assert.ok(!bins.has(p)); bins.set(p, d); },
	};
}
const settings = (o: Partial<SyncSettings> = {}): SyncSettings => ({
	folder: 'Wallabag', scope: 'all', sinceDays: 0, updateMode: 'create-once', onlyWithAnnotations: false,
	fileNameTemplate: '{{title}}', noteTemplate: '', tagPrefix: '', ...o,
});

test('sync: creates folder (#36), create-once keeps edits, update mode rewrites changed entries (#58)', async () => {
	const v = memVault(); const synced: Record<string, SyncedRecord> = {};
	let r = await syncEntries([entry()], settings(), synced, v, 'https://w', md);
	assert.deepEqual([r.created, r.updated, r.skipped], [1, 0, 0]);
	assert.ok(v.folders.has('Wallabag'));
	r = await syncEntries([entry({ updated_at: '2026-12-02T00:00:00+0000' })], settings(), synced, v, 'https://w', md);
	assert.deepEqual([r.created, r.updated, r.skipped], [0, 0, 1]);
	r = await syncEntries([entry({ updated_at: '2026-12-02T00:00:00+0000', title: 'New' })], settings({ updateMode: 'update' }), synced, v, 'https://w', md);
	assert.deepEqual([r.created, r.updated], [0, 1]);
	assert.match(v.files.get('Wallabag/T x.md') ?? '', /title: "New"/); // same path kept, content updated
});

test('sync: same title for two articles does not overwrite', async () => {
	const v = memVault(); const synced: Record<string, SyncedRecord> = {};
	await syncEntries([entry(), entry({ id: 8 })], settings(), synced, v, 'https://w', md);
	assert.ok(v.files.has('Wallabag/T x.md') && v.files.has('Wallabag/T x (8).md'));
});

test('PDF export: saved next to the note or in a PDF folder, {{pdf_link}} in the note, failure keeps the note (old plugin "Export as PDF")', async () => {
	const v = memVault(), bins = v.bins;
	const pdf = new Uint8Array([37, 80, 68, 70]).buffer; // "%PDF"
	const calls: number[] = [];
	const fetchPdf = async (id: number) => { calls.push(id); if (id === 9) throw new Error('HTTP 500'); return pdf; };
	const tpl = 'target: {{pdf_link}}\npath: {{pdf_path}}';
	let r = await syncEntries([entry()], settings({ exportPdf: true, noteTemplate: tpl }), {}, v, 'https://w', md, fetchPdf);
	assert.equal(r.pdfs, 1);
	assert.ok(bins.has('Wallabag/T x.pdf'));
	assert.match(v.files.get('Wallabag/T x.md') ?? '', /target: \[\[Wallabag\/T x\.pdf\]\]\npath: Wallabag\/T x\.pdf/);
	r = await syncEntries([entry({ id: 8, title: 'Other' })], settings({ exportPdf: true, pdfFolder: 'Wallabag/PDF', noteTemplate: tpl }), {}, v, 'https://w', md, fetchPdf);
	assert.ok(bins.has('Wallabag/PDF/Other.pdf') && v.folders.has('Wallabag/PDF'));
	r = await syncEntries([entry({ id: 9, title: 'Broken' })], settings({ exportPdf: true, noteTemplate: tpl }), {}, v, 'https://w', md, fetchPdf);
	assert.equal(r.created, 1); // note still written
	assert.match(r.errors[0] ?? '', /PDF: HTTP 500/);
	assert.match(v.files.get('Wallabag/Broken.md') ?? '', /target: \npath: $/);
	// off by default: no download, variables empty
	const before = calls.length;
	await syncEntries([entry({ id: 10, title: 'Plain' })], settings({ noteTemplate: tpl }), {}, v, 'https://w', md, fetchPdf);
	assert.equal(calls.length, before);
	assert.match(v.files.get('Wallabag/Plain.md') ?? '', /target: \npath: $/);
});

test('sync: only with annotations (#59)', async () => {
	const v = memVault();
	const r = await syncEntries([entry(), entry({ id: 9, annotations: [{ id: 1, text: 'n', quote: 'q', created_at: '', updated_at: '' }] })], settings({ onlyWithAnnotations: true }), {}, v, 'https://w', md);
	assert.deepEqual([r.created, r.skipped], [1, 1]);
});

test('tag filter: include any-of, exclude wins, label or slug, case-insensitive (fork #7)', async () => {
	const t = (label: string, slug = label.toLowerCase()) => ({ id: 0, label, slug });
	const a = entry({ id: 1, tags: [t('Research')] }), b = entry({ id: 2, tags: [t('Later'), t('Research')] }), c = entry({ id: 3, tags: [] });
	assert.deepEqual(parseTagList(' Research, later ,,'), ['research', 'later']);
	assert.equal(passesTagFilter(a, ['research']), true);
	assert.equal(passesTagFilter(c, ['research']), false);
	assert.equal(passesTagFilter(b, ['research'], ['later']), false);
	assert.equal(passesTagFilter(c, [], ['later']), true);
	const v = memVault();
	const r = await syncEntries([a, b, c], settings({ includeTags: ['research'], excludeTags: ['later'] }), {}, v, 'https://w', md);
	assert.deepEqual([r.created, r.skipped], [1, 2]);
});

test('folder templates: status/year/tag subfolders, empty segments dropped (old #23, #51)', async () => {
	assert.equal(entryFolder('Wallabag', { status: 'x' }), 'Wallabag');
	assert.equal(entryFolder('Wallabag/{{status}}', { status: 'archived' }), 'Wallabag/archived');
	assert.equal(entryFolder('Wallabag/{{first_tag}}/{{created_year}}', { first_tag: '', created_year: '2026' }), 'Wallabag/2026');
	const unsafe = entryFolder('Wallabag/{{first_tag}}', { first_tag: 'a:b/c' });
	assert.ok(!unsafe.includes(':') && unsafe.split('/').length === 2, unsafe); // tag text cannot add folders or bad characters
	const v = memVault();
	const r = await syncEntries([entry({ id: 1, is_archived: 1 }), entry({ id: 2, title: 'Other', is_archived: 0 })], settings({ folder: 'W/{{status}}' }), {}, v, 'https://w', md);
	assert.equal(r.created, 2);
	const paths = [...v.files.keys()].sort();
	assert.ok(paths[0].startsWith('W/archived/') && paths[1].startsWith('W/unread/'), paths.join(','));
});

test('move notes: archiving moves unread/ -> archived/, keeps edits, respects deleted notes and the toggle (issue #1)', async () => {
	const v = memVault(); const synced: Record<string, SyncedRecord> = {};
	const st = settings({ folder: 'W/{{status}}', moveNotes: true });
	await syncEntries([entry({ id: 1 }), entry({ id: 2, title: 'Gone' })], st, synced, v, 'https://w', md);
	const mine = v.files.get('W/unread/T x.md')! + 'my edits';
	v.files.set('W/unread/T x.md', mine);
	v.files.delete('W/unread/Gone.md'); // user deleted this note
	const later = { is_archived: 1, updated_at: '2026-12-05T00:00:00+0000' };
	const r = await syncEntries([entry({ id: 1, ...later }), entry({ id: 2, title: 'Gone', ...later })], st, synced, v, 'https://w', md);
	assert.equal(r.moved, 1);
	assert.equal(v.files.get('W/archived/T x.md'), mine); // create-once: moved, not rewritten
	assert.ok(!v.files.has('W/unread/T x.md') && !v.files.has('W/archived/Gone.md'));
	assert.equal(synced['1'].path, 'W/archived/T x.md');
	const v2 = memVault(); const s2: Record<string, SyncedRecord> = {};
	await syncEntries([entry({ id: 3 })], settings({ folder: 'W/{{status}}', moveNotes: false }), s2, v2, 'https://w', md);
	const r2 = await syncEntries([entry({ id: 3, ...later })], settings({ folder: 'W/{{status}}', moveNotes: false }), s2, v2, 'https://w', md);
	assert.equal(r2.moved, 0);
	assert.ok(v2.files.has('W/unread/T x.md'));
});

test('interrupted sync: progress is saved every 25 notes and the next sync makes no duplicates', async () => {
	const v = memVault(); const items = Array.from({ length: 60 }, (_, i) => entry({ id: i + 1, title: 'Post ' + i }));
	const port = v;
	let writes = 0; let saves = 0;
	const dying = { ...port, create: (p: string, t: string) => (++writes > 40 ? new Promise<void>(() => {}) : port.create(p, t)) };
	void syncEntries(items, settings(), {}, dying, 'https://w', md, undefined, async () => { saves++; });
	await new Promise((r) => setTimeout(r, 50));
	assert.equal(v.files.size, 40);
	assert.equal(saves, 1);
	v.files.set('Wallabag/Post 0.md', (v.files.get('Wallabag/Post 0.md') ?? '') + '\nmy edit');
	const rec: Record<string, SyncedRecord> = {}; // worst case: no records at all
	const r = await syncEntries(items, settings(), rec, port, 'https://w', md);
	assert.deepEqual([r.created, r.skipped, v.files.size, Object.keys(rec).length], [20, 40, 60, 60]);
	assert.match(v.files.get('Wallabag/Post 0.md') ?? '', /my edit$/);
});

test('files that are not this article\'s note are never overwritten', async () => {
	const v = memVault(); const port = v;
	v.files.set('Wallabag/Post.md', 'mine\nwallabag_id: 8'); // id outside front matter does not count
	v.files.set('Wallabag/Post (8).md', 'also mine');
	await syncEntries([entry({ id: 8, title: 'Post' })], settings({ updateMode: 'update' }), {}, port, 'https://w', md);
	assert.equal(v.files.get('Wallabag/Post (8).md'), 'also mine');
	assert.equal(v.files.size, 3);
});

test('scope mapping', () => {
	assert.deepEqual(scopeToQuery('unread'), { archive: 0 });
	assert.deepEqual(scopeToQuery('starred'), { starred: 1 });
});

test('token refresh failure falls back to login and keeps credentials (#43)', async () => {
	let calls: string[] = [];
	const http: HttpFn = async (req) => {
		calls.push(req.url + ' ' + (req.body?.match(/grant_type=(\w+)/)?.[1] ?? ''));
		if (req.url.endsWith('/oauth/v2/token')) {
			if (req.body?.includes('refresh_token')) return { status: 400, json: { error: 'invalid_grant' } };
			return { status: 200, json: { access_token: 'A2', refresh_token: 'R2', expires_in: 3600 } };
		}
		return { status: 200, json: { page: 1, pages: 1, total: 0, _embedded: { items: [] } } };
	};
	const creds = { serverUrl: 'https://w', clientId: 'c', clientSecret: 's', username: 'u', password: 'p' };
	const c = new WallabagClient(http, creds, { accessToken: 'old', refreshToken: 'R1', expiresAt: 0 }, () => {});
	await c.listEntries();
	assert.deepEqual(calls.map((x) => x.split(' ')[1]), ['refresh_token', 'password', '']);
	assert.equal(creds.password, 'p');
});

const live = process.env.WB_URL;
test('integration: real local Wallabag', { skip: !live }, async () => {
	const http: HttpFn = async (req) => {
		const res = await fetch(req.url, { method: req.method, headers: { ...(req.headers ?? {}), ...(req.contentType ? { 'Content-Type': req.contentType } : {}) }, body: req.body });
		return { status: res.status, json: await res.json().catch(() => null) };
	};
	const c = new WallabagClient(http, { serverUrl: process.env.WB_URL!, clientId: process.env.WB_CLIENT_ID!, clientSecret: process.env.WB_CLIENT_SECRET!, username: process.env.WB_USER!, password: process.env.WB_PASS! }, null, () => {});
	const all = await c.listEntries({ perPage: 2 }); // forces paging
	assert.ok(all.length >= 3, 'fixtures present');
	const archived = await c.listEntries(scopeToQuery('archived'));
	assert.ok(archived.every((e) => e.is_archived === 1 || e.is_archived === true));
	const v = memVault(); const synced: Record<string, SyncedRecord> = {};
	const r = await syncEntries(all, settings({ fileNameTemplate: '{{created_date}} {{title}}' }), synced, v, process.env.WB_URL!, md);
	assert.equal(r.errors.length, 0);
	const lotr = [...v.files.entries()].find(([p]) => p.includes('Lord of the Rings'));
	assert.ok(lotr, 'LOTR note written');
	assert.match(lotr![1], /authors: \["J. R. R. Tolkien", "Christopher Tolkien"\]/);
	assert.match(lotr![1], /tags: \["reading-list", "fantasy"\]/);
	const p3 = all.find((e) => e.title.startsWith('A/B'))!;
	const upd = await c.updateEntry(p3.id, { starred: 1 });
	assert.ok(upd.is_starred === 1 || upd.is_starred === true, 'starred via PATCH');
	await c.updateEntry(p3.id, { starred: 0 });
	const tagged = await c.addTags(p3.id, ['e2e-tag']); // fork #8
	assert.ok(tagged.tags.some((t) => t.label === 'e2e-tag'), 'tag added');
	const tmp = (await c.listEntries()).length;
	// delete: create a throwaway entry via the API first, then delete it
	const created = await (async () => { const r = await http({ url: process.env.WB_URL + '/api/entries.json', method: 'POST', headers: { Authorization: 'Bearer ' + c.tokens!.accessToken }, contentType: 'application/x-www-form-urlencoded', body: 'url=' + encodeURIComponent('https://example.com/delete-me') + '&title=delete-me&content=x' }); return r.json as WallabagEntry; })();
	assert.equal((await c.listEntries()).length, tmp + 1);
	await c.deleteEntry(created.id);
	assert.equal((await c.listEntries()).length, tmp, 'entry deleted');
	const plain = [...v.files.values()].find((t) => t.includes('Plain article'));
	assert.match(plain ?? '', /> Hello world\.\n\nmy note/);
});

const ann = (id: number, quote: string, text = '') => ({ id, text, quote, created_at: '', updated_at: '' });
const upd = settings({ updateMode: 'update' });
const P = 'Wallabag/T x.md';
type V = ReturnType<typeof memVault>;
const run = (v: V, s: Record<string, SyncedRecord>, es: WallabagEntry[], st = upd, discard?: string) =>
	syncEntries(es, st, s, v, 'https://w', md, undefined, undefined, undefined, discard);

test('annotations: new, edited and deleted ones reach the note although updated_at stays the same', async () => {
	const v = memVault(), s: Record<string, SyncedRecord> = {};
	await run(v, s, [entry()]);
	assert.equal((await run(v, s, [entry()])).skipped, 1);
	assert.equal((await run(v, s, [entry({ annotations: [ann(1, 'a quote')] })])).updated, 1);
	assert.match(v.files.get(P)!, /> a quote/);
	assert.equal((await run(v, s, [entry({ annotations: [ann(1, 'a quote', 'my comment')] })])).updated, 1);
	assert.match(v.files.get(P)!, /my comment/);
	assert.equal((await run(v, s, [entry()])).updated, 1);
	assert.doesNotMatch(v.files.get(P)!, /a quote/);
});

test('edited notes are never overwritten; undoing the edit or the discard command updates them', async () => {
	const v = memVault(), s: Record<string, SyncedRecord> = {}, a = entry({ annotations: [ann(1, 'q')] });
	await run(v, s, [entry()]);
	const orig = v.files.get(P)!;
	v.files.set(P, inside(orig, 'my edit'));
	let r = await run(v, s, [a]);
	assert.deepEqual([r.kept, r.updated], [1, 0]);
	r = await run(v, s, [a]);
	assert.deepEqual([r.kept, r.skipped], [0, 1]); // reported once
	assert.match(v.files.get(P)!, /\nmy edit\n/);
	v.files.set(P, orig);
	assert.equal((await run(v, s, [a])).updated, 1);
	v.files.set(P, inside(v.files.get(P)!, 'edit 2'));
	v.files.set('Other.md', '---\nwallabag_id: 7\n---\nmy essay'); // no url: not certainly this article's note
	assert.match((await run(v, s, [entry()], upd, 'Other.md')).errors[0], /does not belong/);
	assert.match((await run(v, s, [entry({ content: null })], upd, P)).errors[0], /could be lost/);
	assert.match(v.files.get(P)!, /\nedit 2\n/);
	assert.equal((await run(v, s, [a], upd, P)).updated, 1);
	assert.doesNotMatch(v.files.get(P)!, /edit 2/);
});

test('upgrade from 0.7.x: untouched notes get the annotations they missed, edited ones are left alone', async () => {
	const two = entry({ annotations: [ann(1, 'one'), ann(2, 'two')] });
	for (const had of [0, 1, 2]) {
		const v = memVault(), s: Record<string, SyncedRecord> = {};
		await run(v, s, [{ ...two, annotations: two.annotations.slice(0, had) }]);
		s['7'] = { path: P, updatedAt: two.updated_at }; // record as written by 0.7.x
		const r = await run(v, s, [two]);
		assert.deepEqual([r.updated, r.kept], had === 2 ? [0, 0] : [1, 0]);
		assert.match(v.files.get(P)!, /> one\n\n> two/);
		s['7'] = { path: P, updatedAt: two.updated_at };
		v.files.set(P, v.files.get(P)! + 'mine');
		await run(v, s, [entry()]);
		assert.match(v.files.get(P)!, /> two[^]*mine$/);
	}
});

test('records lost by an interrupted sync: untouched notes are recognised and stay up to date', async () => {
	const v = memVault(), s: Record<string, SyncedRecord> = {}, a = entry({ annotations: [ann(1, 'q')] });
	await run(v, s, [entry()]);
	const before = { ...s['7'] };
	await run(v, s, [a]); // the note is written, then the app is killed before the record is saved
	s['7'] = before;
	const r = await run(v, s, [a]);
	assert.deepEqual([r.kept, r.skipped], [0, 1]);
	assert.equal((await run(v, s, [entry({ annotations: [ann(1, 'q'), ann(2, 'later')] })])).updated, 1);
});

test('upgrade from 0.7.x: templates with a status, a PDF next to a note that moves, a sync date', async () => {
	const later = { is_archived: 1, is_starred: 0, archived_at: '2026-12-08T00:00:00+0000', updated_at: '2026-12-08T00:00:00+0000', content: '<p>Hi</p>' };
	const st = settings({ updateMode: 'update', folder: 'W/{{status}}', moveNotes: true, exportPdf: true, noteTemplate: '{{synced_date}} {{status}} {{is_starred}} {{updated_at}} {{archived_date}} {{pdf_link}} {{content}} {{annotations}}' });
	const v = memVault(), s: Record<string, SyncedRecord> = {}, pdf = async () => new ArrayBuffer(4);
	await syncEntries([entry()], st, s, v, 'https://w', md, pdf);
	v.files.set('W/unread/T x.md', v.files.get('W/unread/T x.md')!.replace(/^\S+/, '2025-03-04'));
	const old = { path: 'W/unread/T x.md', updatedAt: entry().updated_at };
	s['7'] = { ...old };
	assert.deepEqual([(await syncEntries([entry()], st, s, v, 'https://w', md, pdf)).skipped, v.files.get('W/unread/T x.md')!.slice(0, 10)], [1, '2025-03-04']); // not rewritten for the date
	s['7'] = { ...old };
	const r = await syncEntries([entry(later)], st, s, v, 'https://w', md, pdf);
	assert.deepEqual([r.moved, r.updated, r.kept, v.bins.size], [1, 1, 0, 1]);
	assert.match(v.files.get('W/archived/T x.md')!, /archived false 2026-12-08T\S+ 2026-12-08 \[\[W\/unread\/T x\.pdf\]\]/);
});

test('a date the user corrected is an edit, a status set by hand stays, a changed date in the article arrives', async () => {
	const today = new Date().toISOString().slice(0, 10), a = entry({ created_at: today + 'T01:00:00+0000', content: '<p>On 2020-01-01</p>' });
	const v = memVault(), s: Record<string, SyncedRecord> = {};
	await run(v, s, [a]);
	assert.equal((await run(v, s, [{ ...a, updated_at: 'x', content: `<p>On ${today}</p>` }])).updated, 1);
	v.files.set(P, v.files.get(P)!.replace('saved: ' + today, 'saved: 2019-05-05'));
	await run(v, s, [{ ...a, updated_at: 'y' }]);
	await run(v, s, [{ ...a, updated_at: 'y', annotations: [ann(1, 'q')] }]);
	assert.match(v.files.get(P)!, /saved: 2019-05-05/);
	const w = memVault(), st = settings({ updateMode: 'update', noteTemplate: '{{status}} {{content}}' });
	w.files.set(P, 'archived Hi');
	await run(w, { 7: { path: P, updatedAt: entry().updated_at } }, [entry()], st);
	assert.equal(w.files.get(P), 'archived Hi');
});

test('moved notes are found, deleted notes stay deleted, notes the user moved stay there', async () => {
	const v = memVault(), s: Record<string, SyncedRecord> = {}, changed = { updated_at: '2026-12-09T00:00:00+0000' };
	await run(v, s, [entry(), entry({ id: 8, title: 'Gone', url: 'https://e.com/b' })]);
	v.files.set('Elsewhere/Mine.md', v.files.get(P)!); v.files.delete(P); v.files.delete('Wallabag/Gone.md');
	const r = await run(v, s, [entry({ ...changed, title: 'New' }), entry({ id: 8, title: 'Gone', url: 'https://e.com/b', ...changed })]);
	assert.deepEqual([r.updated, r.created, v.files.size], [1, 0, 1]);
	assert.match(v.files.get('Elsewhere/Mine.md')!, /title: "New"/);

	const w = memVault(), t: Record<string, SyncedRecord> = {}, st = settings({ folder: 'W/{{status}}', moveNotes: true });
	await run(w, t, [entry()], st);
	w.files.set('Projects/T x.md', w.files.get('W/unread/T x.md')!); w.files.delete('W/unread/T x.md');
	t['7'].path = 'Projects/T x.md'; // what the rename event does
	assert.equal((await run(w, t, [entry({ is_archived: 1, ...changed })], st)).moved, 0);
	assert.ok(w.files.has('Projects/T x.md'));
});

test('another server: the same id is another article, the old note stays', async () => {
	for (const st of [upd, settings()]) {
		const v = memVault(), s: Record<string, SyncedRecord> = {};
		await run(v, s, [entry()], st);
		const old = v.files.get(P);
		const r = await run(v, s, [entry({ title: 'Else', url: 'https://z.org/', created_at: '2020-01-01T00:00:00+0000' })], st);
		assert.deepEqual([r.created, v.files.get(P), v.files.has('Wallabag/Else.md')], [1, old, true]);
		// the same server with another time zone is not another server
		assert.equal((await run(v, s, [entry({ title: 'Else', url: 'https://z.org/', created_at: '2020-01-01T00:00:00+0100' })], st)).created, 0);
	}
});

test('PDF: same titles in different folders get their own file; three failures without an answer stop the sync', async () => {
	const v = memVault(), pdf = new ArrayBuffer(4);
	const st = settings({ folder: 'W/{{status}}', exportPdf: true, pdfFolder: 'PDF', noteTemplate: 'x {{pdf_path}}' });
	await syncEntries([entry(), entry({ id: 8, is_archived: 1 })], st, {}, v, 'https://w', md, async () => pdf);
	assert.deepEqual([...v.bins.keys()], ['PDF/T x.pdf', 'PDF/T x (8).pdf']);
	assert.equal(v.files.get('W/archived/T x.md'), 'x PDF/T x (8).pdf');
	let calls = 0;
	const many = Array.from({ length: 9 }, (_, i) => entry({ id: 20 + i, title: 'N' + i }));
	await assert.rejects(syncEntries(many, st, {}, v, 'https://w', md, async () => { calls++; throw new WallabagError('no answer'); }), /no answer/);
	assert.equal(calls, 3);
});

test('client: an answer that is not from Wallabag and an error page instead of a PDF are reported', async () => {
	const creds = { serverUrl: 'https://w', clientId: 'c', clientSecret: 's', username: 'u', password: 'p' }, tok = { accessToken: 'a', refreshToken: '', expiresAt: Date.now() + 1e6 };
	const c = new WallabagClient(async () => ({ status: 200, json: null, arrayBuffer: new TextEncoder().encode('<html>').buffer as ArrayBuffer }), creds, tok, () => {});
	await assert.rejects(c.listEntries(), /not a Wallabag article list/);
	await assert.rejects(c.exportPdf(1), /did not return a PDF/);
});

test('review 12-30: a file that took the place of a deleted note is not moved, and gets no second record', async () => {
	const v = memVault(), s: Record<string, SyncedRecord> = {}, st = settings({ folder: 'W/{{status}}', moveNotes: true });
	const later = { is_archived: 1, updated_at: '2026-12-05T00:00:00+0000' };
	await syncEntries([entry({ id: 1 })], st, s, v, 'https://w', md);
	v.files.set('W/unread/T x.md', 'my own note'); // deleted and replaced while Obsidian was closed
	const r = await syncEntries([entry({ id: 1, ...later })], st, s, v, 'https://w', md);
	assert.deepEqual([r.moved, v.files.get('W/unread/T x.md')], [0, 'my own note']);
	const w = memVault(), t: Record<string, SyncedRecord> = {};
	await syncEntries([entry({ id: 1 })], st, t, w, 'https://w', md);
	const text = w.files.get('W/unread/T x.md')!;
	w.files.clear();
	await syncEntries([entry({ id: 2 }), entry({ id: 1 })], st, t, w, 'https://w', md); // another article with the same title
	assert.deepEqual([t['1'].path, t['2'].path, w.files.size], ['', 'W/unread/T x.md', 1]);
	const u = memVault(), x: Record<string, SyncedRecord> = {};
	await syncEntries([entry({ id: 1 })], st, x, u, 'https://w', md);
	u.files.clear(); // the note has not arrived from the other device yet
	await syncEntries([entry({ id: 1 })], st, x, u, 'https://w', md);
	assert.equal(u.files.size, 0);
	u.files.set('W/unread/T x.md', text);
	const back = await syncEntries([entry({ id: 1, ...later })], st, x, u, 'https://w', md);
	assert.deepEqual([back.moved, x['1'].path, x['1'].was], [1, 'W/archived/T x.md', undefined]);
});

test('review 12-30: discarding edits never drops article text we have no record of', async () => {
	const v = memVault(), s: Record<string, SyncedRecord> = {};
	await run(v, s, [entry()]);
	delete s['7'].text; // written by an older version
	const before = v.files.get(P);
	assert.match((await run(v, s, [entry({ content: null })], upd, P)).errors[0], /could be lost/);
	assert.equal(v.files.get(P), before);
});

test('review 12-30: titles never make hidden files', () => {
	for (const t of ['... .NET tips', '. .a', ' .b']) assert.doesNotMatch(sanitizeFileName(t), /^\./);
	assert.equal(sanitizeFileName('... .NET tips'), 'NET tips');
});

test('second review: templates without an id keep the path; a foreign file is never replaced by "Discard my edits"', async () => {
	const own = { ...upd, noteTemplate: '# {{title}}\n{{content}}' };
	const v = memVault(), s: Record<string, SyncedRecord> = {};
	await run(v, s, [entry()], own);
	v.files.set(P, v.files.get(P)! + 'mine');
	const all = new Map(v.files);
	v.files.clear();
	await run(v, s, [entry()], own); // the folder is missing during one sync
	assert.equal(s['7'].path, P);
	for (const [k, t] of all) v.files.set(k, t);
	assert.equal((await run(v, s, [entry()], own, P)).updated, 1);
	const w = memVault(), t: Record<string, SyncedRecord> = {};
	await run(w, t, [entry()]);
	w.files.set(P, 'my own essay'); // took the deleted note's name while Obsidian was closed
	assert.match((await run(w, t, [entry()], upd, P)).errors[0], /does not belong/);
	assert.equal(w.files.get(P), 'my own essay');
});

test('second review: the date of the sync does not move notes, the status does', async () => {
	const v = memVault(), s: Record<string, SyncedRecord> = {}, st = settings({ folder: 'W (a+b)/{{status}}/{{synced_date}}', moveNotes: true });
	await syncEntries([entry()], st, s, v, 'https://w', md);
	const [p, text] = [...v.files][0]!, old = p.replace(/\d{4}-\d\d-\d\d/, '2025-01-02');
	v.files.delete(p); v.files.set(old, text); s['7'] = { ...s['7'], path: old, dir: old.slice(0, old.lastIndexOf('/')) };
	assert.equal((await syncEntries([entry()], st, s, v, 'https://w', md)).moved, 0);
	assert.equal((await syncEntries([entry({ is_archived: 1, updated_at: '2026-12-05T00:00:00+0000' })], st, s, v, 'https://w', md)).moved, 1);
	assert.match([...v.files.keys()][0]!, /^W \(a\+b\)\/archived\//);
});

test('third review: an old record is not tied to another server\'s article; text from an earlier template is not dropped at once', async () => {
	const v = memVault(), s: Record<string, SyncedRecord> = {};
	await run(v, s, [entry()]);
	const text = v.files.get(P)!;
	delete s['7'].created; // record from before 0.8.0
	const other = entry({ title: 'Other', url: 'https://new.example/y', given_url: undefined, created_at: '2026-12-20T10:00:00+0000', updated_at: '2026-12-20T10:00:00+0000' });
	await run(v, s, [other]);
	assert.deepEqual([s['7'].created, v.files.get(P), v.files.size], [undefined, text, 1]);
	assert.match((await run(v, s, [other], upd, P)).errors[0], /does not belong/);
	const w = memVault(), t: Record<string, SyncedRecord> = {}, bare = { ...upd, noteTemplate: '---\nwallabag_id: {{id}}\nurl: {{url_yaml}}\n---\n{{title}}' };
	await run(w, t, [entry()]);
	assert.match((await run(w, t, [entry({ content: null })], bare, P)).errors[0], /could be lost.*run the command again/);
	assert.equal((await syncEntries([entry({ content: null })], bare, t, w, 'https://w', md, undefined, undefined, undefined, P, true)).updated, 1);
});

// Pictures in the vault (the picture code itself is tested in the Linkwarden plugin, which has the same file)
import { pictureCode } from '../src/core/pictures';

const PIC = 'https://x.org/harbour.png', GONE = 'https://x.org/gone.png';
const picHtml = `<p>Hi <img src="${PIC}"> <img src="${GONE}"></p>`;
const picMd = (h: string) => h.replace(/<img src="([^"]*)">/g, '![p]($1)').replace(/<[^>]+>/g, '').trim();
function picPort(onSave?: () => void) {
	const names = new Map<string, string>(), loads: string[] = [], png = new Uint8Array(200);
	png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	return { names, loads, find: (c: string) => names.get(c) ?? null, load: async (u: string) => { loads.push(u); return u === PIC ? png.buffer : null; },
		save: async (n: string) => { onSave?.(); names.set(pictureCode(n) as string, n); return n; } };
}
const picSync = (version: number, savePictures: boolean, updateMode: 'update' | 'create-once', rec: Record<string, SyncedRecord>, v: ReturnType<typeof memVault>, p: ReturnType<typeof picPort>, stop?: () => boolean) =>
	syncEntries([entry({ content: picHtml + (version > 1 ? '<p>second version</p>' : ''), updated_at: `2026-12-0${version}T10:00:00+0000` })], settings({ savePictures, updateMode }), rec, v, 'https://w', picMd, undefined, undefined, stop, undefined, false, p);
const firstNote = (f: Map<string, string>) => [...f.values()][0] as string;

test('pictures: saved, linked, kept through an update, also after they were moved', async () => {
	const v = memVault(), p = picPort(), rec: Record<string, SyncedRecord> = {};
	const r = await picSync(1, true, 'update', rec, v, p);
	assert.deepEqual([r.created, r.pictures, r.picturesFailed, r.errors.length], [1, 1, 1, 0]);
	const name = [...p.names.values()][0] as string, path = [...v.files.keys()][0] as string;
	assert.ok(firstNote(v.files).includes(`![p](${name}) ![p](${GONE})`), firstNote(v.files));
	assert.equal((await picSync(1, true, 'update', rec, v, p)).skipped, 1);
	assert.equal(p.loads.length, 2, 'nothing is loaded for an unchanged article');
	v.files.set(path, firstNote(v.files).replace(`](${name})`, `](<My files/${name}>)`));
	const r2 = await picSync(2, true, 'update', rec, v, p);
	assert.deepEqual([r2.updated, r2.kept], [1, 0]);
	assert.ok(firstNote(v.files).includes('second version') && firstNote(v.files).includes(name));
	assert.equal(p.loads.filter((u) => u === PIC).length, 1);
});

test('pictures: nothing is loaded when off, for edited notes, or for existing notes with "keep my note"', async () => {
	const v = memVault(), p = picPort(), rec: Record<string, SyncedRecord> = {};
	await picSync(1, false, 'update', rec, v, p);
	await picSync(2, true, 'create-once', rec, v, p);
	const path = [...v.files.keys()][0] as string, mine = inside(firstNote(v.files), 'my words');
	v.files.set(path, mine);
	assert.equal((await picSync(2, true, 'update', rec, v, p)).kept, 1);
	assert.deepEqual([p.loads.length, firstNote(v.files)], [0, mine]);
});

test('pictures: switched on for existing notes, off again, and records lost in between', async () => {
	const v = memVault(), p = picPort(), rec: Record<string, SyncedRecord> = {};
	await picSync(1, false, 'update', rec, v, p);
	assert.equal((await picSync(1, true, 'update', rec, v, p)).updated, 1);
	for (const k of Object.keys(rec)) delete rec[k];
	assert.equal((await picSync(1, true, 'update', rec, v, p)).kept, 0);
	assert.equal((await picSync(1, false, 'update', rec, v, p)).updated, 1);
	for (const k of Object.keys(rec)) delete rec[k];
	assert.equal((await picSync(1, true, 'update', rec, v, p)).updated, 1);
	assert.match(firstNote(v.files), /-pic[0-9a-z]{14}\.png/);
});

test('pictures: edited or stopped while they are loaded', async () => {
	for (const what of ['edit', 'stop']) {
		const v = memVault(), rec: Record<string, SyncedRecord> = {}; let stop = false, hit = 0;
		const p = picPort(() => { hit++; const [k, t] = [...v.files][0] as [string, string]; if (what === 'edit') v.files.set(k, inside(t, 'my words')); else stop = true; });
		assert.equal((await picSync(1, true, 'update', rec, v, p, () => stop)).created, 1);
		assert.equal(hit, 1);
		const r = await picSync(1, true, 'update', rec, v, p);
		if (what === 'edit') assert.ok(r.updated === 0 && firstNote(v.files).includes('\nmy words\n'));
		else assert.ok(r.pictures === 0 && /-pic/.test(firstNote(v.files)));
	}
});

test('review: a PDF is saved once, also when the sync is switched off while pictures are loaded', async () => {
	const v = memVault(), rec: Record<string, SyncedRecord> = {}, pdf = async () => new ArrayBuffer(9); let stop = false;
	const go = (n: number, p: ReturnType<typeof picPort>) => syncEntries([entry({ content: picHtml + n, updated_at: `2026-12-0${n}T10:00:00+0000` })], settings({ savePictures: true, updateMode: 'update', exportPdf: true, noteTemplate: n > 1 ? '{{id}} {{content}} {{pdf_link}}' : '' }), rec, v, 'https://w', picMd, pdf, undefined, () => stop, undefined, false, p);
	await syncEntries([entry({ content: 'x' })], settings({ updateMode: 'update' }), rec, v, 'https://w', picMd);
	for (let n = 2; n < 6; n++) { stop = false; await go(n, picPort(() => { stop = true; })); }
	stop = false; await go(6, picPort());
	assert.deepEqual([v.bins.size, v.files.size], [1, 1]);
});

test('pictures: a site that was down is asked again later, five times at most; a picture that is not there is not', async () => {
	for (const mode of ['update', 'create-once'] as const) {
		const v = memVault(), p = picPort(), rec: Record<string, SyncedRecord> = {}, now = Date.now; let down = true, asked = 0, hours = 0;
		const load = p.load; p.load = async (u: string) => { if (u === PIC) { asked++; if (down) throw new Error('down'); } return load(u); };
		Date.now = () => now() + hours * 3_600_000;
		try {
			await picSync(1, true, mode, rec, v, p);
			await picSync(1, true, mode, rec, v, p); assert.equal(asked, 1, 'not at once');
			for (let i = 0; i < 9; i++) { hours += 20; await picSync(1, true, mode, rec, v, p); }
			assert.equal(asked, 5);
			for (const k of Object.keys(rec)) rec[k]!.pics = [1, 0];
			down = false; const r = await picSync(1, true, mode, rec, v, p);
			assert.deepEqual([asked, r.pictures, p.loads.filter((u) => u === GONE).length <= 7], [6, 1, true]);
			assert.match(firstNote(v.files), /-pic[0-9a-z]{14}\.png/);
			assert.equal(Object.values(rec)[0]!.pics, undefined);
			const r2 = await picSync(1, true, mode, rec, v, p); assert.deepEqual([asked, r2.kept, r2.updated], [6, 0, 0]);
			if (mode === 'update') assert.equal((await picSync(2, true, mode, rec, v, p)).updated, 1);
		} finally { Date.now = now; }
	}
});

test('pictures: none for a template without the article text; an edited note is not touched by a late picture', async () => {
	const v = memVault(), p = picPort(), rec: Record<string, SyncedRecord> = {};
	const load = p.load; p.load = async () => { throw new Error('down'); };
	await picSync(1, true, 'create-once', rec, v, p);
	p.load = load; for (const k of Object.keys(rec)) rec[k]!.pics = [0, 0];
	const path = [...v.files.keys()][0] as string, mine = inside(firstNote(v.files), 'mine'); v.files.set(path, mine);
	await picSync(1, true, 'create-once', rec, v, p);
	assert.deepEqual([p.loads.length, firstNote(v.files)], [0, mine]);
	await syncEntries([entry({ content: picHtml })], settings({ savePictures: true, noteTemplate: '{{title}}' }), {}, memVault(), 'https://w', picMd, undefined, undefined, undefined, undefined, false, p);
	assert.equal(p.loads.length, 0);
});

test('review 2: late pictures also when the article is no longer in the list, and after the records were lost', async () => {
	for (const lost of [false, true]) {
		const v = memVault(), p = picPort(), rec: Record<string, SyncedRecord> = {}, load = p.load;
		p.load = async () => { throw new Error('down'); };
		await picSync(1, true, 'create-once', rec, v, p);
		p.load = load;
		if (lost) { for (const k of Object.keys(rec)) delete rec[k]; await picSync(1, true, 'create-once', rec, v, p); }
		else { for (const k of Object.keys(rec)) rec[k]!.pics = [1, 0]; await syncEntries([], settings({ savePictures: true }), rec, v, 'https://w', picMd, undefined, undefined, undefined, undefined, false, p); }
		assert.match(firstNote(v.files), /-pic[0-9a-z]{14}\.png/, String(lost));
		assert.equal(v.files.size, 1);
	}
});

test('own text below a note: found by the hash of our part, put back after one empty line', () => {
	const ours = '---\nid: 1\n---\n# T\n\n> quote\n\nlast line\n', h = hashText(ours);
	for (const tail of ['', '\n', 'mine', '\nmine\n', '\n\n\n## Mine\n\n- a\n', '---\nx\n---', '\n![[my.png]]']) {
		const o = splitOwn(ours + tail, h);
		assert.equal((o?.ours ?? '') + (o?.tail ?? ''), ours + tail); assert.equal(hashText(o!.ours), h); assert.equal(o!.tail.trim(), tail.trim());
		const c = splitOwn((ours + tail).replace(/\n/g, '\r\n'), h); assert.equal(c!.tail.trim(), tail.trim().replace(/\n/g, '\r\n'));
		const next = joinOwn('new\n\n', o!.tail); // stays the same from now on
		if (tail.trim()) { assert.match(next, /^new\n\n/); assert.ok(next.endsWith(tail)); assert.equal(joinOwn('new\n', splitOwn(next, hashText('new'))!.tail), next); } else assert.equal(next, 'new\n\n');
	}
	for (const bad of ['x' + ours + 'mine', ours.replace('quote', 'quotes') + 'mine', ours.trimEnd() + ' mine', 'mine', '', ours.slice(0, 20)]) assert.equal(splitOwn(bad, h), null, bad);
	// Records of two devices differ: what a newer sync wrote is not the user's.
	const own = { ours: 'a\n', tail: '\n> b\n' };
	assert.deepEqual(checkTail(own, 'a\n\n> b\n\n> c\n'), { ours: 'a\n\n> b\n', tail: '' });
	assert.equal(checkTail(own, 'a\n\n> c\n\n> b\n'), null);
	assert.deepEqual(checkTail(own, 'a\n\n> c\n'), own);
});

const STEP = (v: V, rec: Record<string, SyncedRecord>, n: number, discard?: string) =>
	run(v, rec, [entry({ content: '<p>step ' + n + '</p>', updated_at: `2026-12-${10 + n}T00:00:00+0000`, annotations: Array.from({ length: n }, (_, i) => ann(i + 1, 'q' + i)) })], upd, discard);

test('own text below a note stays through every update; also if an older version had stopped at it', async () => {
	let seed = 7; const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
	const words = ['mine', '- [ ] task', '', '> my quote', '```\ncode\n```', '# My heading', 'ä 😀 ', '![[own.png]]', '---', '\tindented'];
	for (let round = 0; round < 60; round++) {
		const v = memVault(), rec: Record<string, SyncedRecord> = {};
		await STEP(v, rec, 0);
		let tail = '';
		for (let step = 1; step < 6; step++) {
			if (rnd(3)) { const add = '\nthought ' + round + '\n' + Array.from({ length: 1 + rnd(4) }, () => words[rnd(words.length)]).join('\n') + (rnd(2) ? '\n' : ' my end'); tail += add; v.files.set(P, v.files.get(P)! + add); }
			if (!rnd(5)) rec['7'] = { ...rec['7'], kept: 'left alone by an older version' };
			const r = await STEP(v, rec, step), now = v.files.get(P)!;
			assert.deepEqual([r.updated, r.kept, r.errors], [1, 0, []], now);
			assert.ok(now.trimEnd().endsWith(tail.trimEnd()), `round ${round}: ${JSON.stringify([now.slice(-200), tail])}`);
			assert.ok(now.includes('step ' + step) && !now.includes('step ' + (step - 1)), now);
			assert.equal(now.split('wallabag_id:').length, 2, now);
			assert.equal((await STEP(v, rec, step)).updated, 0); assert.equal(v.files.get(P), now);
		}
	}
	// A change in our part as well: the note is left alone. Discarding removes both.
	const v = memVault(), rec: Record<string, SyncedRecord> = {};
	await STEP(v, rec, 0);
	const both = inside(v.files.get(P)!, 'here') + '\nand there'; v.files.set(P, both);
	assert.deepEqual([(await STEP(v, rec, 1)).kept, v.files.get(P)], [1, both]);
	assert.equal((await STEP(v, rec, 1, P)).updated, 1);
	assert.doesNotMatch(v.files.get(P)!, /here|and there/);
});
