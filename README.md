# Netlify Google Drive PDF → HTML

This project migrates the supplied AWS Lambda PDF-to-HTML function to a Netlify JavaScript Function.

## Behaviour

1. Resolve the existing Bitly shared Google Drive folder URL.
2. List PDFs from the embedded folder view.
3. Select the last filename in case-insensitive alphabetical order.
4. Download the selected PDF and calculate its SHA-256 hash.
5. Read the persistent `pdf-html-cache` Netlify Blobs record.
6. If both the Drive file ID and PDF hash match, return the previously generated HTML without parsing the PDF.
7. If the file is new or its contents changed, extract text, generate HTML, and replace the cached record.

The cache is stored as one JSON object (`latest.json`) in the site-wide Netlify Blobs store. It survives deployments and separate function invocations. The downloaded PDF itself is not retained; only its SHA-256 fingerprint and generated HTML are stored.

## Deploy

1. Create a GitHub repository and upload the contents of this folder (not the enclosing folder).
2. In Netlify, choose **Add new project → Import an existing project** and select the repository.
3. Use the default build settings from `netlify.toml`. No environment variables or Google API credentials are required for this public shared-folder approach.
4. Deploy. Netlify provisions Blobs access automatically for Functions.
5. Open the site's root URL. It redirects to the `generate` function and displays the generated HTML.

## Run locally

Requires Node.js 22 or later.

```bash
npm install
npx netlify dev
```

Local Blobs emulation is managed by Netlify CLI. For a production deployment, the site-wide store is persistent across deploys. Be aware that local development and Deploy Previews can use different data contexts depending on the CLI and site configuration.

## Cache behaviour

The function must download the current PDF to compute its SHA-256 hash on each request. This ensures that a changed PDF is detected even if its filename and Google Drive file ID remain unchanged. When unchanged, PDF text extraction and HTML generation are skipped.

The HTTP response includes `X-PDF-Cache: HIT` when cached HTML is reused and `X-PDF-Cache: MISS` when HTML is regenerated.

## Notes

- Netlify Functions do not provide a persistent writable local filesystem. Netlify Blobs is used for durable output storage.
- The existing page layout, font controls, dark/light toggle, and floating page navigation are retained.
- PDF.js text extraction may differ slightly from `pypdf` in whitespace and text ordering for some PDFs. Test the rendered result against your current Lambda output.
- The Google Drive folder must remain accessible through its shared link.


## PDF.js Node compatibility

The function installs `DOMMatrix`, `ImageData`, and `Path2D` from
`@napi-rs/canvas` before dynamically importing PDF.js. This is required because
Netlify's Node.js runtime does not provide browser canvas globals such as
`DOMMatrix` by default. Keep the dynamic PDF.js import after the polyfill setup;
changing it back to a static import can reintroduce the startup crash.


### PDF.js worker packaging note

`pdfjs-dist` is configured as an external Node module so Netlify includes its
`legacy/build/pdf.worker.mjs` file. The function resolves that worker from the
installed package and sets `GlobalWorkerOptions.workerSrc` explicitly. Keep
`pdfjs-dist` in `external_node_modules` unless you change the worker packaging.


### PDF.js worker packaging fix

The function explicitly sets `GlobalWorkerOptions.workerSrc` to the matching
`pdf.worker.mjs` file. Netlify may otherwise omit that dynamically imported
worker when packaging an external dependency. `netlify.toml` therefore uses
`included_files` to include the complete `pdfjs-dist/legacy/build` directory,
including the worker and its adjacent runtime assets. Keep the dependency
externalized and do not remove this `included_files` setting.
