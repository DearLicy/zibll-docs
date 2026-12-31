import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  McpServer,
  ResourceTemplate,
} from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const PACKAGE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const DATA_FILE = path.join(PACKAGE_ROOT, 'data', 'docs.json');
const REPOSITORY_DOCS = path.resolve(PACKAGE_ROOT, '../../content/docs');
const RESOURCE_PREFIX = 'zibll-docs://docs/';
const DEFAULT_SITE_URL = 'https://dearlicy.github.io/zibll-docs';
const MAX_SOURCE_FILE_BYTES = 256 * 1024;
const MAX_SOURCE_RESULTS = 5000;
const MAX_ANALYSIS_FILES = 400;
const SOURCE_TEXT_EXTENSIONS = new Set([
  '.css',
  '.html',
  '.js',
  '.json',
  '.md',
  '.mdx',
  '.php',
  '.txt',
  '.xml',
]);
const REA_ARTIFACT_EXTENSIONS = new Set([
  '.apk',
  '.asar',
  '.appx',
  '.bin',
  '.com',
  '.dmg',
  '.dll',
  '.dylib',
  '.elf',
  '.exe',
  '.ipa',
  '.jar',
  '.phar',
  '.so',
  '.wasm',
  '.msix',
  '.zip',
]);
const IGNORED_SOURCE_PARTS = new Set([
  '.git',
  '.next',
  'node_modules',
  'vendor',
  'cache',
  '逆向缓存',
]);
const SENSITIVE_SOURCE_NAMES = new Set([
  '.env',
  '.env.local',
  'wp-config.php',
  'id_rsa',
  'credentials.json',
]);

function normalizeSlug(value = '') {
  try {
    const decoded = decodeURIComponent(String(value));
    const withoutPrefix = decoded.replace(/^\/?docs\/?/, '');
    return withoutPrefix.replace(/^\/+|\/+$/g, '') || '';
  } catch {
    return undefined;
  }
}

function sourceSlug(doc) {
  return doc.slug || 'index';
}

function documentUrl(doc) {
  return doc.url || `${DEFAULT_SITE_URL}/docs${doc.slug ? `/${doc.slug}` : ''}`;
}

function termsFor(query) {
  const normalized = query.toLocaleLowerCase('zh-CN').trim();
  const words = normalized.split(/\s+/).filter(Boolean);
  if (words.length > 1) return [...new Set([normalized, ...words])];
  if (normalized.length <= 2) return [normalized];
  const bigrams = Array.from({ length: normalized.length - 1 }, (_, index) =>
    normalized.slice(index, index + 2),
  );
  return [...new Set([normalized, ...bigrams])];
}

function rankDocuments(docs, query, limit) {
  const terms = termsFor(query);
  return docs
    .map((doc) => {
      const haystack =
        `${doc.title}\n${doc.description}\n${doc.markdown}`.toLocaleLowerCase(
          'zh-CN',
        );
      const score = terms.reduce((total, term) => {
        if (!term) return total;
        const matches = haystack.split(term).length - 1;
        return total + Math.min(matches, 6);
      }, 0);
      return { doc, score };
    })
    .filter(({ score }) => score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        sourceSlug(a.doc).localeCompare(sourceSlug(b.doc), 'zh-CN'),
    )
    .slice(0, limit);
}

function excerpt(text, query, maxLength = 320) {
  const clean = text.replace(/\s+/g, ' ').trim();
  const index = clean
    .toLocaleLowerCase('zh-CN')
    .indexOf(query.toLocaleLowerCase('zh-CN'));
  if (index < 0) return clean.slice(0, maxLength);
  return clean
    .slice(Math.max(0, index - 100), index + query.length + 180)
    .trim();
}

