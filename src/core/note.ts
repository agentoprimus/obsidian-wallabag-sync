// Turn a Wallabag entry into template variables, a file name and the note text.
import type { WallabagAnnotation, WallabagEntry } from './types';
import { isoDate, renderTemplate, sanitizeFileName, yamlList, yamlString } from './text';

export type HtmlToMarkdown = (html: string) => string;

export const DEFAULT_NOTE_TEMPLATE = `---
title: {{title_yaml}}
url: {{url_yaml}}
wallabag_url: {{wallabag_link_yaml}}
authors: {{authors_yaml}}
tags: {{tags_yaml}}
saved: {{created_date}}
published: {{published_date}}
reading_time: {{reading_time}}
wallabag_id: {{id}}
---
# {{title}}

[Original]({{url}}) · [Wallabag]({{wallabag_link}})

{{annotations}}

{{content}}
`;

export const DEFAULT_FILENAME_TEMPLATE = '{{title}}';

export function annotationsMarkdown(list: WallabagAnnotation[]): string {
	return list
		.map((a) => {
			const quote = (a.quote || '').trim().split('\n').map((l) => '> ' + l).join('\n');
			return a.text ? `${quote}\n\n${a.text.trim()}` : quote;
		})
		.join('\n\n');
}

const bool = (v: number | boolean) => v === true || v === 1;

export function entryVariables(
	e: WallabagEntry,
	serverUrl: string,
	htmlToMd: HtmlToMarkdown,
	tagPrefix = ''
): Record<string, string> {
	const authors = (e.published_by ?? []).filter(Boolean);
	const tags = (e.tags ?? []).map((t) => tagPrefix + t.label.trim().replace(/\s+/g, '-'));
	const wallabagLink = `${serverUrl}/view/${e.id}`;
	return {
		id: String(e.id),
		title: e.title || 'Untitled',
		title_yaml: yamlString(e.title || 'Untitled'),
		url: e.url || e.given_url || '',
		url_yaml: yamlString(e.url || e.given_url || ''),
		wallabag_link: wallabagLink,
		wallabag_link_yaml: yamlString(wallabagLink),
		domain: e.domain_name ?? '',
		authors: authors.join(', '),
		authors_yaml: yamlList(authors),
		authors_links: authors.map((a) => `[[${a}]]`).join(', '),
		tags: tags.map((t) => '#' + t).join(' '),
		tags_yaml: yamlList(tags),
		tag_labels: (e.tags ?? []).map((t) => t.label).join(', '),
		created_at: e.created_at ?? '',
		created_date: isoDate(e.created_at),
		created_year: isoDate(e.created_at).slice(0, 4),
		created_month: isoDate(e.created_at).slice(0, 7),
		status: bool(e.is_archived) ? 'archived' : 'unread',
		first_tag: (e.tags ?? [])[0]?.label ?? '',
		updated_at: e.updated_at ?? '',
		published_date: isoDate(e.published_at),
		archived_date: isoDate(e.archived_at),
		reading_time: String(e.reading_time ?? ''),
		is_archived: bool(e.is_archived) ? 'true' : 'false',
		is_starred: bool(e.is_starred) ? 'true' : 'false',
		language: e.language ?? '',
		preview_picture: e.preview_picture ?? '',
		annotations: annotationsMarkdown(e.annotations ?? []),
		content: e.content ? htmlToMd(e.content).trim() : '',
		content_html: e.content ?? '', // fork option 'Convert HTML to markdown: off'
		synced_date: new Date().toISOString().slice(0, 10),
	};
}

export function noteFileName(vars: Record<string, string>, fileNameTemplate: string): string {
	return sanitizeFileName(renderTemplate(fileNameTemplate || DEFAULT_FILENAME_TEMPLATE, vars)) + '.md';
}

export function noteText(vars: Record<string, string>, noteTemplate: string): string {
	// Collapse the gaps empty variables leave behind, but not blank lines inside code blocks.
	return renderTemplate(noteTemplate || DEFAULT_NOTE_TEMPLATE, vars)
		.split(/(^(?:```|~~~)[^\n]*\n[\s\S]*?^(?:```|~~~)[ \t]*$)/m)
		.map((part, i) => (i % 2 ? part : part.replace(/\n{3,}/g, '\n\n')))
		.join('');
}
