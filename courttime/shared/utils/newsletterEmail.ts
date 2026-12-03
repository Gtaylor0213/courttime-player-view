/**
 * Turns the plain text written in the support console's Newsletter page into a
 * CourtTime-branded email. Used by the server to send and by the console for
 * its live preview, so what you see is what goes out.
 *
 * Formatting (deliberately small):
 *   - a blank line starts a new paragraph; a single line break stays a break
 *   - "## Heading" (or "# Heading") on its own line is a section heading
 *   - lines starting with "- ", "* " or "• " are bullet points
 *   - **bold**, [link text](https://…), and bare https:// links
 *     (links may also be mailto: or tel:)
 *   - [button: Label](https://…) on its own line is a centered green button
 *   - {{app-badges}} on its own line is the App Store + Google Play badges
 *   - ![alt text](https://…/photo.jpg) on its own line is a full-width image;
 *     [![alt text](https://…/photo.jpg)](https://…) makes it clickable
 *   - {{presented-by: Sponsor name | https://…/logo.png | https://…}} on its
 *     own line is a sponsor banner (logo and link are optional)
 *   - lines starting with "> " are a shaded box (a lone ">" starts a new
 *     paragraph inside it), for offers and ads
 *   - "---" on its own line is a divider
 *   - [[columns]] … [[next]] … [[end]] lays out two (or three) columns side by
 *     side; each column takes any of the formatting above, and they stack on phones
 *   - [[section: bg=#003593 accent=#ffd101]] … [[/section]] is a colored panel
 *     (optional ink=#hex for the text, border=dashed for a coupon look)
 *   - "# Big headline" is a large display heading; {{eyebrow: Label}} is a small
 *     capitalized label; {{stats: 50+ = Courts built | Family = Owned}} is a row
 *     of big numbers
 *
 * The console's insert-link buttons write these for you (NEWSLETTER_LINKS).
 */
import { APP_STORE_URL, GET_APP_PATH, PLAY_STORE_URL } from './appDownload';
import {
  BRAND_GREEN,
  EMAIL_SITE_URL,
  emailButtonHtml,
  escapeEmailHtml,
  storeBadgesHtml,
  wrapInBrandedEmail,
} from './brandedEmail';

export interface NewsletterContent {
  subject: string;
  body: string;
  /** Optional inbox preview line shown after the subject. */
  preheader?: string | null;
}

const P_STYLE = 'margin: 0 0 16px;';
const H_STYLE = 'margin: 24px 0 8px; font-size: 18px; font-weight: bold; color: #111827; line-height: 1.3;';
const H1_STYLE = 'margin: 24px 0 12px; font-size: 32px; font-weight: 800; color: #111827; line-height: 1.15; letter-spacing: -0.5px;';
const UL_STYLE = 'margin: 0 0 16px; padding-left: 22px;';
const LI_STYLE = 'margin: 0 0 8px;';
const linkStyle = (color: string) => `color: ${color}; font-weight: bold;`;

/** Colors for text inside a block: the white card by default, or a colored [[section]]. */
interface Theme {
  text: string;
  heading: string;
  link: string;
  accent: string;
  buttonBg: string;
  buttonText: string;
  rule: string;
}

const DEFAULT_THEME: Theme = {
  text: '#374151',
  heading: '#111827',
  link: BRAND_GREEN,
  accent: BRAND_GREEN,
  buttonBg: BRAND_GREEN,
  buttonText: '#ffffff',
  rule: '#e5e7eb',
};

/** Schemes a link or button may use; anything else (javascript:, data:) stays plain text. */
const HREF = String.raw`(?:https?:\/\/|mailto:|tel:)[^\s)]+`;
/** Images must load from a public https URL. */
const IMG_SRC = String.raw`https:\/\/[^\s)]+`;

const INLINE_RE = new RegExp(
  String.raw`\[([^\]\n]+)\]\((${HREF})\)|(https?:\/\/[^\s<>"]+)|\*\*([^*\n]+?)\*\*`,
  'g'
);

/** Newsletters use a wider column than other CourtTime emails so they fill a desktop inbox. */
export const NEWSLETTER_WIDTH = 800;
/** The white card's inner width: the email column − 2×24 card padding − 2×1 border. */
const CONTENT_WIDTH = NEWSLETTER_WIDTH - 50;
const COLUMN_GUTTER = 24;
/** Phones get one column at a time (clients without media queries fall back to min-width). */
const NEWSLETTER_HEAD_CSS =
  '@media only screen and (max-width: 640px) { .nl-col { max-width: 100% !important; width: 100% !important; } .nl-col-pad { padding: 0 !important; } .nl-col img { max-width: 100% !important; } }';
