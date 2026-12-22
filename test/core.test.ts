// Tests for the Obsidian-independent core. Unit tests always run; integration tests run against the
// local test Wallabag when WB_URL etc. are set (see test/README.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeServerUrl, sanitizeFileName, yamlString, renderTemplate } from '../src/core/text';
import { entryVariables, noteFileName, noteText } from '../src/core/note';
import { WallabagClient } from '../src/core/api';
import { syncEntries, scopeToQuery, parseTagList, passesTagFilter, entryFolder, type SyncSettings, type SyncedRecord } from '../src/core/sync';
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
	const files = new Map<string, string>(); const folders = new Set<string>();
	return {
		files, folders,
		ensureFolder: async (p: string) => { folders.add(p); },
		exists: async (p: string) => files.has(p),
		write: async (p: string, t: string) => { files.set(p, t); },
		rename: async (a: string, b: string) => { files.set(b, files.get(a) as string); files.delete(a); },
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
	const bins = new Map<string, ArrayBuffer>();
	const v = { ...memVault(), writeBinary: async (p: string, d: ArrayBuffer) => { bins.set(p, d); } };
	v.exists = async (p: string) => v.files.has(p) || bins.has(p);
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
	v.files.set('W/unread/T x.md', 'my edits');
	v.files.delete('W/unread/Gone.md'); // user deleted this note
	const later = { is_archived: 1, updated_at: '2026-12-05T00:00:00+0000' };
	const r = await syncEntries([entry({ id: 1, ...later }), entry({ id: 2, title: 'Gone', ...later })], st, synced, v, 'https://w', md);
	assert.equal(r.moved, 1);
	assert.equal(v.files.get('W/archived/T x.md'), 'my edits'); // create-once: moved, not rewritten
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
	const port = { ...v, read: async (p: string) => v.files.get(p) ?? '' };
	let writes = 0; let saves = 0;
	const dying = { ...port, write: (p: string, t: string) => (++writes > 40 ? new Promise<void>(() => {}) : port.write(p, t)) };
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
	const v = memVault(); const port = { ...v, read: async (p: string) => v.files.get(p) ?? '' };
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

test('duplicate finder keeps the tracked note, else the oldest, and ignores single notes', async () => {
	const { findDuplicates } = await import('../src/core/dupes');
	const g = findDuplicates([
		{ path: 'W/A.md', id: '1', mtime: 5 }, { path: 'W/A (1).md', id: '1', mtime: 1 },
		{ path: 'W/B.md', id: '2', mtime: 3 }, { path: 'W/B (2).md', id: '2', mtime: 9 },
		{ path: 'W/C.md', id: '3', mtime: 1 }, { path: 'W/x.md', id: '', mtime: 1 }, { path: 'W/y.md', id: '', mtime: 1 },
	], { 1: { path: 'W/A.md' } });
	assert.deepEqual(g.map((x) => [x.id, x.keep.path, x.copies.map((c) => c.path)]), [['1', 'W/A.md', ['W/A (1).md']], ['2', 'W/B.md', ['W/B (2).md']]]);
});
