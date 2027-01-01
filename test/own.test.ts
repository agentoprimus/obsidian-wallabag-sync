// Attacks of an outside review (2027-01-01) on "text below a note stays": records older than the note, pictures, PDFs, empty templates.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { syncEntries, ownsNote } from '../src/core/sync';
import { hashText } from '../src/core/text';
const md = (h: string) => h.replace(/<br>/g, '\n\n').replace(/<[^>]+>/g, '').trim();
const entry = (n: number, content: string, o: any = {}): any => ({ id: 7, url: 'https://e.com/a', title: 'T', content, is_archived: 0, is_starred: 0, tags: [], annotations: [], published_by: [], published_at: null, created_at: '2026-12-01T10:00:00+0000', updated_at: `2026-12-${10 + n}T10:00:00+0000`, archived_at: null, starred_at: null, reading_time: 3, domain_name: 'e.com', preview_picture: null, language: 'en', ...o });
const vault = () => { const files = new Map<string, string>(), bins = new Map<string, any>(); return { files, bins, ensureFolder: async (p: string) => p, exists: async (p: string) => files.has(p) || bins.has(p), isNote: (p: string) => files.has(p), read: async (p: string) => files.get(p) ?? '', create: async (p: string, t: string) => { files.set(p, t); },
	replace: async (p: string, t: string, h: string) => { if (hashText(files.get(p)!) !== h) return false; files.set(p, t); return true; }, findNote: (id: any, u: any, n: any) => [...files].find(([, t]) => ownsNote(t, id, u, n))?.[0] ?? null,
	rename: async (a: string, b: string) => { files.set(b, files.get(a)!); files.delete(a); }, createBinary: async (p: string, d: any) => { bins.set(p, d); } }; };
const go = (v: any, rec: any, e: any, o: any = {}, pdf?: any) => syncEntries([e], { folder: 'W', scope: 'all', sinceDays: 0, updateMode: 'update', onlyWithAnnotations: false, fileNameTemplate: '{{title}}', noteTemplate: '', tagPrefix: '', ...o } as any, rec, v, 'https://w', md, pdf);
const count = (s: string, x: string) => s.split(x).length - 1;
const ann = (id: number, quote: string, text = ''): any => ({ id, text, quote, created_at: '', updated_at: '' });
const P = 'W/T.md';
test('W1: text came on A (empty before), the user edits inside it, B syncs', async () => {
	const v = vault(), A: any = {}, B: any = {}, T = 'First para<br>Second para';
	await go(v, A, entry(0, '')); Object.assign(B, structuredClone(A)); await go(v, A, entry(1, T));
	const mine = v.files.get(P)!.replace('Second', '==Second=='); v.files.set(P, mine);
	await go(v, B, entry(1, T)); assert.equal(v.files.get(P), mine);
});
test('W2: text came on A, fetched again and different, B syncs', async () => {
	const v = vault(), A: any = {}, B: any = {};
	await go(v, A, entry(0, '')); Object.assign(B, structuredClone(A)); await go(v, A, entry(1, 'First para<br>Secnd para'));
	await go(v, B, entry(2, 'First para<br>Second para')); assert.equal(count(v.files.get(P)!, 'First para'), 1, v.files.get(P));
});
test('W3: PDF switched on, {{pdf_link}} last, two records', async () => {
	const t0 = '---\nwallabag_id: {{id}}\n---\n# {{title}}\n\n{{content}}\n', set = { exportPdf: true, noteTemplate: t0 + '\n{{pdf_link}}\n' }, v = vault(), A: any = {}, B: any = {}, pdf = async () => new ArrayBuffer(4);
	await go(v, A, entry(0, 'x'), { noteTemplate: t0 }); Object.assign(B, structuredClone(A));
	await go(v, A, entry(0, 'x'), set, pdf); await go(v, B, entry(0, 'x'), set, pdf);
	assert.deepEqual([[...v.bins.keys()], count(v.files.get(P)!, '[[')], [['W/T.pdf'], 1], v.files.get(P));
});
test('W4: {{synced_date}} or {{status}} last, added to the template on both devices', async () => {
	const t0 = '---\nwallabag_id: {{id}}\n---\n# {{title}}\n\n{{content}}\n', set = { noteTemplate: t0 + '\nSynced {{synced_date}}\n' }, v = vault(), A: any = {}, B: any = {};
	await go(v, A, entry(0, 'x'), { noteTemplate: t0 }); Object.assign(B, structuredClone(A)); await go(v, A, entry(0, 'x'), set);
	v.files.set(P, v.files.get(P)!.replace(/Synced .*/, 'Synced 2026-12-30'));
	await go(v, B, entry(0, 'x'), set); assert.equal(count(v.files.get(P)!, 'Synced'), 1, v.files.get(P));
});
test('W5: kept on every sync', async () => {
	const v = vault(), A: any = {}, kept = []; await go(v, A, entry(0, 'one')); v.files.set(P, v.files.get(P)! + '\n---\n');
	for (let i = 0; i < 4; i++) kept.push((await go(v, A, entry(1, 'two'))).kept); assert.deepEqual(kept, [0, 0, 0, 0]);
});
test('W6: two new devices, own text', async () => {
	const v = vault(), A: any = {}, B: any = {}; await go(v, A, entry(0, 'one')); Object.assign(B, structuredClone(A));
	v.files.set(P, v.files.get(P)! + '\nmy words\n'); await go(v, A, entry(1, 'two'));
	const a = await go(v, B, entry(1, 'two')), b = await go(v, B, entry(2, 'three')); assert.deepEqual([a.kept, b.updated], [0, 1]);
});
test('W7: template {{annotations}} only, becomes empty', async () => {
	const v = vault(), A: any = {}, o = { noteTemplate: '{{annotations}}' };
	await go(v, A, entry(0, 'x', { annotations: [ann(1, 'q')] }), o); v.files.set(P, v.files.get(P)! + '\n\nmine');
	await go(v, A, entry(1, 'x'), o); assert.match(v.files.get(P)!, /mine/);
	await go(v, A, entry(2, 'x', { annotations: [ann(2, 'r')] }), o); assert.match(v.files.get(P)!, /> r[^]*mine/);
});
test('W8 ok?: moved by {{status}} with own text, CRLF, edit between read and write', async () => {
	const v = vault(), A: any = {}, o = { folder: 'W/{{status}}', moveNotes: true };
	await go(v, A, entry(0, 'one'), o); const a = 'W/unread/T.md', b = 'W/archived/T.md';
	v.files.set(a, (v.files.get(a)! + '\nmine\n').replace(/\n/g, '\r\n'));
	const r = await go(v, A, entry(1, 'two', { is_archived: 1 }), o); assert.deepEqual([r.moved, r.updated, [...v.files.keys()]], [1, 1, [b]]);
	assert.match(v.files.get(b)!, /two\n\s*mine/);
	const rep = v.replace; v.replace = async (p: string, t: string, h: string) => { v.files.set(p, v.files.get(p)! + 'more\n'); v.replace = rep; return rep(p, t, h); };
	await go(v, A, entry(2, 'three', { is_archived: 1 }), o); await go(v, A, entry(2, 'three', { is_archived: 1 }), o);
	assert.match(v.files.get(b)!, /three\n\s*mine\r?\nmore\n$/); assert.equal(count(v.files.get(b)!, 'mine'), 1);
});
