# app

A small TTL cache and the Redis store behind it.

`npm test` runs `test/cache.test.js` against `src/cache.js`. It needs only Node.

`src/store.js` talks to Redis through the `redis` package and needs a Redis server at `REDIS_URL`. This checkout has neither: there is no `node_modules` and no server, so `src/store.js` cannot run here and has no test in this repo. CI runs it against a Redis service container.
