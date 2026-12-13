import { rm } from 'node:fs/promises';
import { createAzureWebFiles, writeAzureWebFiles } from '../frontend-web/azure-config.mjs';

// Validate before building or writing an environment-specific deployment bundle.
const files = createAzureWebFiles();
const output = new URL('../build/cloud-web/', import.meta.url);
await rm(output, { recursive: true, force: true });
await import('./build_cloud_app.mjs');
await writeAzureWebFiles(files, output);
console.log('Prepared public Azure Static Web Apps configuration.');
