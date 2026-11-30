import fs from "node:fs";
import path from "node:path";
import { SITE_URL } from "./config.mjs";

const BLOG_ROOT_REL = path.join("src", "content", "blog");

/**
 * Unquote a YAML scalar string while preserving inner content.
 * @param {string} raw
 * @returns {string}
 */
function unquote(raw) {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Parse a lightweight YAML frontmatter block into a plain object.
 * Supports scalars, inline arrays `[a, b]`, block lists `- item`, and folded/literal blocks (`>`, `|`).
 * @param {string} yamlText
 * @returns {Record<string, unknown>}
 */
export function parseYamlFrontmatter(yamlText) {
  const data = {};
  const lines = yamlText.replace(/\r\n/g, "\n").split("\n");
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith("#")) {
      i++;
      continue;
    }

    const match = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!match) {
      i++;
      continue;
    }

    const key = match[1];
    const rest = match[2].trim();

    // Block scalar (> or |)
    if (rest === ">" || rest === "|" || rest === ">-" || rest === "|-") {
      const blockLines = [];
      i++;
      while (i < lines.length && (/^\s+/.test(lines[i]) || lines[i].trim() === "")) {
        blockLines.push(lines[i].replace(/^\s+/, ""));
        i++;
      }
      data[key] = blockLines.join(rest.startsWith("|") ? "\n" : " ").trim();
      continue;
    }

    // Inline array [a, b, c]
    if (rest.startsWith("[") && rest.endsWith("]")) {
      const inner = rest.slice(1, -1).trim();
      data[key] = inner
        ? inner
            .split(",")
            .map((item) => unquote(item))
            .filter(Boolean)
        : [];
      i++;
      continue;
    }

    // Empty value followed by block list `- item`
    if (rest === "") {
      const items = [];
      let j = i + 1;
      while (j < lines.length) {
        const nextLine = lines[j];
        const listMatch = nextLine.match(/^\s*-\s*(.*)$/);
        if (listMatch) {
          const val = unquote(listMatch[1]);
          if (val && val !== "null") items.push(val);
          j++;
        } else if (!nextLine.trim() || nextLine.trim().startsWith("#")) {
          j++;
        } else {
          break;
        }
      }
      if (items.length > 0) {
        data[key] = items;
        i = j;
      } else {
        data[key] = "";
        i++;
      }
      continue;
    }

    const scalar = unquote(rest);
    if (scalar === "null" || scalar === "~") {
      data[key] = null;
    } else if (scalar === "true") {
      data[key] = true;
    } else if (scalar === "false") {
      data[key] = false;
    } else {
      data[key] = scalar;
    }
    i++;
  }

  return data;
}

/**
 * Recursively find all index.md files under a directory.
 * @param {string} dir
 * @returns {string[]}
 */
function findIndexMarkdownFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...findIndexMarkdownFiles(fullPath));
    } else if (entry.isFile() && entry.name.toLowerCase() === "index.md") {
      results.push(fullPath);
    }
  }
  return results;
}

/**
 * Extract internal markdown links `[text](/path)` from post body.
 * @param {string} body
 * @returns {string[]}
 */
function extractInternalLinks(body) {
  const links = [];
  const regex = /\[[^\]]*\]\((\/[^)\s]+)\)/g;
  let match;
  while ((match = regex.exec(body)) !== null) {
    links.push(match[1]);
  }
  return links;
}

/**
 * Count approximate words / CJK characters in markdown body.
 * @param {string} body
 * @returns {number}
 */
function estimateWordCount(body) {
  const stripped = body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[#>*_\-|]/g, " ")
    .trim();
  const cjk = (stripped.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) || []).length;
  const latin = (stripped.replace(/[\u4e00-\u9fff\u3400-\u4dbf]/g, " ").match(/\b\w+\b/g) || [])
    .length;
  return cjk + latin;
}

/**
 * Convert a date string into a valid ISO string if parseable.
 * @param {unknown} raw
 * @returns {string | null}
 */
function toIsoDate(raw) {
  if (!raw || typeof raw !== "string") return null;
  const d = new Date(raw);
  if (Number.isNaN(d.valueOf())) return null;
  return d.toISOString();
}

/**
 * Load all blog posts from `src/content/blog/<path>/index.md`.
 * @param {string} [rootDir]
 * @param {string} [siteUrl]
 */
