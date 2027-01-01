// Create an API client in the LOCAL test Wallabag (127.0.0.1:8090, default test login) via its web UI; prints id/secret.
import { chromium } from '/home/dev/agent/actor-site-audit/node_modules/playwright/index.mjs';
const b = await chromium.launch(); const p = await b.newPage(); const U = 'http://127.0.0.1:8090';
await p.goto(U + '/login'); await p.fill('#username', 'wallabag'); await p.fill('#password', 'wallabag');
await Promise.all([p.waitForNavigation(), p.click('button[type=submit]')]);
await p.goto(U + '/developer/client/create');
await p.fill('input[name="client[name]"]', 'obsidian-test');
await Promise.all([p.waitForNavigation(), p.click('#client_save')]);
const txt = await p.innerText('body');
const id = (txt.match(/Client ID[:\s]+(\S+)/i) || [])[1], sec = (txt.match(/Client secret[:\s]+(\S+)/i) || [])[1];
console.log(JSON.stringify({ id, sec, ok: !!(id && sec) }));
await b.close();