const SPONSOR_LOGO_HEIGHT = 76;

function link(href: string, text: string, color: string): string {
  // A phone number reads (and taps) better on one line.
  const style = href.startsWith('tel:') ? `${linkStyle(color)} white-space: nowrap;` : linkStyle(color);
  return `<a href="${escapeEmailHtml(href)}" style="${style}" target="_blank">${text}</a>`;
}

/** Escapes text and applies **bold** and links. */
export function renderInline(text: string, linkColor: string = BRAND_GREEN): string {
  let out = '';
  let last = 0;
  for (const match of text.matchAll(INLINE_RE)) {
    const index = match.index ?? 0;
    out += escapeEmailHtml(text.slice(last, index));
    last = index + match[0].length;
    const [, linkText, linkHref, bareUrl, boldText] = match;
    if (linkHref) {
      // A button written mid-sentence just becomes a link.
      out += link(linkHref, escapeEmailHtml(linkText.replace(BUTTON_PREFIX_RE, '')), linkColor);
    } else if (bareUrl) {
      // Leave sentence punctuation after a pasted URL outside the link.
      const url = bareUrl.replace(/[.,;:!?)]+$/, '');
      out += link(url, escapeEmailHtml(url), linkColor);
      last -= bareUrl.length - url.length;
    } else {
      out += `<strong>${escapeEmailHtml(boldText)}</strong>`;
    }
  }
  return out + escapeEmailHtml(text.slice(last));
}

type Block =
  | { kind: 'heading'; text: string; level?: 1 }
  | { kind: 'eyebrow'; text: string }
  | { kind: 'stats'; items: { value: string; label: string }[] }
  | { kind: 'section'; spec: SectionSpec; body: string }
  | { kind: 'button'; label: string; href: string }
  | { kind: 'badges' }
  | { kind: 'image'; src: string; alt: string; href?: string }
  | { kind: 'presented-by'; name: string; logo?: string; href?: string }
  | { kind: 'callout'; paragraphs: string[][] }
  | { kind: 'divider' }
  | { kind: 'columns'; columns: string[] }
  | { kind: 'list'; items: string[] }
  | { kind: 'paragraph'; lines: string[] };

const HEADING_RE = /^(#{1,3})\s+(.+)$/;
const EYEBROW_RE = /^\{\{\s*eyebrow:\s*([^}]+?)\s*\}\}$/i;
const STATS_RE = /^\{\{\s*stats:\s*([^}]+?)\s*\}\}$/i;
const SECTION_START_RE = /^\[\[\s*section\s*:?\s*([^\]]*)\]\]$/i;
const SECTION_END_RE = /^\[\[\s*\/section\s*\]\]$/i;
const HEX_RE = /^#[0-9a-f]{6}$/i;

interface SectionSpec {
  bg?: string;
  accent?: string;
  ink?: string;
  dashed?: boolean;
}

/** "bg=#003593 accent=#ffd101 ink=#ffffff border=dashed"; anything that isn't a 6-digit hex color is ignored. */
function parseSectionSpec(spec: string): SectionSpec {
  const out: SectionSpec = {};
  for (const [, key, value] of spec.matchAll(/(\w+)\s*=\s*(\S+)/g)) {
    const k = key.toLowerCase();
    if ((k === 'bg' || k === 'accent' || k === 'ink') && HEX_RE.test(value)) out[k] = value.toLowerCase();
    if (k === 'border' && value.toLowerCase() === 'dashed') out.dashed = true;
  }
  return out;
}

function isDark(hex: string): boolean {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.5;
}

