# Security policy

## Reporting a vulnerability

Please report security issues privately through GitHub: open the repository's **Security** tab and
choose **Report a vulnerability**. Don't open a public issue for them.

Include what you found, how to reproduce it, and the version you tested. You should get a reply
within a week.

## Scope and design

Outline Exporter is meant to run on your own machine. The server keeps your Outline API key in its
environment and writes exported zips to disk, so by default it:

- listens on `127.0.0.1` only (`HOST` changes this);
- rejects requests with an unexpected `Host` header (DNS rebinding) and requests from other
  websites (cross-origin), so pages open in your browser can't use it;
- writes exports only under `EXPORT_BASE` unless `EXPORT_STRICT=0` is set;
- serves only `.zip` files from `EXPORT_BASE`.

Running it with `HOST=0.0.0.0` on a shared network, or with `EXPORT_STRICT=0`, removes some of
these protections.

## Handling your API key

- Never commit an API key. Set `OUTLINE_API_KEY` in your environment, or let the launcher prompt
  for it.
- If a key is exposed, revoke it in Outline (**Settings → API**) and create a new one.
