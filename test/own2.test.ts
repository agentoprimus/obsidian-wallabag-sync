// Second round of the outside review (2027-01-01), with random runs of two devices.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { syncEntries, ownsNote } from '../src/core/sync';
import { hashText } from '../src/core/text';
import { md, count, vault, pics, fuzz } from './common';
const entry = (n: number, content: string, o: any = {}): any => ({ id: 7, url: 'https://e.com/a', title: 'T', content, is_archived: 0, is_starred: 0, tags: [], annotations: [], published_by: [], published_at: null, created_at: '2026-12-01T10:00:00+0000', updated_at: 'u' + n, archived_at: null, starred_at: null, reading_time: 3, domain_name: 'e.com', preview_picture: null, language: 'en', ...o });
const go = (v: any, rec: any, e: any, o: any = {}, pdf?: any, p?: any) => syncEntries([e], { folder: 'W', scope: 'all', sinceDays: 0, updateMode: 'update', onlyWithAnnotations: false, fileNameTemplate: '{{title}}', noteTemplate: '', tagPrefix: '', ...o } as any, rec, v, 'https://w', md, pdf, undefined, undefined, undefined, false, p);
const ann = (id: number, quote: string, text = ''): any => ({ id, text, quote, created_at: '', updated_at: '' });
const mk = () => vault(ownsNote), P = 'W/T.md', FM = '---\nwallabag_id: {{id}}\nurl: {{url_yaml}}\n---\n', pdf = async () => new ArrayBuffer(4);
const run = (v: any, rec: any, s: any, set: any, p: any) => go(v, rec, entry(s.n, s.paras.join('<br>'), { language: s.title, tags: [{ id: 1, label: s.title, slug: s.title }], annotations: s.hs.map((h: any) => ann(...(h as [number, string, string]))) }), set, pdf, p);
const TP = ['', FM + '{{content}}\n\n{{annotations}}', FM + '{{tags}}\n\n{{annotations}}\n\n## Notes\n', FM + '{{content}}\n\nSynced {{synced_date}}\n', FM + '{{content}}\n\n{{pdf_link}}\n'];
test('fuzz', async () => { assert.equal(await fuzz(mk, run, P, TP, 6000), 0); });
test('fuzz pdf', async () => { assert.equal(await fuzz(mk, (v, r, s, set, p) => run(v, r, s, { ...set, exportPdf: true }, p), P, TP, 4000), 0); });
test('V1: PDF switched on on both, own text below, A updates, B adopts: second PDF?', async () => {
	for (const t of ['', FM + '{{pdf_link}}\n\n{{content}}\n']) { const v = mk(), A: any = {}, B: any = {}; await go(v, A, entry(0, 'x'), { noteTemplate: t }); Object.assign(B, structuredClone(A)); const set = { noteTemplate: t, exportPdf: true };
		v.files.set(P, v.files.get(P)! + '\nmine\n'); await go(v, A, entry(1, 'y'), set, pdf); await go(v, B, entry(1, 'y'), set, pdf); assert.deepEqual([...v.bins.keys()], ['W/T.pdf'], JSON.stringify(t) + v.files.get(P)); }
});
test('V2: unclear goes stale: clear change, race, undo of the race', async () => {
	const v = mk(), A: any = {}; await go(v, A, entry(0, 'one')); const X = v.files.get(P)! + '\nNew heading\n'; v.files.set(P, X); assert.equal((await go(v, A, entry(1, 'one<br>New heading'))).kept + 0, 0 + 0);
});
test('V2b', async () => {
	const v = mk(), A: any = {}; await go(v, A, entry(0, 'one')); const X = v.files.get(P)! + '\nNew heading\nmine\n'; v.files.set(P, X); assert.equal((await go(v, A, entry(1, 'one<br>other<br>New heading'))).kept, 1);
	v.before = () => v.files.set(P, X + 'typing'); await go(v, A, entry(2, 'three')); v.files.set(P, X); for (let i = 0; i < 3; i++) await go(v, A, entry(2, 'three')); assert.match(v.files.get(P)!, /three[^]*mine/, JSON.stringify(A));
});
test('V3: pictures, late pictures, typing meanwhile, adoption', async () => {
	const H = 'text <img src="https://x.org/a.png"> end';
	for (const mode of ['update', 'create-once']) for (const late of [false, true]) { const v = mk(), p = pics(), A: any = {}, set = { savePictures: true, updateMode: mode }, type = () => v.files.set(P, v.files.get(P)! + '\nmine ![p](https://x.org/a.png)\n'); p.down = late; if (!late) p.onLoad = type; await go(v, A, entry(0, H), set, undefined, p);
		if (late) { p.down = false; A['7'].pics = [0, 0]; p.onLoad = type; await go(v, A, entry(0, H), set, undefined, p); } for (let i = 0; i < 2; i++) await go(v, A, entry(0, H), set, undefined, p); const t = v.files.get(P)!; assert.match(t, /-pic[^]*end[^]*mine !\[p\]\(https/, mode + late); assert.equal(A['7'].pics, undefined); }
	for (const forget of [false, true]) { const v = mk(), p = pics(), A: any = {}, set = { savePictures: true }; await go(v, A, entry(0, 'old'), set, undefined, p); const B = forget ? {} : structuredClone(A); v.files.set(P, v.files.get(P)! + '\nmine\n'); await go(v, A, entry(1, H), set, undefined, p); assert.equal((await go(v, B, entry(1, H), set, undefined, p)).kept, 0); assert.equal((await go(v, B, entry(2, H + '2'), set, undefined, p)).updated, 1); }
});

test('V1 detail', async () => { const t = FM + '{{pdf_link}}\n\n{{content}}\n', v = mk(), A: any = {}, B: any = {}; await go(v, A, entry(0, 'x'), { noteTemplate: t }); Object.assign(B, structuredClone(A)); const set = { noteTemplate: t, exportPdf: true };
	v.files.set(P, v.files.get(P)! + '\nmine\n'); const a = await go(v, A, entry(1, 'y'), set, pdf), b = await go(v, B, entry(1, 'y'), set, pdf); console.log('V1d', JSON.stringify([a, b, [...v.bins.keys()], v.files.get(P)])); });
