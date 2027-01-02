// Like faults.ts, for what only Wallabag Sync has: notes that follow the article's folder, annotations, PDFs, moving to another server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api, article, desk, type Desk } from './kit';
import { WallabagClient } from '../src/core/api';
import { ownsNote, syncEntries } from '../src/core/sync';
import { vault } from './common';
import { entry } from './server';
const U = 'W/unread/T.md', R = 'W/archived/T.md', st = { folder: 'W/{{status}}' };
const text = (d: Desk, p: string) => d.v.text(p) as string, set = (d: Desk, o: object, i = 0) => { Object.assign(d.articles[i]!, o); d.articles[i]!.n++; };
const shift = async (d: Desk, archived: boolean) => { set(d, { archived }); return d.sync(); };

test('faults: archive and back: the note moves with everything in it, never over another file', async () => {
	for (const alwaysUpdateLinks of [true, false]) {
		const d = await desk([article(7)], st); d.v.config = { alwaysUpdateLinks }; await d.sync(); d.v.put(U, text(d, U) + '\nmine\n'); d.v.put(R, 'my own note'); d.v.put('W/archived/T (7).md', 'another');
		assert.match(await shift(d, true), / 1 moved/); assert.equal(text(d, R), 'my own note'); assert.equal(text(d, 'W/archived/T (7).md'), 'another'); assert.match(text(d, 'W/archived/T (7-2).md'), /mine/);
		assert.equal(d.v.notes().length, 3); await shift(d, false); assert.equal(d.v.notes().length, 3); assert.match(text(d, 'W/unread/T (7-2).md'), /mine/);
	}
});
test('faults: a note the user moved stays there, whatever happens in Wallabag', async () => {
	for (const how of ['open', 'closed', 'records lost']) {
		const d = await desk([article(7)], st); await d.sync(); await d.v.createFolder('Mine');
		if (how === 'open') await d.v.rename(d.v.file(U), 'Mine/T.md'); else { d.v.put('Mine/T.md', text(d, U)); d.v.all.delete(U); if (how !== 'closed') await d.change({ synced: {} }); await d.open(); }
		for (const a of [true, false, true]) { assert.doesNotMatch(await shift(d, a), / new.* moved/); assert.deepEqual(d.v.notes(), ['Mine/T.md'], how); }
	}
});
test('faults: a file of the user at the note\'s place is not moved', async () => {
	const d = await desk([article(7)], st); await d.sync(); d.v.put(U, 'my essay'); await d.open(); await shift(d, true); assert.deepEqual([d.v.notes(), text(d, U)], [[U], 'my essay']);
});
test('faults: folders that differ only in capitals or in how accents are written: the note is not moved again and again', async () => {
	const d = await desk([article(7, { archived: true })], st, true); d.v.put('W/Archived/x.md', 'x'); await d.sync(); for (let i = 0; i < 3; i++) { set(d, {}); await d.sync(); await d.open(); } assert.deepEqual(d.v.notes(), ['W/Archived/T.md', 'W/Archived/x.md']);
	const e = await desk([article(7, { archived: false, tags: ['é'] })], { folder: 'Lese\u0301/{{first_tag}}' }); await e.sync(); const p = e.v.notes(); set(e, {}); assert.doesNotMatch(await e.sync(), /moved/); assert.deepEqual(e.v.notes(), p);
});
test('faults: the folder is on the disk with the accent as a sign of its own (written on a Mac): the note is not moved', async () => {
	const v = vault(ownsNote), p = 'W/e\u0301/T.md', a = article(7, { tags: ['\u00e9'] }), rec: any = { 7: { path: p, dir: 'W/e\u0301', updatedAt: 'u1', signature: 'x', created: a.created } }; v.files.set(p, '---\nwallabag_id: 7\n---\nmine');
	const r = await syncEntries([entry(a)], { folder: 'W/{{first_tag}}', scope: 'all', sinceDays: 0, updateMode: 'create-once', onlyWithAnnotations: false, fileNameTemplate: '', noteTemplate: '', tagPrefix: '', moveNotes: true }, rec, v, 'https://w', (h) => h); assert.deepEqual([r.moved, [...v.files.keys()]], [0, [p]]);
});
test('faults: the folder has the date of the sync: the note is not moved every day', async () => {
	const d = await desk([article(7)], { folder: 'W/{{synced_date}}' }); await d.sync(); const [p] = d.v.notes(); d.v.put('W/2020-01-02/T.md', text(d, p)); d.v.all.delete(p); Object.assign(d.rec['7'], { path: 'W/2020-01-02/T.md', dir: 'W/2020-01-02' });
	assert.doesNotMatch(await d.sync(), /moved/); assert.deepEqual(d.v.notes(), ['W/2020-01-02/T.md']);
});
test('faults: annotations: comments, quotes of several lines, changes and the last one deleted, also with "only with annotations"', async () => {
	const d = await desk([article(7, { quotes: [['one\ntwo', 'my view']] }), article(8, { title: 'U' })], { onlyWithAnnotations: true }); await d.sync(); assert.deepEqual(d.v.notes(), ['W/T.md']); assert.match(text(d, 'W/T.md'), /> one\n> two\n\nmy view/);
	d.articles[0]!.quotes = [['one\ntwo', 'changed']]; await d.sync(); assert.match(text(d, 'W/T.md'), /changed/); d.articles[0]!.quotes = []; await d.sync(); assert.doesNotMatch(text(d, 'W/T.md'), /> /);
});
test('faults: another Wallabag server: the same number is another article; a changed time zone is not another server', async () => {
	for (const updateMode of ['update', 'create-once']) for (const old of [false, true]) {
		const d = await desk([article(7)], { updateMode }); await d.sync(); if (old) { delete d.rec['7'].created; delete d.rec['7'].hash; } const t = text(d, 'W/T.md');
		set(d, { title: 'Else', url: 'https://z.org/', created: '2020-01-01T00:00:00' }); await d.sync(); assert.equal(text(d, 'W/T.md'), t); assert.match(await d.sync({ id: 7, path: 'W/T.md' }), /does not belong/); assert.equal(text(d, 'W/T.md'), t);
	}
	const d = await desk([article(7)]); await d.sync(); d.before = (q) => { const a = /entries\.json/.test(q.url) && api.answer(q, d.articles); if (!a || !a.json._embedded) return undefined; for (const e of a.json._embedded.items) e.created_at = e.created_at.replace('+0000', '+0100'); return a; };
	set(d, { html: 'two', url: 'https://moved.org/' }); await d.sync(); assert.deepEqual(d.v.notes(), ['W/T.md']); assert.match(text(d, 'W/T.md'), /two/);
});
test('faults: notes of another server lie in the vault and the records are empty', async () => {
	const d = await desk([article(7, { title: 'Here' })]), other = '---\nurl: "https://other.org/"\nwallabag_id: 7\n---\nnotes'; d.v.put('Old/A.md', other); await d.sync(); assert.equal(text(d, 'Old/A.md'), other); assert.equal(d.rec['7'].path, 'W/Here.md');
});
test('faults: PDFs: loaded once, found after they were moved, never an error page', async () => {
	const d = await desk([article(7)], { exportPdf: true }), pdfs = () => d.calls.filter((u) => u.endsWith('.pdf')).length; await d.sync(); await d.v.createFolder('PDF'); await d.v.rename(d.v.file('W/T.pdf'), 'PDF/mine.pdf');
	set(d, { html: 'two' }); await d.sync(); assert.deepEqual([pdfs(), d.v.getFiles().length], [1, 2]);
	const e = await desk([article(7), article(8, { title: 'U' })], { exportPdf: true }); let n = 0; e.before = (q) => (q.url.endsWith('.pdf') ? (++n === 1 ? { status: 200, text: '<html>error' } : n === 2 ? ((api.token = 't3'), undefined) : undefined) : undefined);
	try { await e.sync(); } finally { api.token = 't1'; } assert.deepEqual(e.v.getFiles().map((f: any) => f.path).sort(), ['W/T.md', 'W/U.md', 'W/U.pdf']);
});
test('faults: a PDF is on the disk, but the note could not be written: it is not loaded twice', async () => {
	const d = await desk([article(7)]); await d.sync(); await d.change({ exportPdf: true }); set(d, { html: 'two' }); const p = d.v.process.bind(d.v); d.v.process = async () => { throw new Error('disk'); }; await d.sync(); d.v.process = p; await d.sync();
	assert.deepEqual(d.v.getFiles().map((f: any) => f.path).sort(), ['W/T.md', 'W/T.pdf']); assert.equal(d.rec['7'].pdf, 'W/T.pdf');
});
test('faults: client: one article, and the right one', async () => {
	const c = new WallabagClient(async () => ({ status: 200, json: { id: 8 } }), { serverUrl: 'https://w', clientId: 'c', clientSecret: 's', username: 'u', password: 'p' }, { accessToken: 'a', refreshToken: '', expiresAt: Date.now() + 1e6 }, () => {});
	await assert.rejects(c.getEntry(7), /not a Wallabag article/);
});
test('faults: a note of an old version, without a hash: blank lines are no edit, a joined paragraph is', async () => {
	for (const joined of [false, true]) { const d = await desk([article(7, { html: 'one<br>two' })]); await d.sync(); const t = text(d, 'W/T.md').replace('one\n\ntwo', joined ? 'one two' : 'one\n\n\n\ntwo'); d.v.put('W/T.md', t); d.app.stored = JSON.stringify({ ...d.plugin.settings, synced: { 7: { path: 'W/T.md', updatedAt: 'u1' } } }); await d.open(); await d.sync(); assert.equal(text(d, 'W/T.md'), t); set(d, { html: 'three' }); await d.sync(); if (joined) assert.equal(text(d, 'W/T.md'), t); else assert.match(text(d, 'W/T.md'), /three/); }
});