function markdownOutline(text) {
  return Array.from(text.matchAll(/^(#{1,6})\s+(.+)$/gm)).map((match) => {
    const title = match[2].replace(/\s+#*$/, '').trim();
    return `${'  '.repeat(Math.max(0, match[1].length - 1))}- ${title}`;
  });
}

function codeBlocks(text) {
  return Array.from(text.matchAll(/```([^\n`]*)\n([\s\S]*?)```/g)).map(
    (match) => ({
      language: match[1].trim().split(/\s+/)[0] || 'text',
      code: match[2].trim(),
    }),
  );
}

async function walkMarkdown(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) return walkMarkdown(fullPath);
      return entry.isFile() && entry.name.endsWith('.mdx') ? [fullPath] : [];
    }),
  );
  return nested.flat();
}

function parseFrontmatter(raw) {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  const data = {};
  if (!match) return { data, body: raw.trim() };
  for (const line of match[1].split(/\r?\n/)) {
    const pair = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (pair) data[pair[1]] = pair[2].replace(/^['"]|['"]$/g, '').trim();
  }
  return { data, body: raw.slice(match[0].length).trim() };
}

function fileSlug(file, docsRoot) {
  const relative = path
    .relative(docsRoot, file)
    .replaceAll('\\', '/')
    .replace(/\.mdx$/, '');
  if (relative === 'index') return '';
  return relative.endsWith('/index')
    ? relative.slice(0, -'/index'.length)
    : relative;
}

async function loadDocsFromSource() {
  const sourceStat = await fs.stat(REPOSITORY_DOCS).catch(() => undefined);
  if (!sourceStat?.isDirectory()) {
    throw new Error(
      'MCP documentation data is missing. Run `npm run mcp:prepare` in the repository before starting the server.',
    );
  }
  const files = await walkMarkdown(REPOSITORY_DOCS);
  const docs = await Promise.all(
    files.map(async (file) => {
      const raw = await fs.readFile(file, 'utf8');
      const { data, body } = parseFrontmatter(raw);
      const slug = fileSlug(file, REPOSITORY_DOCS);
      const title = data.title || slug.split('/').at(-1) || '使用指南';
      const description = data.description || '子比主题开发文档。';
      const url = `${SITE_URL}/docs${slug ? `/${slug}` : ''}`;
      return {
        slug,
        title,
        description,
        url,
        sourcePath: path.relative(process.cwd(), file).replaceAll('\\', '/'),
        markdown: `# ${title}\n\n> ${description}\n\nSource: ${url}\n\n${body}`,
      };
    }),
  );
  return docs.sort((a, b) => a.url.localeCompare(b.url, 'zh-CN'));
}

async function loadDocs() {
  try {
    const value = JSON.parse(await fs.readFile(DATA_FILE, 'utf8'));
    if (
      Array.isArray(value.docs) &&
      value.docs.length > 0 &&
      value.docs.every(
        (doc) =>
          typeof doc?.slug === 'string' &&
          typeof doc?.title === 'string' &&
          typeof doc?.markdown === 'string' &&
          !doc.markdown.includes('/docs/installation'),
      )
    ) {
      return value.docs;
    }
  } catch {
    // Source checkout before the static build: read the Markdown tree directly.
  }
  return loadDocsFromSource();
}

function parseSourceDir(args) {
  const index = args.indexOf('--source-dir');
  if (index < 0 || !args[index + 1]) return undefined;
  return path.resolve(args[index + 1]);
}

function isIgnoredSourcePath(relativePath) {
  const parts = relativePath.split(path.sep);
  return (
    parts.some((part) => IGNORED_SOURCE_PARTS.has(part)) ||
    SENSITIVE_SOURCE_NAMES.has(parts.at(-1)) ||
    parts.at(-1)?.startsWith('.env')
  );
}

function ensureInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (!relative.startsWith('..') && !path.isAbsolute(relative))
  );
}

async function sourceFiles(sourceRoot) {
  if (!sourceRoot) return [];
  const result = [];
  async function walk(directory) {
    if (result.length >= MAX_SOURCE_RESULTS) return;
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (result.length >= MAX_SOURCE_RESULTS) break;
      const fullPath = path.join(directory, entry.name);
      const relative = path.relative(sourceRoot, fullPath);
      if (isIgnoredSourcePath(relative)) continue;
      if (entry.isDirectory()) await walk(fullPath);
      else if (entry.isFile()) {
        const stat = await fs.stat(fullPath);
        if (stat.size <= MAX_SOURCE_FILE_BYTES)
          result.push(relative.replaceAll('\\', '/'));
      }
    }
  }
  await walk(sourceRoot);
  return result.sort((a, b) => a.localeCompare(b, 'zh-CN'));
}

async function resolveSourceFile(sourceRoot, relativePath) {
  if (!sourceRoot || !relativePath || path.isAbsolute(relativePath))
    return undefined;
  const candidate = path.resolve(sourceRoot, relativePath);
  if (!ensureInside(sourceRoot, candidate)) return undefined;
  const relative = path.relative(sourceRoot, candidate);
  if (isIgnoredSourcePath(relative)) return undefined;
  const stat = await fs.stat(candidate).catch(() => undefined);
  if (!stat?.isFile() || stat.size > MAX_SOURCE_FILE_BYTES) return undefined;
  return candidate;
}

async function resolveSourceDirectory(sourceRoot, relativePath) {
  if (!sourceRoot || !relativePath || path.isAbsolute(relativePath)) {
    return undefined;
  }
  const candidate = path.resolve(sourceRoot, relativePath);
  if (!ensureInside(sourceRoot, candidate)) return undefined;
  const stat = await fs.stat(candidate).catch(() => undefined);
  if (stat?.isDirectory()) return candidate;
  if (stat?.isFile()) return path.dirname(candidate);
  return undefined;
}

