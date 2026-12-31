#!/usr/bin/env node

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

let Client;
let StdioClientTransport;
try {
  ({ Client } = await import('@modelcontextprotocol/sdk/client/index.js'));
  ({ StdioClientTransport } =
    await import('@modelcontextprotocol/sdk/client/stdio.js'));
} catch {
  const packageSdkClient = path.resolve(
    process.cwd(),
    'packages/zibll-docs-mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js',
  );
  const packageSdkStdio = path.resolve(
    process.cwd(),
    'packages/zibll-docs-mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js',
  );
  ({ Client } = await import(pathToFileURL(packageSdkClient).href));
  ({ StdioClientTransport } = await import(
    pathToFileURL(packageSdkStdio).href
  ));
}

const root = process.cwd();
const command = process.execPath;
const server = path.join(
  root,
  'packages/zibll-docs-mcp/bin/zibll-docs-mcp.mjs',
);
const transport = new StdioClientTransport({
  command,
  args: [server],
  cwd: root,
  stderr: 'pipe',
});
const client = new Client({ name: 'zibll-docs-check', version: '0.1.0' });

await client.connect(transport);
const tools = await client.listTools();
const names = new Set(tools.tools.map((tool) => tool.name));
for (const name of [
  'list_docs',
  'read_doc',
  'search_docs',
  'read_docs_bundle',
  'doc_outline',
  'find_code_examples',
  'list_source_files',
  'read_source_file',
  'search_source',
  'analyze_plugin',
  'validate_plugin',
  'plugin_context',
  'rea_handoff',
]) {
  assert(names.has(name), `missing MCP tool: ${name}`);
}

const search = await client.callTool({
  name: 'search_docs',
  arguments: { query: 'Codestar', limit: 2 },
});
const searchText = JSON.stringify(search);
assert.match(searchText, /Codestar|codestar/);

const page = await client.callTool({
  name: 'read_doc',
  arguments: { slug: 'codestar-framework' },
});
assert.match(JSON.stringify(page), /Codestar Framework/);

await client.close();

const fixture = await mkdtemp(path.join(os.tmpdir(), 'zibll-mcp-'));
const pluginDirectory = path.join(fixture, 'sample-plugin');
await mkdir(pluginDirectory, { recursive: true });
await writeFile(
  path.join(pluginDirectory, 'index.php'),
  `<?php\n/**\n * Plugin Name: Sample Zibll Plugin\n * Version: 1.0.0\n * Requires at least: 5.0\n * Requires PHP: 7.4\n * Text Domain: sample-zibll-plugin\n */\nif (!defined('ABSPATH')) { exit; }\nadd_action('zib_require_end', 'sample_zibll_plugin_boot');\nfunction sample_zibll_plugin_boot() {}\n`,
);
const fixtureTransport = new StdioClientTransport({
  command,
  args: [server, '--source-dir', fixture],
  cwd: root,
  stderr: 'pipe',
});
const fixtureClient = new Client({
  name: 'zibll-docs-fixture-check',
  version: '0.1.0',
});
try {
  await fixtureClient.connect(fixtureTransport);
  const validation = await fixtureClient.callTool({
    name: 'validate_plugin',
    arguments: { path: 'sample-plugin' },
  });
  assert.match(JSON.stringify(validation), /status.*pass/);
  assert.doesNotMatch(JSON.stringify(validation), /"analysis"/);
  const detailedValidation = await fixtureClient.callTool({
    name: 'validate_plugin',
    arguments: { path: 'sample-plugin', include_analysis: true },
  });
  assert.match(JSON.stringify(detailedValidation), /sample-zibll-plugin/);
  const search = await fixtureClient.callTool({
    name: 'search_source',
    arguments: { query: 'zib_require_end', path: 'sample-plugin/index.php' },
  });
  assert.match(JSON.stringify(search), /index\.php:10/);
} finally {
  await fixtureClient.close().catch(() => undefined);
  await rm(fixture, { recursive: true, force: true });
}

console.log(`[zibll-docs] MCP check passed (${names.size} tools)`);
