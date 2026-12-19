// Minimal service worker so browsers offer "Install app". It does not cache,
// so the installed app always loads the newest version of the site.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => { /* network only */ });