async function collectSourceFiles(root, sourceRoot, options = {}) {
  const extensions = options.extensions || SOURCE_TEXT_EXTENSIONS;
  const maxFiles = options.maxFiles || MAX_ANALYSIS_FILES;
  const maxBytes = options.maxBytes ?? MAX_SOURCE_FILE_BYTES;
  const result = [];

  async function walk(directory) {
    if (result.length >= maxFiles) return;
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (result.length >= maxFiles) break;
      const fullPath = path.join(directory, entry.name);
      const relative = path.relative(sourceRoot, fullPath);
      if (isIgnoredSourcePath(relative)) continue;
      if (entry.isDirectory()) {
        await walk(fullPath);
        continue;
      }
      if (
        !entry.isFile() ||
        !extensions.has(path.extname(entry.name).toLowerCase())
      ) {
        continue;
      }
      const stat = await fs.stat(fullPath);
      if (stat.size > maxBytes) continue;
      result.push({
        absolutePath: fullPath,
        relativePath: relative.replaceAll('\\', '/'),
        size: stat.size,
      });
    }
  }

  await walk(root);
  return result.sort((a, b) =>
    a.relativePath.localeCompare(b.relativePath, 'zh-CN'),
  );
}

function lineMatches(text, pattern, limit = 20) {
  const regex = new RegExp(pattern.source, pattern.flags.replace('g', ''));
  const lines = text.split(/\r?\n/);
  const matches = [];
  for (
    let index = 0;
    index < lines.length && matches.length < limit;
    index += 1
  ) {
    if (regex.test(lines[index])) {
      matches.push({
        line: index + 1,
        text: lines[index].trim().slice(0, 240),
      });
    }
    regex.lastIndex = 0;
  }
  return matches;
}

