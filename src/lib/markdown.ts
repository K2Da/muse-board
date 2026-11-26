// Minimal Markdown-to-HTML converter for rendering skill.md on /guide.
// Supports: fenced code blocks, headings (#-####), tables, unordered and
// ordered lists, blockquotes, paragraphs, and inline `code`, **bold**, links.
// Everything else is escaped and passed through as text.

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function inline(md: string): string {
  const codes: string[] = [];
  const withoutCode = md.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    codes.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000${codes.length - 1}\u0000`;
  });
  let out = escapeHtml(withoutCode);
  out = out.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => codes[Number(i)] ?? '');
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, text: string, url: string) => {
    const safe = /^(https?:\/\/|\/|#)[A-Za-z0-9\-_./?=&%#]*$/.test(url) ? url : '#';
    return `<a href="${escapeHtml(safe)}">${text}</a>`;
  });
  return out;
}

const TABLE_SEP_RE = /^\|?[\s:|-]+\|[\s:|-]*\|?\s*$/;

function splitRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => inline(cell.trim()));
}

function isBlockStart(line: string): boolean {
  return (
    line.startsWith('```') ||
    /^#{1,4}\s+/.test(line) ||
    line.trim().startsWith('|') ||
    /^-\s+/.test(line) ||
    /^\d+\.\s+/.test(line) ||
    line.startsWith('>')
  );
}

export function markdownToHtml(md: string): string {
  const lines = md.split('\n');
  const blocks: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (line.trim() === '') {
      i++;
      continue;
    }
    const fence = line.match(/^```([A-Za-z0-9_-]*)\s*$/);
    if (fence) {
      const lang = fence[1] ?? '';
      const buf: string[] = [];
      i++;
      while (i < lines.length && !lines[i]?.startsWith('```')) {
        buf.push(lines[i] ?? '');
        i++;
      }
      i++; // skip closing fence
      blocks.push(`<pre><code${lang ? ` class="language-${escapeHtml(lang)}"` : ''}>${escapeHtml(buf.join('\n'))}</code></pre>`);
      continue;
    }
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      const level = heading[1]?.length ?? 1;
      blocks.push(`<h${level}>${inline(heading[2] ?? '')}</h${level}>`);
      i++;
      continue;
    }
    if (line.trim().startsWith('|') && TABLE_SEP_RE.test((lines[i + 1] ?? '').trim())) {
      const header = splitRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && (lines[i] ?? '').trim().startsWith('|')) {
        rows.push(splitRow(lines[i] ?? ''));
        i++;
      }
      const thead = `<tr>${header.map((c) => `<th>${c}</th>`).join('')}</tr>`;
      const tbody = rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('');
      blocks.push(`<table><thead>${thead}</thead><tbody>${tbody}</tbody></table>`);
      continue;
    }
    if (/^-\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^-\s+/.test(lines[i] ?? '')) {
        items.push(`<li>${inline((lines[i] ?? '').replace(/^-\s+/, ''))}</li>`);
        i++;
      }
      blocks.push(`<ul>${items.join('')}</ul>`);
      continue;
    }
    if (/^\d+\.\s+/.test(line)) {
      // Keep the source numbering: items split by other blocks (as in the
      // guide steps 0-4) would otherwise each render as a new list from 1.
      const start = Number(line.match(/^(\d+)\./)?.[1] ?? 1);
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i] ?? '')) {
        items.push(`<li>${inline((lines[i] ?? '').replace(/^\d+\.\s+/, ''))}</li>`);
        i++;
      }
      const startAttr = start === 1 ? '' : ` start="${start}"`;
      blocks.push(`<ol${startAttr}>${items.join('')}</ol>`);
      continue;
    }
    if (line.startsWith('>')) {
      const buf: string[] = [];
      while (i < lines.length && (lines[i] ?? '').startsWith('>')) {
        buf.push((lines[i] ?? '').replace(/^>\s?/, ''));
        i++;
      }
      blocks.push(`<blockquote>${inline(buf.join(' '))}</blockquote>`);
      continue;
    }
    const buf: string[] = [];
    while (i < lines.length && (lines[i] ?? '').trim() !== '' && !isBlockStart(lines[i] ?? '')) {
      buf.push(lines[i] ?? '');
      i++;
    }
    if (buf.length === 0) {
      // A block-start line that no branch above claimed (e.g. a lone "|"
      // line with no table separator after it). Emit it as text so the
      // loop always makes progress.
      buf.push(lines[i] ?? '');
      i++;
    }
    blocks.push(`<p>${inline(buf.join(' '))}</p>`);
  }
  return blocks.join('\n');
}