/** Text, link and button colors that read on the section's background. */
function themeFor(spec: SectionSpec): Theme {
  const bg = spec.bg ?? '#f3f4f6';
  const dark = isDark(bg);
  const accent = spec.accent ?? (dark ? '#ffffff' : BRAND_GREEN);
  const ink = spec.ink ?? (dark ? '#ffffff' : '#1f2937');
  return {
    text: ink,
    heading: ink,
    link: accent,
    accent,
    buttonBg: accent,
    buttonText: isDark(accent) ? '#ffffff' : dark ? bg : '#111827',
    rule: dark ? 'rgba(255, 255, 255, 0.28)' : 'rgba(0, 0, 0, 0.14)',
  };
}
const BULLET_RE = /^[-*•]\s+(.+)$/;
const BUTTON_PREFIX_RE = /^button:\s*/i;
const BUTTON_RE = new RegExp(String.raw`^\[button:\s*([^\]\n]+)\]\((${HREF})\)$`, 'i');
const BADGES_RE = /^\{\{\s*app-badges\s*\}\}$/i;
const IMAGE_RE = new RegExp(String.raw`^!\[([^\]\n]*)\]\((${IMG_SRC})\)$`);
const LINKED_IMAGE_RE = new RegExp(String.raw`^\[!\[([^\]\n]*)\]\((${IMG_SRC})\)\]\((${HREF})\)$`);
const PRESENTED_BY_RE = /^\{\{\s*presented-by:\s*([^}]+?)\s*\}\}$/i;
const CALLOUT_RE = /^>\s?(.*)$/;
const DIVIDER_RE = /^(?:-{3,}|\*{3,})$/;
const COLUMNS_START_RE = /^\[\[\s*columns\s*\]\]$/i;
const COLUMNS_NEXT_RE = /^\[\[\s*next\s*\]\]$/i;
const COLUMNS_END_RE = /^\[\[\s*end\s*\]\]$/i;
const MAX_COLUMNS = 3;
const IMG_SRC_ONLY_RE = new RegExp(String.raw`^${IMG_SRC}$`);
const HREF_ONLY_RE = new RegExp(String.raw`^${HREF}$`);

/** "Name | logo-url | link-url" → the banner; a logo or link that isn't a safe URL is dropped. */
function parsePresentedBy(spec: string): Block | null {
  const [name = '', logo = '', href = ''] = spec.split('|').map((part) => part.trim());
  if (!name) return null;
  return {
    kind: 'presented-by',
    name,
    ...(IMG_SRC_ONLY_RE.test(logo) ? { logo } : {}),
    ...(HREF_ONLY_RE.test(href) ? { href } : {}),
  };
}

export function parseNewsletterBody(body: string): Block[] {
  const blocks: Block[] = [];
  let current: Block | null = null;
  const flush = () => {
    if (current) blocks.push(current);
    current = null;
  };

  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  for (let n = 0; n < lines.length; n++) {
    const rawLine = lines[n];
    const line = rawLine.trim();
    const section = SECTION_START_RE.exec(line);
    if (section) {
      // Everything up to [[/section]] (or the end of the email) goes in the panel.
      flush();
      const inner: string[] = [];
      for (n++; n < lines.length && !SECTION_END_RE.test(lines[n].trim()); n++) inner.push(lines[n]);
      blocks.push({ kind: 'section', spec: parseSectionSpec(section[1]), body: inner.join('\n') });
      continue;
    }
    if (COLUMNS_START_RE.test(line)) {
      // Everything up to [[end]] (or the end of the email), split at [[next]].
      flush();
      const columns: string[][] = [[]];
      for (n++; n < lines.length && !COLUMNS_END_RE.test(lines[n].trim()); n++) {
        if (COLUMNS_NEXT_RE.test(lines[n].trim()) && columns.length < MAX_COLUMNS) columns.push([]);
        else columns[columns.length - 1].push(lines[n]);
      }
      blocks.push({ kind: 'columns', columns: columns.map((col) => col.join('\n')) });
      continue;
    }
    if (!line) {
      flush();
      continue;
    }
    if (BADGES_RE.test(line)) {
      flush();
      blocks.push({ kind: 'badges' });
      continue;
    }
    const callout = CALLOUT_RE.exec(line);
    if (callout) {
      if (current?.kind !== 'callout') {
        flush();
        current = { kind: 'callout', paragraphs: [[]] };
      }
      const paragraphs = current.paragraphs;
      const text = callout[1].trim();
      if (text) paragraphs[paragraphs.length - 1].push(text);
      else if (paragraphs[paragraphs.length - 1].length) paragraphs.push([]);
      continue;
    }
    if (DIVIDER_RE.test(line)) {
      flush();
      blocks.push({ kind: 'divider' });
      continue;
    }
    const presentedBy = PRESENTED_BY_RE.exec(line);
    const sponsor = presentedBy && parsePresentedBy(presentedBy[1]);
    if (sponsor) {
      flush();
      blocks.push(sponsor);
      continue;
    }
    const image = IMAGE_RE.exec(line);
    if (image) {
      flush();
      blocks.push({ kind: 'image', alt: image[1].trim(), src: image[2] });
      continue;
    }
    const linkedImage = LINKED_IMAGE_RE.exec(line);
    if (linkedImage) {
      flush();
      blocks.push({ kind: 'image', alt: linkedImage[1].trim(), src: linkedImage[2], href: linkedImage[3] });
      continue;
    }
    const button = BUTTON_RE.exec(line);
    if (button) {
      flush();
      blocks.push({ kind: 'button', label: button[1].trim(), href: button[2] });
      continue;
    }
    const eyebrow = EYEBROW_RE.exec(line);
    if (eyebrow) {
      flush();
      blocks.push({ kind: 'eyebrow', text: eyebrow[1] });
      continue;
    }
    const stats = STATS_RE.exec(line);
    if (stats) {
      flush();
      const items = stats[1]
        .split('|')
        .map((item) => {
          const [value = '', ...label] = item.split('=');
          return { value: value.trim(), label: label.join('=').trim() };
        })
        .filter((item) => item.value);
      if (items.length) blocks.push({ kind: 'stats', items: items.slice(0, 4) });
      continue;
    }
    const heading = HEADING_RE.exec(line);
    if (heading) {
      flush();
      blocks.push({ kind: 'heading', text: heading[2].trim(), ...(heading[1].length === 1 ? { level: 1 as const } : {}) });
      continue;
    }
    const bullet = BULLET_RE.exec(line);
    if (bullet) {
      if (current?.kind !== 'list') {
        flush();
        current = { kind: 'list', items: [] };
      }
      current.items.push(bullet[1].trim());
      continue;
    }
    if (current?.kind === 'list') {
      // An indented continuation line belongs to the bullet above it.
      if (/^\s/.test(rawLine)) {
        current.items[current.items.length - 1] += ` ${line}`;
        continue;
      }
      flush();
    }
    if (current?.kind !== 'paragraph') {
      flush();
      current = { kind: 'paragraph', lines: [] };
    }
    current.lines.push(line);
  }
  flush();
  return blocks;
}

