# Aluplast - legacy site (static mirror)

Static mirror of aluplast.com.ar served by nginx.

- `public/`: site files.
- `nginx.conf`: clean URLs (`/foo` -> `foo.html` or `foo/index.html`), gzip, caching.
- `Dockerfile`: image used by Coolify (Dockerfile build pack, port 80).

Local test: `docker build -t sitioviejo . && docker run --rm -p 8080:80 sitioviejo`
