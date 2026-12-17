// Shapes of the Wallabag API objects we use (subset of /api/entries response).
export interface WallabagTag {
	id: number;
	label: string;
	slug: string;
}

export interface WallabagAnnotation {
	id: number;
	text: string;
	quote: string;
	created_at: string;
	updated_at: string;
}

export interface WallabagEntry {
	id: number;
	url: string;
	given_url?: string;
	title: string;
	content: string | null;
	is_archived: number | boolean;
	is_starred: number | boolean;
	tags: WallabagTag[];
	annotations: WallabagAnnotation[];
	published_by: string[] | null;
	published_at: string | null;
	created_at: string;
	updated_at: string;
	archived_at: string | null;
	starred_at: string | null;
	reading_time: number;
	domain_name: string | null;
	preview_picture: string | null;
	language: string | null;
}

export interface WallabagPage {
	page: number;
	pages: number;
	total: number;
	_embedded: { items: WallabagEntry[] };
}

export interface TokenSet {
	accessToken: string;
	refreshToken: string;
	expiresAt: number; // epoch ms
}

/** Minimal HTTP abstraction so the core can be tested without Obsidian (plugin passes requestUrl). */
export interface HttpRequest {
	url: string;
	method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
	headers?: Record<string, string>;
	body?: string;
	contentType?: string;
}
export interface HttpResponse {
	status: number;
	json: unknown;
	arrayBuffer?: ArrayBuffer; // raw body, for binary downloads (PDF export)
}
export type HttpFn = (req: HttpRequest) => Promise<HttpResponse>;
