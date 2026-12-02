// Stands in for the PDF reader in every integration test file that does not read a PDF.
// See the `integration` project in worker/vitest.config.ts.
throw new Error("unpdf is only available in the integration-pdf project");