function linkWrap(href: string | undefined, inner: string, style: string): string {
  return href ? `<a href="${escapeEmailHtml(href)}" style="${style}" target="_blank">${inner}</a>` : inner;
}

/** A full-width photo. The width attribute is for Outlook; everyone else scales it with CSS. */
function imageHtml(src: string, alt: string, width: number, href?: string): string {
  const img =
    `<img src="${escapeEmailHtml(src)}" alt="${escapeEmailHtml(alt)}" width="${width}"` +
    ` style="display: block; width: 100%; max-width: ${width}px; height: auto; border: 0; border-radius: 8px;" />`;
  return `      <div style="margin: 0 0 16px;">${linkWrap(href, img, 'display: block;')}</div>`;
}

/** "PRESENTED BY" over the sponsor's logo (or name), ruled off from the rest of the issue. */
function presentedByHtml(name: string, logo?: string, href?: string): string {
  const safeName = escapeEmailHtml(name);
  const mark = logo
    ? `<img src="${escapeEmailHtml(logo)}" alt="${safeName}" height="${SPONSOR_LOGO_HEIGHT}"` +
      ` style="display: inline-block; height: ${SPONSOR_LOGO_HEIGHT}px; width: auto; max-width: 100%; border: 0;" />`
    : `<span style="font-size: 26px; font-weight: bold; color: #111827;">${safeName}</span>`;
  return `      <div style="text-align: center; margin: 0 0 24px; padding: 0 0 20px; border-bottom: 1px solid #e5e7eb;">
        <p style="margin: 0 0 10px; font-size: 11px; letter-spacing: 1.5px; text-transform: uppercase; color: #6b7280;">Presented by</p>
        ${linkWrap(href, mark, 'text-decoration: none;')}
      </div>`;
}

const HR_STYLE = 'border: 0; border-top: 1px solid #e5e7eb; margin: 28px 0;';
const CALLOUT_STYLE = `background-color: #f0fdf4; border: 1px solid #bbf7d0; border-left: 4px solid ${BRAND_GREEN}; border-radius: 8px; padding: 16px 18px; margin: 0 0 16px;`;

/** A shaded box for an offer or a partner ad. */
function calloutHtml(paragraphs: string[][]): string {
  const filled = paragraphs.filter((lines) => lines.length);
  const ps = filled.map((lines, i) => {
    const margin = i === filled.length - 1 ? '0' : '0 0 10px';
    return `        <p style="margin: ${margin};">${lines.map((l) => renderInline(l)).join('<br />')}</p>`;
  });
  return `      <div style="${CALLOUT_STYLE}">\n${ps.join('\n')}\n      </div>`;
}

