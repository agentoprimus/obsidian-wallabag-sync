// End-to-end: real Obsidian (started separately with --remote-debugging-port=9229 on the registered test vault),
// connect over CDP, enable the plugin, run the sync command, report the notes it wrote.
import { chromium } from '/home/dev/agent/actor-site-audit/node_modules/playwright/index.mjs';
const b = await chromium.connectOverCDP('http://127.0.0.1:9229');
let win = null;
for (let i = 0; i < 40 && !win; i++) {
  for (const ctx of b.contexts()) for (const p of ctx.pages()) {
    if (await p.evaluate(() => !!(window.app && window.app.vault && window.app.workspace?.layoutReady)).catch(() => false)) win = p;
  }
  if (!win) await new Promise(r => setTimeout(r, 1000));
}
if (!win) { console.log('no vault window'); process.exit(1); }
const res = await win.evaluate(async () => {
  const a = window.app;
  await a.plugins.setEnable(true);
  await a.plugins.enablePlugin('wallabag-sync');
  const loaded = !!a.plugins.plugins['wallabag-sync'];
  a.commands.executeCommandById('wallabag-sync:sync');
  await new Promise(r => setTimeout(r, 8000));
  const md = a.vault.getMarkdownFiles();
  const lotr = md.find(f => f.path.includes('Lord'));
  return { vault: a.vault.getName(), loaded, files: md.map(f => f.path).sort(),
    fm: lotr ? a.metadataCache.getFileCache(lotr)?.frontmatter : null,
    head: lotr ? (await a.vault.read(lotr)).slice(0, 700) : '' };
});
console.log(JSON.stringify(res, null, 1));
await b.close();
