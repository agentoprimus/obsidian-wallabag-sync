// Wallabag API client: OAuth2 password grant + refresh, paged entry listing.
// Never clears saved credentials on failure (old plugin issue #43): on refresh failure it
// falls back to a fresh password login, and only reports an error if that fails too.
import type { HttpFn, TokenSet, WallabagEntry, WallabagPage } from './types';

export interface Credentials {
	serverUrl: string;
	clientId: string;
	clientSecret: string;
	username: string;
	password: string;
}

export class WallabagError extends Error {
	constructor(message: string, public status?: number) {
		super(message);
	}
}

export interface ListOptions {
	archive?: 0 | 1; // omit = all
	starred?: 0 | 1;
	since?: number; // unix seconds, entries updated since
	perPage?: number;
	maxPages?: number;
	onPage?: (page: number, pages: number) => void;
}

const form = (o: Record<string, string>) =>
	Object.entries(o).map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');

export class WallabagClient {
	constructor(
		private http: HttpFn,
		private creds: Credentials,
		public tokens: TokenSet | null,
		private onTokens: (t: TokenSet) => void | Promise<void>
	) {}

	private async tokenRequest(body: Record<string, string>): Promise<TokenSet> {
		const res = await this.http({
			url: this.creds.serverUrl + '/oauth/v2/token',
			method: 'POST',
			contentType: 'application/x-www-form-urlencoded',
			body: form(body),
		});
		const j = res.json as { access_token?: string; refresh_token?: string; expires_in?: number; error_description?: string };
		if (res.status !== 200 || !j?.access_token) {
			if (res.status === 200) throw new WallabagError('The server\'s answer does not come from Wallabag. Check the server URL.', 200);
			throw new WallabagError(j?.error_description || `Authentication failed (HTTP ${res.status})`, res.status);
		}
		const t: TokenSet = {
			accessToken: j.access_token,
			refreshToken: j.refresh_token ?? '',
			expiresAt: Date.now() + ((j.expires_in ?? 3600) - 60) * 1000,
		};
		this.tokens = t;
		await this.onTokens(t);
		return t;
	}

	async login(): Promise<TokenSet> {
		const c = this.creds;
		if (!c.serverUrl || !c.clientId || !c.clientSecret || !c.username || !c.password) {
			throw new WallabagError('Fill in server URL, client ID, client secret, username and password in the plugin settings.');
		}
		return this.tokenRequest({
			grant_type: 'password',
			client_id: c.clientId,
			client_secret: c.clientSecret,
			username: c.username,
			password: c.password,
		});
	}

	private async validToken(): Promise<string> {
		if (this.tokens && this.tokens.expiresAt > Date.now()) return this.tokens.accessToken;
		if (this.tokens?.refreshToken) {
			try {
				const t = await this.tokenRequest({
					grant_type: 'refresh_token',
					client_id: this.creds.clientId,
					client_secret: this.creds.clientSecret,
					refresh_token: this.tokens.refreshToken,
				});
				return t.accessToken;
			} catch (e) {
				if (e instanceof WallabagError && e.status === undefined) throw e; // no connection: a login would fail too
				/* fall through to a fresh login; credentials are kept */
			}
		}
		return (await this.login()).accessToken;
	}

	private async get<T>(path: string, retry = true, method: 'GET' | 'PATCH' | 'POST' | 'DELETE' = 'GET', body?: string): Promise<T> {
		const token = await this.validToken();
		const res = await this.http({
			url: this.creds.serverUrl + path,
			method,
			headers: { Authorization: 'Bearer ' + token },
			body,
			contentType: body ? 'application/x-www-form-urlencoded' : undefined,
		});
		if (res.status === 401 && retry) {
			this.tokens = null; // force re-auth once
			return this.get<T>(path, false, method, body);
		}
		if (res.status !== 200) throw new WallabagError(`Wallabag returned HTTP ${res.status} for ${path}`, res.status);
		return res.json as T;
	}

	async listEntries(opts: ListOptions = {}): Promise<WallabagEntry[]> {
		const perPage = opts.perPage ?? 50;
		const maxPages = opts.maxPages ?? 2000; // 100,000 articles; oldest first, so a low cap would drop the newest
		const out: WallabagEntry[] = [];
		for (let page = 1; page <= maxPages; page++) {
			const q: Record<string, string> = { page: String(page), perPage: String(perPage), sort: 'created', order: 'asc', detail: 'full' };
			if (opts.archive !== undefined) q.archive = String(opts.archive);
			if (opts.starred !== undefined) q.starred = String(opts.starred);
			if (opts.since) q.since = String(opts.since);
			const data = await this.get<WallabagPage>('/api/entries.json?' + form(q));
			if (!Array.isArray(data?._embedded?.items)) throw new WallabagError('The server\'s answer is not a Wallabag article list. Check the server URL.', 200);
			out.push(...data._embedded.items);
			opts.onPage?.(page, data.pages);
			if (page >= (data.pages || 1)) break;
		}
		return out;
	}

	async getEntry(id: number): Promise<WallabagEntry> {
		const e = await this.get<WallabagEntry>(`/api/entries/${id}.json`);
		if (e?.id !== id) throw new WallabagError('The server\'s answer is not a Wallabag article.', 200);
		return e;
	}

	/** Wallabag's PDF export of one entry (the old plugin's "Export as PDF"). */
	async exportPdf(id: number): Promise<ArrayBuffer> {
		for (let attempt = 0; attempt < 2; attempt++) {
			const token = await this.validToken();
			const res = await this.http({ url: `${this.creds.serverUrl}/api/entries/${id}/export.pdf`, method: 'GET', headers: { Authorization: 'Bearer ' + token } });
			if (res.status === 401 && attempt === 0) { this.tokens = null; continue; }
			if (res.status !== 200 || !res.arrayBuffer) throw new WallabagError(`Wallabag returned HTTP ${res.status} for the PDF of #${id}`, res.status);
			const start = String.fromCharCode(...new Uint8Array(res.arrayBuffer.slice(0, 1024)));
			if (!start.includes('%PDF')) throw new WallabagError(`Wallabag did not return a PDF for #${id}`, 200); // e.g. an error page
			return res.arrayBuffer;
		}
		throw new WallabagError(`Wallabag refused the PDF of #${id}`, 401);
	}

	/** Archive / star an entry in Wallabag (old plugin issue #61). Returns the updated entry. */
	async updateEntry(id: number, changes: { archive?: 0 | 1; starred?: 0 | 1 }): Promise<WallabagEntry> {
		const body: Record<string, string> = {};
		if (changes.archive !== undefined) body.archive = String(changes.archive);
		if (changes.starred !== undefined) body.starred = String(changes.starred);
		return this.get<WallabagEntry>(`/api/entries/${id}.json`, true, 'PATCH', form(body));
	}

	/** Add tags to an entry (fork issue quantumgardener#8). Wallabag creates tags that don't exist yet. */
	async addTags(id: number, tags: string[]): Promise<WallabagEntry> {
		return this.get<WallabagEntry>(`/api/entries/${id}/tags.json`, true, 'POST', form({ tags: tags.join(',') }));
	}

	/** Delete an entry in Wallabag (fork issue quantumgardener#8). The note in the vault is left alone. */
	async deleteEntry(id: number): Promise<void> {
		await this.get<unknown>(`/api/entries/${id}.json`, true, 'DELETE');
	}
}