function captureValues(text, pattern, limit = 200) {
  const regex = new RegExp(
    pattern.source,
    pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`,
  );
  const values = [];
  for (const match of text.matchAll(regex)) {
    const value = (match[1] ?? match[0])?.trim();
    if (value && !values.includes(value)) values.push(value);
    if (values.length >= limit) break;
  }
  return values;
}

function firstEvidence(records, pattern) {
  for (const record of records) {
    const match = lineMatches(record.text, pattern, 1)[0];
    if (match) return { file: record.relativePath, ...match };
  }
  return undefined;
}

function pluginHeader(text) {
  const headerText = text.slice(0, 8192);
  if (!/Plugin Name:\s*/i.test(headerText)) return undefined;
  const fields = [
    ['name', /Plugin Name:\s*(.+)/i],
    ['version', /Version:\s*(.+)/i],
    ['requiresAtLeast', /Requires at least:\s*(.+)/i],
    ['requiresPhp', /Requires PHP:\s*(.+)/i],
    ['textDomain', /Text Domain:\s*(.+)/i],
    ['requiresPlugins', /Requires Plugins:\s*(.+)/i],
  ];
  const header = {};
  for (const [key, pattern] of fields) {
    const match = text.match(pattern);
    if (match) header[key] = match[1].trim();
  }
  return Object.keys(header).length ? header : undefined;
}

async function analyzePluginSource(sourceRoot, relativePath) {
  const directory = await resolveSourceDirectory(sourceRoot, relativePath);
  if (!directory) return undefined;
  const files = await collectSourceFiles(directory, sourceRoot, {
    extensions: new Set(['.php']),
  });
  const artifacts = await collectSourceFiles(directory, sourceRoot, {
    extensions: REA_ARTIFACT_EXTENSIONS,
    maxFiles: 100,
    maxBytes: Number.MAX_SAFE_INTEGER,
  });
  const records = await Promise.all(
    files.map(async (file) => ({
      ...file,
      text: await fs.readFile(file.absolutePath, 'utf8'),
    })),
  );
  const headers = records.flatMap((record) => {
    const header = pluginHeader(record.text);
    return header ? [{ file: record.relativePath, header }] : [];
  });
  const allText = records.map((record) => record.text).join('\n');
  const directoryPath =
    path.relative(sourceRoot, directory).replaceAll('\\', '/') || '.';
  const ajaxActions = captureValues(
    allText,
    /wp_ajax_(?:nopriv_)?([A-Za-z0-9_]+)/g,
  );
  const ajaxNoprivActions = captureValues(
    allText,
    /wp_ajax_nopriv_([A-Za-z0-9_]+)/g,
  );
  const actions = captureValues(allText, /add_action\s*\(\s*['"]([^'"]+)/g);
  const filters = captureValues(allText, /add_filter\s*\(\s*['"]([^'"]+)/g);
  const options = captureValues(
    allText,
    /(?:get_option|update_option|add_option|delete_option)\s*\(\s*['"]([^'"]+)/g,
  );
  const externalUrls = captureValues(allText, /https?:\/\/[^'"\s)]+/g, 100);
  const themeSignals = captureValues(
    allText,
    /\b(_pz|_spz|zib_[A-Za-z0-9_]+|zibpay_[A-Za-z0-9_]+|zib_require_end|CSF::[A-Za-z0-9_]+)/g,
  );
  const firstHeaderRecord = headers[0]
    ? records.find((record) => record.relativePath === headers[0].file)
    : undefined;

  return {
    path: directoryPath,
    files: files.length,
    truncated: files.length >= MAX_ANALYSIS_FILES,
    phpFiles: files.map((file) => file.relativePath),
    entryFiles: headers.map((entry) => entry.file),
    headers,
    signals: {
      actions,
      filters,
      ajaxActions,
      ajaxNoprivActions,
      options,
      externalUrls,
      themeSignals,
      scheduledEvents: captureValues(
        allText,
        /wp_schedule_(?:event|single_event)|wp_next_scheduled/g,
      ),
      database:
        lineMatches(allText, /\$wpdb|dbDelta\s*\(|CREATE\s+TABLE/i, 20).length >
        0,
      preparedQueries:
        lineMatches(allText, /\$wpdb\s*->\s*prepare\s*\(|dbDelta\s*\(/i, 20)
          .length > 0,
      directRequestReads:
        lineMatches(allText, /\$_(?:GET|POST|REQUEST|COOKIE)\b/, 20).length > 0,
      output:
        lineMatches(
          allText,
          /\becho\b|\bprint\b|wp_send_json|zib_send_json/,
          20,
        ).length > 0,
      nonce:
        lineMatches(
          allText,
          /check_ajax_referer|wp_verify_nonce|wp_create_nonce|zib_ajax_verify_nonce/,
          20,
        ).length > 0,
      capability:
        lineMatches(allText, /current_user_can|user_can\s*\(/, 20).length > 0,
      sanitization:
        lineMatches(
          allText,
          /sanitize_|absint\s*\(|wp_unslash|map_deep|rest_sanitize_value/,
          20,
        ).length > 0,
      escaping:
        lineMatches(allText, /esc_[a-z_]+\s*\(|wp_kses|wp_safe_redirect/, 20)
          .length > 0,
      activationHooks:
        lineMatches(
          allText,
          /register_(?:activation|deactivation|uninstall)_hook/,
          20,
        ).length > 0,
      clearsScheduledHooks:
        lineMatches(allText, /wp_clear_scheduled_hook|wp_unschedule_event/, 20)
          .length > 0,
      directAccessGuard:
        lineMatches(allText, /defined\s*\(\s*['"]ABSPATH['"]\s*\)/i, 20)
          .length > 0,
      entryDirectAccessGuard: firstHeaderRecord
        ? lineMatches(
            firstHeaderRecord.text,
            /defined\s*\(\s*['"]ABSPATH['"]\s*\)/i,
            5,
          ).length > 0
        : false,
      dangerousCalls: lineMatches(
        allText,
        /\beval\s*\(|base64_decode\s*\(|sanitize\s*=>\s*false/i,
        20,
      ),
    },
    evidence: {
      header: headers[0],
      ajax: firstEvidence(records, /wp_ajax_/),
      themeDependency: firstEvidence(
        records,
        /_pz|_spz|zib_require_end|zibpay_|CSF::/,
      ),
      directRequest: firstEvidence(records, /\$_(?:GET|POST|REQUEST|COOKIE)\b/),
      database: firstEvidence(records, /\$wpdb|dbDelta\s*\(|CREATE\s+TABLE/i),
      output: firstEvidence(records, /\becho\b|\bprint\b/),
    },
    reaHandoff: artifacts.map((artifact) => ({
      path: artifact.relativePath,
      absolutePath: artifact.absolutePath,
      type: path.extname(artifact.relativePath).slice(1).toLowerCase(),
      suggestedTool: (() => {
        const extension = path
          .extname(artifact.relativePath)
          .slice(1)
          .toLowerCase();
        if (
          ['zip', 'phar', 'jar', 'asar', 'dmg', 'ipa', 'appx', 'msix'].includes(
            extension,
          )
        )
          return 'inspect_artifact';
        if (extension === 'wasm') return 'inspect_wasm_artifact';
        if (extension === 'apk') return 'inspect_android_package';
        return 'binary_overview';
      })(),
    })),
  };
}

function validatePluginAnalysis(analysis) {
  const findings = [];
  const add = (severity, rule, message, evidence) => {
    findings.push({
      severity,
      rule,
      message,
      ...(evidence ? { evidence } : {}),
    });
  };
  const headerEntry = analysis.headers[0];
  if (!headerEntry) {
    add(
      'error',
      'plugin-header',
      '未找到 WordPress 插件头信息，无法稳定识别入口文件。',
    );
  } else {
    if (!headerEntry.header.requiresPhp) {
      add(
        'warning',
        'requires-php',
        '插件头缺少 Requires PHP，建议声明最低 PHP 版本。',
        headerEntry,
      );
    }
    if (!headerEntry.header.requiresAtLeast) {
      add(
        'warning',
        'requires-wordpress',
        '插件头缺少 Requires at least，建议声明最低 WordPress 版本。',
        headerEntry,
      );
    }
    if (!headerEntry.header.textDomain) {
      add(
        'warning',
        'text-domain',
        '插件头缺少 Text Domain，翻译加载和命名检查无法完整进行。',
        headerEntry,
      );
    }
  }
  if (headerEntry && !analysis.signals.entryDirectAccessGuard) {
    add(
      'warning',
      'direct-access',
      '插件入口文件未检测到 ABSPATH 防直访保护，请确认入口不会被直接访问。',
      headerEntry,
    );
  }
  if (
    analysis.signals.themeSignals.length > 0 &&
    !analysis.signals.actions.includes('zib_require_end')
  ) {
    add(
      'warning',
      'zibll-loading',
      '检测到子比主题依赖，但未发现挂接 zib_require_end 的动作。',
      analysis.evidence.themeDependency,
    );
  }
  if (analysis.signals.ajaxActions.length > 0 && !analysis.signals.nonce) {
    add(
      'warning',
      'ajax-nonce',
      '检测到 Ajax action，但未发现常见 nonce 校验函数，请人工确认是否有等价的业务校验。',
      analysis.evidence.ajax,
    );
  }
  if (
    analysis.signals.ajaxNoprivActions.length > 0 &&
    !analysis.signals.nonce
  ) {
    add(
      'warning',
      'public-ajax',
      '检测到游客 Ajax action，但未发现 nonce、频率限制或人机验证。',
      analysis.evidence.ajax,
    );
  }
  if (analysis.signals.directRequestReads && !analysis.signals.sanitization) {
    add(
      'error',
      'input-sanitization',
      '检测到直接读取请求参数，但未发现输入清洗函数。',
      analysis.evidence.directRequest,
    );
  }
  if (analysis.signals.output && !analysis.signals.escaping) {
    add(
      'warning',
      'output-escaping',
      '检测到输出操作，但未发现常见的转义或白名单输出函数。',
      analysis.evidence.output,
    );
  }
  if (analysis.signals.database && !analysis.signals.preparedQueries) {
    add(
      'warning',
      'database',
      '检测到数据库操作，请确认动态 SQL 使用 $wpdb->prepare()，建表使用 dbDelta()。',
      analysis.evidence.database,
    );
  }
  if (
    analysis.signals.scheduledEvents.length > 0 &&
    !analysis.signals.clearsScheduledHooks
  ) {
    add(
      'warning',
      'scheduled-cleanup',
      '检测到计划任务，但未发现停用时清理计划任务的代码。',
    );
  }
  if (analysis.signals.options.some((option) => option === 'zibll_options')) {
    add(
      'error',
      'option-isolation',
      '插件直接使用主题主配置 zibll_options，建议使用独立 option key。',
    );
  }
  if (analysis.signals.dangerousCalls.length > 0) {
    for (const evidence of analysis.signals.dangerousCalls) {
      if (/sanitize\s*=>\s*false/i.test(evidence.text)) {
        add(
          'warning',
          'unfiltered-code-field',
          '检测到未过滤的代码编辑字段，请确认只有可信管理员可以保存和输出。',
          evidence,
        );
      } else {
        add(
          'error',
          'dangerous-call',
          '检测到需要人工复核的高风险调用。',
          evidence,
        );
      }
    }
  }
  return findings;
}

function summarizeFindings(findings) {
  const counts = findings.reduce(
    (result, finding) => ({
      ...result,
      [finding.severity]: (result[finding.severity] || 0) + 1,
    }),
    {},
  );
  return {
    status: counts.error
      ? 'needs_changes'
      : counts.warning
        ? 'review_required'
        : 'pass',
    counts,
    blockingRules: findings
      .filter((finding) => finding.severity === 'error')
      .map((finding) => finding.rule),
    reviewRules: findings
      .filter((finding) => finding.severity === 'warning')
      .map((finding) => finding.rule),
  };
}

async function searchSource(sourceRoot, query, relativePath, isRegex, limit) {
  if (!sourceRoot) return undefined;
  let files;
  if (!relativePath) {
    files = await collectSourceFiles(sourceRoot, sourceRoot, {
      maxFiles: MAX_SOURCE_RESULTS,
    });
  } else {
    if (path.isAbsolute(relativePath)) return undefined;
    const candidate = path.resolve(sourceRoot, relativePath);
    if (!ensureInside(sourceRoot, candidate)) return undefined;
    const relative = path.relative(sourceRoot, candidate);
    if (isIgnoredSourcePath(relative)) return undefined;
    const stat = await fs.stat(candidate).catch(() => undefined);
    if (!stat) return undefined;
    if (stat.isFile()) {
      if (stat.size > MAX_SOURCE_FILE_BYTES) return undefined;
      files = [
        {
          absolutePath: candidate,
          relativePath: relative.replaceAll('\\', '/'),
          size: stat.size,
        },
      ];
    } else if (stat.isDirectory()) {
      files = await collectSourceFiles(candidate, sourceRoot, {
        maxFiles: MAX_SOURCE_RESULTS,
      });
    } else {
      return undefined;
    }
  }
  const pattern = isRegex ? new RegExp(query, 'i') : undefined;
  const results = [];
  for (const file of files) {
    const text = await fs.readFile(file.absolutePath, 'utf8');
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const matched = pattern
        ? pattern.test(lines[index])
        : lines[index]
            .toLocaleLowerCase('zh-CN')
            .includes(query.toLocaleLowerCase('zh-CN'));
      if (!matched) continue;
      results.push(
        `${file.relativePath}:${index + 1}: ${lines[index].trim().slice(0, 300)}`,
      );
      if (results.length >= limit) return results;
    }
  }
  return results;
}

function findDoc(docs, slug) {
  const normalized = normalizeSlug(slug);
  if (normalized === undefined) return undefined;
  return docs.find((doc) => doc.slug === normalized);
}

function resourceText(doc) {
  return `- ${doc.title}\n  URI: ${RESOURCE_PREFIX}${sourceSlug(doc)}\n  URL: ${documentUrl(doc)}\n  Slug: ${sourceSlug(doc)}\n  ${doc.description}`;
}

export function createDocsMcpServer(docs, { sourceRoot } = {}) {
  const server = new McpServer({
    name: 'zibll-docs',
    title: '子比主题开发文档',
    version: '0.1.0',
  });

  const template = new ResourceTemplate('zibll-docs://docs/{+slug}', {
    complete: {
      slug: (value) =>
        docs
          .map(sourceSlug)
          .filter((slug) => slug.startsWith(value))
          .slice(0, 100),
    },
  });
  server.registerResource(
    'documentation',
    template,
    {
      title: '子比主题开发文档',
      description: '按 slug 读取单篇公开文档。',
      mimeType: 'text/markdown',
    },
    async (uri, variables) => {
      const doc = findDoc(
        docs,
        Array.isArray(variables.slug)
          ? variables.slug.join('/')
          : variables.slug,
      );
      return {
        contents: [
          {
            uri: uri.toString(),
            mimeType: 'text/markdown',
            text: doc?.markdown || `没有找到文档：${variables.slug}`,
          },
        ],
      };
    },
  );

  server.registerTool(
    'list_docs',
    {
      title: '列出文档',
      description: '列出当前版本公开的全部子比主题开发文档。',
    },
    async () => ({
      content: [{ type: 'text', text: docs.map(resourceText).join('\n\n') }],
    }),
  );

  server.registerTool(
    'read_doc',
    {
      title: '读取文档',
      description: '按 slug 读取单篇文档。首页使用 index。',
      inputSchema: {
        slug: z.string().describe('文档 slug，例如 api/functions。'),
      },
    },
    async ({ slug }) => {
      const doc = findDoc(docs, slug);
      if (!doc)
        return {
          isError: true,
          content: [{ type: 'text', text: `没有找到文档：${slug}` }],
        };
      return { content: [{ type: 'text', text: doc.markdown }] };
    },
  );

  server.registerTool(
    'search_docs',
    {
      title: '搜索文档',
      description: '搜索文档标题、描述和正文，返回带 URL 的相关结果。',
      inputSchema: {
        query: z.string().min(1).describe('搜索关键词。'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(20)
          .optional()
          .describe('结果数量，默认 8。'),
      },
    },
    async ({ query, limit = 8 }) => {
      const results = rankDocuments(docs, query, limit);
      const text = results.length
        ? results
            .map(
              ({ doc, score }) =>
                `- ${doc.title}\n  URL: ${documentUrl(doc)}\n  Slug: ${sourceSlug(doc)}\n  Score: ${score}\n  ${excerpt(doc.markdown, query)}`,
            )
            .join('\n\n')
        : `没有找到相关文档：${query}`;
      return { content: [{ type: 'text', text }] };
    },
  );

  server.registerTool(
    'read_docs_bundle',
    {
      title: '读取相关文档包',
      description: '按关键词读取少量相关页面，适合开始任务前装载上下文。',
      inputSchema: {
        query: z.string().min(1).describe('主题关键词。'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(5)
          .optional()
          .describe('页面数量，默认 3。'),
      },
    },
    async ({ query, limit = 3 }) => {
      const results = rankDocuments(docs, query, limit);
      const text = results.length
        ? results
            .map(
              ({ doc, score }) =>
                `<!-- ${doc.title} | ${documentUrl(doc)} | score: ${score} -->\n\n${doc.markdown}`,
            )
            .join('\n\n---\n\n')
        : `没有找到相关文档：${query}`;
      return { content: [{ type: 'text', text }] };
    },
  );

  server.registerTool(
    'doc_outline',
    {
      title: '查看文档大纲',
      description: '按 slug 返回 Markdown 标题大纲。',
      inputSchema: {
        slug: z.string().describe('文档 slug，例如 codestar-framework。'),
      },
    },
    async ({ slug }) => {
      const doc = findDoc(docs, slug);
      if (!doc)
        return {
          isError: true,
          content: [{ type: 'text', text: `没有找到文档：${slug}` }],
        };
      const outline = markdownOutline(doc.markdown);
      return {
        content: [
          {
            type: 'text',
            text: outline.length ? outline.join('\n') : '该文档没有标题大纲。',
          },
        ],
      };
    },
  );

  server.registerTool(
    'find_code_examples',
    {
      title: '查找代码示例',
      description: '按关键词查找文档中的 fenced code block。',
      inputSchema: {
        query: z.string().min(1).describe('代码或主题关键词。'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(10)
          .optional()
          .describe('代码块数量，默认 5。'),
      },
    },
    async ({ query, limit = 5 }) => {
      const results = rankDocuments(docs, query, docs.length).flatMap(
        ({ doc }) => codeBlocks(doc.markdown).map((block) => ({ doc, block })),
      );
      const filtered = results
        .filter(({ doc, block }) =>
          `${doc.title}\n${doc.description}\n${block.language}\n${block.code}`
            .toLocaleLowerCase('zh-CN')
            .includes(query.toLocaleLowerCase('zh-CN')),
        )
        .slice(0, limit);
      const text = filtered.length
        ? filtered
            .map(
              ({ doc, block }) =>
                `## ${doc.title}\nURL: ${documentUrl(doc)}\n\n\`\`\`${block.language}\n${block.code.slice(0, 1800)}\n\`\`\``,
            )
            .join('\n\n')
        : `没有找到代码示例：${query}`;
      return { content: [{ type: 'text', text }] };
    },
  );

  server.registerTool(
    'list_source_files',
    {
      title: '列出本地源码文件',
      description:
        '只读列出通过 --source-dir 挂载的本地主题、子主题或插件文件。',
    },
    async () => {
      if (!sourceRoot)
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: '未配置 --source-dir；该工具只读取用户主动挂载的本地目录。',
            },
          ],
        };
      const files = await sourceFiles(sourceRoot);
      return {
        content: [
          {
            type: 'text',
            text: files.length
              ? files.join('\n')
              : '没有找到可读取的文本文件。',
          },
        ],
      };
    },
  );

  server.registerTool(
    'read_source_file',
    {
      title: '读取本地源码文件',
      description:
        '只读读取挂载目录中的单个源码文件，不允许写入或访问目录外文件。',
      inputSchema: {
        path: z.string().min(1).describe('相对于 --source-dir 的文件路径。'),
      },
    },
    async ({ path: relativePath }) => {
      if (!sourceRoot)
        return {
          isError: true,
          content: [{ type: 'text', text: '未配置 --source-dir。' }],
        };
      const file = await resolveSourceFile(sourceRoot, relativePath);
      if (!file)
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `文件不存在、超出目录或被安全规则忽略：${relativePath}`,
            },
          ],
        };
      const text = await fs.readFile(file, 'utf8');
      return {
        content: [{ type: 'text', text: `// ${relativePath}\n\n${text}` }],
      };
    },
  );

  server.registerTool(
    'search_source',
    {
      title: '搜索本地源码',
      description:
        '在通过 --source-dir 挂载的主题、子主题或插件源码中按文本或正则搜索，并返回文件与行号。',
      inputSchema: {
        query: z.string().min(1).describe('要搜索的文本或正则表达式。'),
        path: z.string().optional().describe('可选的相对目录或文件路径。'),
        regex: z
          .boolean()
          .optional()
          .describe('是否把 query 当作正则表达式，默认 false。'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe('最多返回的匹配行数，默认 50。'),
      },
    },
    async ({ query, path: relativePath, regex = false, limit = 50 }) => {
      if (!sourceRoot)
        return {
          isError: true,
          content: [{ type: 'text', text: '未配置 --source-dir。' }],
        };
      let results;
      try {
        results = await searchSource(
          sourceRoot,
          query,
          relativePath,
          regex,
          limit,
        );
      } catch (error) {
        return {
          isError: true,
          content: [{ type: 'text', text: `源码搜索失败：${error.message}` }],
        };
      }
      if (!results)
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `目录不存在或超出挂载范围：${relativePath || '.'}`,
            },
          ],
        };
      return {
        content: [
          {
            type: 'text',
            text: results.length
              ? results.join('\n')
              : `没有找到匹配项：${query}`,
          },
        ],
      };
    },
  );

  server.registerTool(
    'analyze_plugin',
    {
      title: '分析子比插件',
      description:
        '分析本地插件的入口文件、插件头、Hook、Ajax、主题依赖、设置项、数据库、计划任务、外部 URL 和安全信号。',
      inputSchema: {
        path: z
          .string()
          .min(1)
          .describe('相对于 --source-dir 的插件目录或 PHP 文件路径。'),
      },
    },
    async ({ path: relativePath }) => {
      if (!sourceRoot)
        return {
          isError: true,
          content: [{ type: 'text', text: '未配置 --source-dir。' }],
        };
      const analysis = await analyzePluginSource(sourceRoot, relativePath);
      if (!analysis)
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `插件目录不存在或超出挂载范围：${relativePath}`,
            },
          ],
        };
      return {
        content: [{ type: 'text', text: JSON.stringify(analysis, null, 2) }],
      };
    },
  );

  server.registerTool(
    'validate_plugin',
    {
      title: '校验子比插件规范',
      description:
        '按照子比主题插件制作指南检查入口、加载时机、Ajax 权限、输入清洗、输出转义、数据隔离、计划任务和高风险调用。',
      inputSchema: {
        path: z
          .string()
          .min(1)
          .describe('相对于 --source-dir 的插件目录或 PHP 文件路径。'),
        include_analysis: z
          .boolean()
          .optional()
          .describe('是否在结果中附带完整源码分析，默认 false。'),
      },
    },
    async ({
      path: relativePath,
      include_analysis: includeAnalysis = false,
    }) => {
      if (!sourceRoot)
        return {
          isError: true,
          content: [{ type: 'text', text: '未配置 --source-dir。' }],
        };
      const analysis = await analyzePluginSource(sourceRoot, relativePath);
      if (!analysis)
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `插件目录不存在或超出挂载范围：${relativePath}`,
            },
          ],
        };
      const findings = validatePluginAnalysis(analysis);
      const summary = summarizeFindings(findings);
      const result = {
        path: analysis.path,
        files: analysis.files,
        summary,
        findings,
      };
      if (includeAnalysis) result.analysis = analysis;
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    },
  );

  server.registerTool(
    'plugin_context',
    {
      title: '获取插件开发上下文',
      description:
        '把插件源码分析结果和最相关的子比主题开发文档摘要组合成可直接交给开发 Agent 的上下文。',
      inputSchema: {
        path: z
          .string()
          .min(1)
          .describe('相对于 --source-dir 的插件目录或 PHP 文件路径。'),
        query: z
          .string()
          .optional()
          .describe('额外的开发目标，例如“用户中心 Ajax”或“Zibpay 订单”。'),
      },
    },
    async ({ path: relativePath, query = '插件制作规范 Hook Ajax 安全' }) => {
      if (!sourceRoot)
        return {
          isError: true,
          content: [{ type: 'text', text: '未配置 --source-dir。' }],
        };
      const analysis = await analyzePluginSource(sourceRoot, relativePath);
      if (!analysis)
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `插件目录不存在或超出挂载范围：${relativePath}`,
            },
          ],
        };
      const findings = validatePluginAnalysis(analysis);
      const summary = summarizeFindings(findings);
      const documents = rankDocuments(docs, query, 3).map(({ doc, score }) => ({
        title: doc.title,
        slug: sourceSlug(doc),
        score,
        excerpt: excerpt(doc.markdown, query, 900),
      }));
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                task: '基于子比主题源码和开发规范继续实现或修复该插件',
                source: analysis.path,
                summary,
                validation: findings,
                analysis,
                documents,
                nextChecks: [
                  '先确认插件入口、命名空间和独立 option key。',
                  '依赖子比主题能力时把业务加载放在 zib_require_end 之后。',
                  '所有 Ajax、REST、支付和数据写入路径都重新校验权限、nonce、参数和业务状态。',
                  '完成后再次调用 validate_plugin，并运行项目自己的 PHP/WordPress 验收。',
                ],
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerTool(
    'rea_handoff',
    {
      title: '生成 REA 分析交接清单',
      description:
        '扫描插件目录中的压缩包、PHAR、WASM、原生库和应用包，生成可直接交给本机 REA MCP 的只读分析清单。',
      inputSchema: {
        path: z
          .string()
          .min(1)
          .describe('相对于 --source-dir 的插件目录或文件路径。'),
      },
    },
    async ({ path: relativePath }) => {
      if (!sourceRoot)
        return {
          isError: true,
          content: [{ type: 'text', text: '未配置 --source-dir。' }],
        };
      const analysis = await analyzePluginSource(sourceRoot, relativePath);
      if (!analysis)
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `插件目录不存在或超出挂载范围：${relativePath}`,
            },
          ],
        };
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                source: analysis.path,
                artifacts: analysis.reaHandoff,
                instructions: analysis.reaHandoff.length
                  ? '先调用 REA open_binary(path=absolutePath)，再调用 inspect_artifact、binary_overview 或对应的 REA 只读工具。MCP 负责 PHP/WordPress 规范，REA 负责包结构、原生库或应用包证据。'
                  : '没有检测到可交给 REA 的压缩包、PHAR、WASM、原生库或应用包。',
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  return server;
}

export async function run(args = []) {
  const docs = await loadDocs();
  const explicitSourceRoot = parseSourceDir(args);
  const detectedSourceRoot =
    explicitSourceRoot || path.resolve(process.cwd(), '主题插件子主题');
  const sourceRoot = await fs
    .stat(detectedSourceRoot)
    .then((stat) => (stat.isDirectory() ? detectedSourceRoot : undefined))
    .catch(() => undefined);
  const server = createDocsMcpServer(docs, { sourceRoot });
  await server.connect(new StdioServerTransport());
  console.error(
    `zibll-docs MCP ready: ${docs.length} docs${sourceRoot ? `; source: ${sourceRoot}` : ''}`,
  );
}
