# Hologram Apps

Self-contained, content-addressed holospace applications. Each app is a portable κ-package:
pin it anywhere and it boots — by a single `did:holo` address — inside the **Hologram OS** desktop
holospace frame (`holospace.html`) in any browser. The OS supplies the frame + the shared runtime;
each app brings only its own package.

- `apps/<id>/` — one holospace each (`holospace.json` manifest + `holospace.lock.json` closure + entry).
- `apps/index.jsonld` — the content-addressed app catalog (DCAT).

Every app conforms to the same holospace template declared in Hologram OS.
