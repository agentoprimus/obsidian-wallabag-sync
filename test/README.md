Local test Wallabag: `podman run -d --name wallabag -p 127.0.0.1:8090:80 -e SYMFONY__ENV__DOMAIN_NAME=http://127.0.0.1:8090 docker.io/wallabag/wallabag:latest`
(rootless podman: does not touch the host firewall; Docker would). Login wallabag/wallabag (test only).
API client: `node make-client.mjs` (the CLI create-client command is broken in this image). Put the printed id/secret in WB_* environment variables.
Fixtures 12-04: entry 1 title with colon/quotes/question mark, tags "Reading List","Fantasy" (Wallabag lowercases labels), 2 authors, archived; entry 2 starred + 1 annotation; entry 3 title with slash/hash/brackets.