/**
 * Side-by-side columns: inline-blocks that sit next to each other on a desktop
 * and wrap onto their own rows on a phone; Outlook gets a table instead.
 */
function columnsHtml(columns: string[], width: number, theme: Theme): string {
  const count = columns.length;
  const colWidth = Math.floor(width / count);
  const cells = columns.map((col, i) => {
    const left = i === 0 ? 0 : COLUMN_GUTTER / 2;
    const right = i === count - 1 ? 0 : COLUMN_GUTTER / 2;
    const inner = colWidth - left - right;
    return (
      `<div class="nl-col" style="display: inline-block; vertical-align: top; width: 100%; max-width: ${(100 / count).toFixed(4)}%; min-width: 240px; font-size: 16px; line-height: 1.55; text-align: left;">` +
      `<div class="nl-col-pad" style="padding: 0 ${right}px 0 ${left}px;">\n${renderNewsletterBodyHtml(col, inner, theme)}\n</div></div>`
    );
  });
  const msoCell = `<!--[if mso]></td><td valign="top" width="${colWidth}"><![endif]-->`;
  return (
    `      <div style="font-size: 0; margin: 0 0 8px;">` +
    `<!--[if mso]><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td valign="top" width="${colWidth}"><![endif]-->` +
    cells.join(msoCell) +
    `<!--[if mso]></td></tr></table><![endif]--></div>`
  );
}

const SECTION_PAD = 28;

/** A colored panel; everything inside it takes the panel's text, link and button colors. */
function sectionHtml(spec: SectionSpec, body: string, width: number): string {
  const theme = themeFor(spec);
  const border = spec.dashed ? `border: 3px dashed ${theme.accent}; ` : '';
  const inner = width - 2 * SECTION_PAD - (spec.dashed ? 6 : 0);
  return (
    `      <div style="background-color: ${spec.bg ?? '#f3f4f6'}; color: ${theme.text}; ${border}border-radius: 14px; padding: ${SECTION_PAD}px ${SECTION_PAD}px 12px; margin: 0 0 20px;">\n` +
    `${renderNewsletterBodyHtml(body, inner, theme)}\n      </div>`
  );
}

/** A row of big numbers with small labels under them. */
function statsHtml(items: { value: string; label: string }[], theme: Theme): string {
  const width = Math.floor(100 / items.length);
  const cells = items.map(
    (item, i) =>
      `<td align="center" valign="top" width="${width}%" style="padding: 10px 8px;${i ? ` border-left: 1px solid ${theme.rule};` : ''}">` +
      `<div style="font-size: 34px; font-weight: 800; line-height: 1.1; color: ${theme.accent};">${escapeEmailHtml(item.value)}</div>` +
      `<div style="margin-top: 6px; font-size: 12px; font-weight: bold; letter-spacing: 1px; text-transform: uppercase; line-height: 1.35; color: ${theme.text};">${escapeEmailHtml(item.label)}</div></td>`
  );
  return `      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin: 4px 0 20px; border-collapse: collapse;"><tr>${cells.join('')}</tr></table>`;
}

function buttonHtml(href: string, label: string, theme: Theme): string {
  const html = emailButtonHtml(escapeEmailHtml(href), escapeEmailHtml(label));
  if (theme === DEFAULT_THEME) return html;
  return html.replace(
    `background-color: ${BRAND_GREEN}; color: #ffffff;`,
    `background-color: ${theme.buttonBg}; color: ${theme.buttonText};`
  );
}

