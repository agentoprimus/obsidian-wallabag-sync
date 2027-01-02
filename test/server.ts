// A made-up Wallabag: just what the plugin asks for.
export interface Article { id: number; n: number; title: string; url: string; html: string; tags: string[]; quotes: [string, string][]; archived: boolean; created: string }
const ann = ([quote, text]: [string, string], i: number) => ({ id: i + 1, quote, text, created_at: '', updated_at: '' });
export const entry = (a: Article): any => ({ id: a.id, url: a.url, title: a.title, content: a.html || null, is_archived: a.archived, is_starred: 0, tags: a.tags.map((t, i) => ({ id: i, label: t, slug: t })), annotations: a.quotes.map(ann),
	published_by: [], published_at: null, created_at: a.created + '+0000', updated_at: 'u' + a.n, archived_at: null, starred_at: null, reading_time: 1, domain_name: 'e.com', preview_picture: null, language: 'en' });
export const api = {
	server: 'https://w', idKey: 'wallabag_id', key: (id: number) => String(id), fullId: (id: number): any => id, folder: 'W', byStatus: 'W/{{status}}',
	settings: { serverUrl: 'https://w', clientId: 'c', clientSecret: 's', username: 'u', password: 'p', folder: 'W' } as Record<string, unknown>,
	token: 't1',
	answer(q: any, list: Article[]): any {
		if (q.url.endsWith('/oauth/v2/token')) return { json: { access_token: api.token, refresh_token: 'r', expires_in: 3600 } };
		if (q.headers?.Authorization !== 'Bearer ' + api.token) return { status: 401, json: {} };
		const u = new URL(q.url), one = /entries\/(\d+)\.json/.exec(u.pathname)?.[1], pdf = /entries\/(\d+)\/export\.pdf/.exec(u.pathname)?.[1];
		if (pdf) return { data: new TextEncoder().encode('%PDF ' + pdf).buffer };
		if (one) { const a = list.find((x) => x.id === Number(one)); return a ? { json: entry(a) } : { status: 404, json: {} }; }
		const per = Number(u.searchParams.get('perPage')), page = Number(u.searchParams.get('page')), pages = Math.max(1, Math.ceil(list.length / per));
		return page > pages ? { status: 404, json: {} } : { json: { page, pages, total: list.length, _embedded: { items: list.slice((page - 1) * per, page * per).map(entry) } } };
	},
};