export function loadBlogPosts(rootDir = process.cwd(), siteUrl = SITE_URL) {
  const baseUrl = siteUrl.replace(/\/$/, "");
  const blogDir = path.join(rootDir, BLOG_ROOT_REL);
  const files = findIndexMarkdownFiles(blogDir).sort();

  return files.map((filePath) => {
    const raw = fs.readFileSync(filePath, "utf8");
    const normalized = raw.replace(/\r\n/g, "\n");
    const fmMatch = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
    const fm = fmMatch ? parseYamlFrontmatter(fmMatch[1]) : {};
    const body = fmMatch ? fmMatch[2] : normalized;

    const relFromBlog = path.relative(blogDir, filePath).split(path.sep).join("/");
    const relDir = relFromBlog.slice(0, relFromBlog.lastIndexOf("/")).toLowerCase();
    const relPath = path.relative(rootDir, filePath).split(path.sep).join("/");
    const url = `${baseUrl}/post/${relDir}/`;

    const dateIso = toIsoDate(fm.date);
    const lastmodIso = toIsoDate(fm.lastmod);
    const coverImage = fm.coverImage || fm.cover || null;

    return {
      filePath,
      relPath,
      url,
      title: typeof fm.title === "string" ? fm.title : "",
      description: typeof fm.description === "string" ? fm.description : "",
      date: dateIso,
      lastmod: lastmodIso,
      tags: Array.isArray(fm.tags) ? fm.tags : [],
      categories: Array.isArray(fm.categories) ? fm.categories : [],
      series: typeof fm.series === "string" ? fm.series : null,
      epic: typeof fm.epic === "string" ? fm.epic : null,
      coverImage: typeof coverImage === "string" ? coverImage : null,
      wordCount: estimateWordCount(body),
      internalLinks: extractInternalLinks(body),
    };
  });
}

/**
 * Build a Map<canonicalUrl, isoDate> for sitemap `lastmod` enrichment.
 * @param {string} [siteUrl]
 * @param {string} [rootDir]
 * @returns {Map<string, string>}
 */
export function getPostLastmodMap(siteUrl = SITE_URL, rootDir = process.cwd()) {
  const map = new Map();
  for (const post of loadBlogPosts(rootDir, siteUrl)) {
    const effectiveDate = post.lastmod || post.date;
    if (effectiveDate) {
      map.set(post.url, effectiveDate);
    }
  }
  return map;
}

export const MIN_TAXONOMY_POSTS = 3;

/**
 * Return normalized lowercase decoded pathnames (`/tags/.../`, `/categories/.../`, `/reading/`)
 * that should be excluded from the XML sitemap because they are thin (< 3 posts) or empty.
 * @param {string} [rootDir]
 * @returns {Set<string>}
 */
export function getExcludedSitemapPathnames(rootDir = process.cwd()) {
  const posts = loadBlogPosts(rootDir, SITE_URL);
  const tagCounts = new Map();
  const categoryCounts = new Map();
  const epicCounts = new Map([
    ["software", 0],
    ["management", 0],
    ["growth", 0],
    ["reading", 0],
  ]);

  for (const post of posts) {
    for (const tag of post.tags) {
      const key = tag.toLowerCase();
      tagCounts.set(key, (tagCounts.get(key) || 0) + 1);
    }
    for (const cat of post.categories) {
      const key = cat.toLowerCase();
      categoryCounts.set(key, (categoryCounts.get(key) || 0) + 1);
    }
    const epicKey = (post.epic || "software").toLowerCase();
    if (epicCounts.has(epicKey)) {
      epicCounts.set(epicKey, epicCounts.get(epicKey) + 1);
    }
  }

  const excluded = new Set();
  for (const [tag, count] of tagCounts) {
    if (count < MIN_TAXONOMY_POSTS) {
      excluded.add(`/tags/${tag}/`);
    }
  }
  for (const [cat, count] of categoryCounts) {
    if (count < MIN_TAXONOMY_POSTS) {
      excluded.add(`/categories/${cat}/`);
    }
  }
  for (const [epic, count] of epicCounts) {
    if (count === 0) {
      excluded.add(`/${epic}/`);
    }
  }

  return excluded;
}