export function renderNewsletterBodyHtml(
  body: string,
  width: number = CONTENT_WIDTH,
  theme: Theme = DEFAULT_THEME
): string {
  const inline = (text: string) => renderInline(text, theme.link);
  return parseNewsletterBody(body)
    .map((block, i) => {
      if (block.kind === 'heading') {
        const base = (block.level === 1 ? H1_STYLE : H_STYLE).replace('color: #111827', `color: ${theme.heading}`);
        const style = i === 0 ? base.replace('margin: 24px', 'margin: 0') : base;
        return `      <p style="${style}">${inline(block.text)}</p>`;
      }
      if (block.kind === 'eyebrow') {
        return `      <p style="margin: 0 0 8px; font-size: 12px; font-weight: bold; letter-spacing: 2px; text-transform: uppercase; color: ${theme.accent};">${escapeEmailHtml(block.text)}</p>`;
      }
      if (block.kind === 'stats') return statsHtml(block.items, theme);
      if (block.kind === 'section') return sectionHtml(block.spec, block.body, width);
      if (block.kind === 'badges') return storeBadgesHtml();
      if (block.kind === 'image') return imageHtml(block.src, block.alt, width, block.href);
      if (block.kind === 'columns') return columnsHtml(block.columns, width, theme);
      if (block.kind === 'presented-by') return presentedByHtml(block.name, block.logo, block.href);
      if (block.kind === 'divider') return `      <hr style="${HR_STYLE}" />`;
      if (block.kind === 'callout') return calloutHtml(block.paragraphs);
      if (block.kind === 'button') return buttonHtml(block.href, block.label, theme);
      if (block.kind === 'list') {
        const items = block.items.map((item) => `        <li style="${LI_STYLE}">${inline(item)}</li>`);
        return `      <ul style="${UL_STYLE}">\n${items.join('\n')}\n      </ul>`;
      }
      return `      <p style="${P_STYLE}">${block.lines.map(inline).join('<br />')}</p>`;
    })
    .join('\n');
}

export function buildNewsletterEmailHtml({ subject, body, preheader }: NewsletterContent): string {
  return wrapInBrandedEmail({
    title: escapeEmailHtml(subject.trim() || 'CourtTime'),
    preheader: preheader?.trim() ? escapeEmailHtml(preheader.trim()) : undefined,
    bodyHtml: renderNewsletterBodyHtml(body),
    maxWidth: NEWSLETTER_WIDTH,
    headCss: NEWSLETTER_HEAD_CSS,
  });
}

export interface NewsletterLink {
  label: string;
  /** Link/button text written into the draft. */
  text: string;
  href: string;
}

export interface NewsletterLinkGroup {
  title: string;
  links: NewsletterLink[];
}

const site = (path: string) => `${EMAIL_SITE_URL}${path}`;

/** The support console's insert-link buttons. */
export const NEWSLETTER_LINK_GROUPS: NewsletterLinkGroup[] = [
  {
    title: 'Get the app',
    links: [
      { label: 'Get the app (opens the right store)', text: 'Get the CourtTime app', href: site(GET_APP_PATH) },
      { label: 'App Store', text: 'Download on the App Store', href: APP_STORE_URL },
      { label: 'Google Play', text: 'Get it on Google Play', href: PLAY_STORE_URL },
    ],
  },
  {
    title: 'Website',
    links: [
      { label: 'Website', text: 'Visit CourtTime', href: site('/') },
      { label: 'Log in', text: 'Log in to CourtTime', href: site('/login') },
      { label: 'Book a court', text: 'Book a court', href: site('/calendar') },
      { label: 'My reservations', text: 'See your reservations', href: site('/my-reservations') },
      { label: 'Find a hitting partner', text: 'Find a hitting partner', href: site('/hitting-partner') },
      { label: 'Bulletin board', text: 'Open the bulletin board', href: site('/bulletin-board') },
      { label: 'Profile & email settings', text: 'Update your profile', href: site('/profile') },
      { label: 'Blog', text: 'Read the CourtTime blog', href: site('/blog') },
    ],
  },
  {
    title: 'For club admins',
    links: [
      { label: 'Admin dashboard', text: 'Open your admin dashboard', href: site('/admin') },
      { label: 'Member management', text: 'Manage your members', href: site('/admin/members') },
      { label: 'Court management', text: 'Manage your courts', href: site('/admin/courts') },
      { label: 'Bookings', text: 'See club bookings', href: site('/admin/bookings') },
      { label: 'Email blast', text: 'Email your members', href: site('/admin/email-blast') },
      { label: 'Register a new club', text: 'Bring your club to CourtTime', href: site('/register/facility') },
    ],
  },
  {
    title: 'Help',
    links: [
      { label: 'Support page', text: 'Get help', href: site('/support') },
      { label: 'Email Reid', text: 'reidbissell@courttimeapp.com', href: 'mailto:reidbissell@courttimeapp.com' },
    ],
  },
];

/** What an insert button writes into the draft. */
export function newsletterLinkMarkup(link: Pick<NewsletterLink, 'text' | 'href'>, asButton: boolean): string {
  return asButton ? `[button: ${link.text}](${link.href})` : `[${link.text}](${link.href})`;
}

export const APP_BADGES_MARKUP = '{{app-badges}}';
