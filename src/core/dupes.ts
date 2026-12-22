// Find notes that belong to the same article (left behind by syncs that were interrupted before version 0.6.2 / 0.2.1).

export interface NoteInfo {
	path: string;
	id: string; // the article id from the note's properties
	mtime: number;
}

export interface DuplicateGroup {
	id: string;
	keep: NoteInfo; // the note the plugin tracks, else the oldest
	copies: NoteInfo[];
}

/** Group notes by article id. Keeps the tracked note (synced[id].path); if none is tracked, the oldest one. */
export function findDuplicates(notes: NoteInfo[], tracked: Record<string, { path: string }>): DuplicateGroup[] {
	const by = new Map<string, NoteInfo[]>();
	for (const n of notes) {
		if (!n.id) continue;
		const list = by.get(n.id) ?? [];
		list.push(n);
		by.set(n.id, list);
	}
	const out: DuplicateGroup[] = [];
	for (const [id, list] of by) {
		if (list.length < 2) continue;
		const sorted = [...list].sort((a, b) => a.mtime - b.mtime || a.path.localeCompare(b.path));
		const keep = sorted.find((n) => n.path === tracked[id]?.path) ?? sorted[0];
		if (!keep) continue;
		out.push({ id, keep, copies: sorted.filter((n) => n !== keep) });
	}
	return out.sort((a, b) => a.keep.path.localeCompare(b.keep.path));
}
