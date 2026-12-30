// Tests for the Obsidian-independent core. Unit tests always run; integration tests run against the
// local test Wallabag when WB_URL etc. are set (see test/README.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hashText, normalizeServerUrl, sanitizeFileName, yamlString, renderTemplate } from '../src/core/text';
import { entryVariables, noteFileName, noteText } from '../src/core/note';
import { WallabagClient, WallabagError } from '../src/core/api';
import { ownsNote, syncEntries, scopeToQuery, parseTagList, passesTagFilter, entryFolder, type SyncSettings, type SyncedRecord } from '../src/core/sync';
import type { HttpFn, WallabagEntry } from '../src/core/types';

const md = (h: string) => h.replace(/<[^>]+>/g, '').trim();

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
	v.files.set(P, orig + '\nmy edit');
	let r = await run(v, s, [a]);
	assert.deepEqual([r.kept, r.updated], [1, 0]);
	r = await run(v, s, [a]);
	assert.deepEqual([r.kept, r.skipped], [0, 1]); // reported once
	assert.match(v.files.get(P)!, /my edit$/);
	v.files.set(P, orig);
	assert.equal((await run(v, s, [a])).updated, 1);
	v.files.set(P, v.files.get(P)! + 'edit 2');
	v.files.set('Other.md', '---\nwallabag_id: 7\n---\nmy essay'); // no url: not certainly this article's note
	assert.match((await run(v, s, [entry()], upd, 'Other.md')).errors[0], /does not belong/);
	assert.match((await run(v, s, [entry({ content: null })], upd, P)).errors[0], /could be lost/);
	assert.match(v.files.get(P)!, /edit 2$/);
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
