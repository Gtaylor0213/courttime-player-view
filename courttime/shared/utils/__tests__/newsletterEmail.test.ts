import { describe, expect, it } from 'vitest';
import {
  APP_BADGES_MARKUP,
  NEWSLETTER_LINK_GROUPS,
  buildNewsletterEmailHtml,
  newsletterLinkMarkup,
  parseNewsletterBody,
  renderInline,
  renderNewsletterBodyHtml,
} from '../newsletterEmail';
import { buildAppLaunchEmailHtml } from '../../../src/services/appLaunchEmailTemplate';
import { APP_STORE_URL, PLAY_STORE_URL } from '../appDownload';

describe('newsletter body parsing', () => {
  it('splits paragraphs, headings and bullets', () => {
    const blocks = parseNewsletterBody(`Hello CourtTime Admins,

Intro line one
line two

## New Features

  - **Zoom:** bigger text
  - Requests
    wrap onto a second line
- Third

Best regards,

Reid`);
    expect(blocks).toEqual([
      { kind: 'paragraph', lines: ['Hello CourtTime Admins,'] },
      { kind: 'paragraph', lines: ['Intro line one', 'line two'] },
      { kind: 'heading', text: 'New Features' },
      { kind: 'list', items: ['**Zoom:** bigger text', 'Requests wrap onto a second line', 'Third'] },
      { kind: 'paragraph', lines: ['Best regards,'] },
      { kind: 'paragraph', lines: ['Reid'] },
    ]);
  });

  it('ends a list at an unindented line and handles Windows line breaks', () => {
    expect(parseNewsletterBody('- a\r\n- b\r\nAfter')).toEqual([
      { kind: 'list', items: ['a', 'b'] },
      { kind: 'paragraph', lines: ['After'] },
    ]);
  });

  it('renders a heading with a paragraph directly under it', () => {
    const html = renderNewsletterBodyHtml('## Mobile App Launch\nCourtTime is live.');
    expect(html).toContain('>Mobile App Launch</p>');
    expect(html).toContain('>CourtTime is live.</p>');
    // The first block has no top margin.
    expect(html.indexOf('margin: 0 0 8px')).toBeGreaterThan(-1);
  });
});

describe('newsletter inline formatting', () => {
  it('escapes HTML', () => {
    expect(renderInline('<script>"x" & y</script>')).toBe('&lt;script&gt;&quot;x&quot; &amp; y&lt;/script&gt;');
  });

  it('bolds and links', () => {
    expect(renderInline('**Bold** text')).toBe('<strong>Bold</strong> text');
    const html = renderInline('See [the site](https://www.courttimeapp.com/get-app?a=1&b=2) now');
    expect(html).toContain('href="https://www.courttimeapp.com/get-app?a=1&amp;b=2"');
    expect(html).toContain('>the site</a> now');
  });

  it('links bare URLs and leaves trailing punctuation outside', () => {
    const html = renderInline('Visit https://www.courttimeapp.com/blog.');
    expect(html).toContain('href="https://www.courttimeapp.com/blog"');
    expect(html.endsWith('</a>.')).toBe(true);
  });

  it('refuses javascript: links', () => {
    const html = renderInline('[x](javascript:alert(1))');
    expect(html).not.toContain('<a');
  });
});

describe('newsletter email', () => {
  it('uses the same branded shell as the app launch email', () => {
    const html = buildNewsletterEmailHtml({ subject: 'News & notes', body: 'Hi', preheader: 'Preview <here>' });
    expect(html).toContain('<title>News &amp; notes</title>');
    expect(html).toContain('>Preview &lt;here&gt;</div>');
    const shell = (s: string) => [
      s
        .slice(s.indexOf('<body'), s.indexOf('<div style="background-color: #ffffff'))
        .replace(/<div style="display: none[^]*?<\/div>\n/, '')
        // Newsletters are wider on purpose (see 'newsletter columns and width').
        .replace(/max-width: \d+px; margin: 0 auto/, 'max-width: Wpx; margin: 0 auto'),
      s.slice(s.indexOf('<div style="padding: 16px 8px')),
    ];
    expect(shell(html)).toEqual(shell(buildAppLaunchEmailHtml('Ann')));
    expect(html).toContain('4239 Allenhurst Dr');
    expect(html).toContain('https://www.courttimeapp.com/profile');
  });

  it('leaves out the preview line when there is none', () => {
    expect(buildNewsletterEmailHtml({ subject: 'S', body: 'B' })).not.toContain('display: none');
  });
});

describe('newsletter buttons, badges and insert links', () => {
  it('turns a lone button line into a centered green button', () => {
    const html = renderNewsletterBodyHtml('Intro\n[button: Book a court](https://www.courttimeapp.com/calendar)\nAfter');
    expect(html).toContain('href="https://www.courttimeapp.com/calendar" style="display: inline-block; background-color: #1a5f2a');
    expect(html).toContain('>Book a court</a></p>');
    expect(html).toContain('>Intro</p>');
    expect(html).toContain('>After</p>');
  });

  it('makes a mid-sentence button a plain link and refuses unsafe button links', () => {
    expect(renderInline('Go [button: here](https://x.com) now')).toContain('>here</a> now');
    expect(renderNewsletterBodyHtml('[button: x](javascript:alert(1))')).not.toContain('<a');
  });

  it('renders the store badges block exactly like the app launch email', () => {
    const html = renderNewsletterBodyHtml(`Get it:\n\n${APP_BADGES_MARKUP}\n\nThanks`);
    expect(html).toContain(`href="${APP_STORE_URL}"`);
    expect(html).toContain(`href="${PLAY_STORE_URL}"`);
    const badges = (h: string) => h.slice(h.indexOf('<div style="text-align: center'), h.indexOf('</div>', h.indexOf('<div style="text-align: center')));
    expect(badges(html)).toBe(badges(buildAppLaunchEmailHtml('Ann')));
  });

  it('leaves text without the new markup rendering as before', () => {
    expect(renderNewsletterBodyHtml('[Visit](https://www.courttimeapp.com)')).not.toContain('background-color');
    expect(renderNewsletterBodyHtml('{{something-else}}')).toContain('>{{something-else}}</p>');
  });

  it('every insert link is a safe, renderable link in both forms', () => {
    const links = NEWSLETTER_LINK_GROUPS.flatMap((g) => g.links);
    expect(new Set(links.map((l) => l.href)).size).toBe(links.length);
    for (const link of links) {
      expect(link.href).toMatch(/^(https:\/\/|mailto:)/);
      expect(renderNewsletterBodyHtml(newsletterLinkMarkup(link, false))).toContain(`href="${link.href.replace(/&/g, '&amp;')}"`);
      expect(renderNewsletterBodyHtml(newsletterLinkMarkup(link, true))).toContain('background-color: #1a5f2a');
    }
  });
});

describe('newsletter images, sponsor banner and phone links', () => {
  const PHOTO = 'https://www.courttimeapp.com/newsletter/court.jpg';

  it('renders a lone image line as a full-width photo', () => {
    expect(parseNewsletterBody(`Intro\n![A resurfaced court](${PHOTO})\nAfter`)).toEqual([
      { kind: 'paragraph', lines: ['Intro'] },
      { kind: 'image', alt: 'A resurfaced court', src: PHOTO },
      { kind: 'paragraph', lines: ['After'] },
    ]);
    const html = renderNewsletterBodyHtml(`![A "new" court](${PHOTO})`);
    expect(html).toContain(`<img src="${PHOTO}" alt="A &quot;new&quot; court" width="750"`);
    expect(html).not.toContain('<a');
  });

  it('makes a wrapped image clickable', () => {
    const html = renderNewsletterBodyHtml(`[![Court](${PHOTO})](https://www.courttimeapp.com/go/x?s=players&y=1)`);
    expect(html).toContain('<a href="https://www.courttimeapp.com/go/x?s=players&amp;y=1" style="display: block;" target="_blank"><img');
  });

  it('only loads images from https and refuses unsafe image links', () => {
    expect(renderNewsletterBodyHtml('![x](http://example.com/a.jpg)')).not.toContain('<img');
    expect(renderNewsletterBodyHtml('![x](javascript:alert(1))')).not.toContain('<img');
    expect(renderNewsletterBodyHtml(`[![x](${PHOTO})](javascript:alert(1))`)).not.toContain('href="javascript');
  });

  it('renders the sponsor banner with a logo and link', () => {
    const line = `{{presented-by: Pickle Y'all | https://www.courttimeapp.com/newsletter/logo.png | https://www.courttimeapp.com/go/pickle-yall}}`;
    expect(parseNewsletterBody(line)).toEqual([
      {
        kind: 'presented-by',
        name: "Pickle Y'all",
        logo: 'https://www.courttimeapp.com/newsletter/logo.png',
        href: 'https://www.courttimeapp.com/go/pickle-yall',
      },
    ]);
    const html = renderNewsletterBodyHtml(line);
    expect(html).toContain('>Presented by</p>');
    expect(html).toContain('<a href="https://www.courttimeapp.com/go/pickle-yall"');
    expect(html).toContain(`alt="Pickle Y'all"`);
  });

  it('falls back to the sponsor name and drops unsafe banner URLs', () => {
    expect(parseNewsletterBody('{{presented-by: Acme Courts}}')).toEqual([{ kind: 'presented-by', name: 'Acme Courts' }]);
    expect(parseNewsletterBody('{{presented-by: Acme | javascript:x | javascript:y}}')).toEqual([
      { kind: 'presented-by', name: 'Acme' },
    ]);
    expect(renderNewsletterBodyHtml('{{presented-by: Acme}}')).toContain('>Acme</span>');
  });

  it('allows tel: links and buttons', () => {
    expect(renderInline('Call [(912) 555-0100](tel:+19125550100)')).toContain('href="tel:+19125550100"');
    expect(renderNewsletterBodyHtml('[button: Call us](tel:+19125550100)')).toContain('background-color: #1a5f2a');
  });
});

describe('newsletter shaded boxes and dividers', () => {
  it('groups "> " lines into one box, with a lone ">" starting a new paragraph', () => {
    expect(parseNewsletterBody('Intro\n> **Offer:** one\n> two\n>\n> three\nAfter')).toEqual([
      { kind: 'paragraph', lines: ['Intro'] },
      { kind: 'callout', paragraphs: [['**Offer:** one', 'two'], ['three']] },
      { kind: 'paragraph', lines: ['After'] },
    ]);
    const html = renderNewsletterBodyHtml('> **Offer:** [Call](tel:+19125550100)\n>\n> Second');
    expect(html).toContain('border-left: 4px solid #1a5f2a');
    expect(html).toContain('<strong>Offer:</strong> <a href="tel:+19125550100"');
    expect(html).toContain('<p style="margin: 0;">Second</p>');
  });

  it('renders --- as a divider and leaves bullets alone', () => {
    expect(parseNewsletterBody('a\n---\n- b')).toEqual([
      { kind: 'paragraph', lines: ['a'] },
      { kind: 'divider' },
      { kind: 'list', items: ['b'] },
    ]);
    expect(renderNewsletterBodyHtml('***')).toContain('<hr style=');
  });
});

describe('newsletter columns and width', () => {
  const PHOTO = 'https://www.courttimeapp.com/newsletter/court.jpg';

  it('splits [[columns]] … [[next]] … [[end]] into side-by-side columns', () => {
    expect(parseNewsletterBody('Intro\n[[columns]]\n## Left\nOne\n[[next]]\n- a\n- b\n[[end]]\nAfter')).toEqual([
      { kind: 'paragraph', lines: ['Intro'] },
      { kind: 'columns', columns: ['## Left\nOne', '- a\n- b'] },
      { kind: 'paragraph', lines: ['After'] },
    ]);
    const html = renderNewsletterBodyHtml(`[[columns]]\n![x](${PHOTO})\n[[next]]\nRight\n[[end]]`);
    expect(html.match(/class="nl-col"/g)).toHaveLength(2);
    expect(html).toContain('max-width: 50.0000%');
    // The image is sized to its column, not the whole card.
    expect(html).toContain('width="363"');
    expect(html).toContain('>Right</p>');
  });

  it('caps columns at three and runs to the end of the email without [[end]]', () => {
    const blocks = parseNewsletterBody('[[columns]]\na\n[[next]]\nb\n[[next]]\nc\n[[next]]\nd');
    expect(blocks).toEqual([{ kind: 'columns', columns: ['a', 'b', 'c\n[[next]]\nd'] }]);
  });

  it('renders newsletters 800px wide with phone stacking, other emails stay 560px', () => {
    const html = buildNewsletterEmailHtml({ subject: 'Hi', body: 'Hello' });
    expect(html).toContain('max-width: 800px; margin: 0 auto');
    expect(html).toContain('@media only screen and (max-width: 640px)');
    expect(buildAppLaunchEmailHtml('Ann')).toContain('max-width: 560px; margin: 0 auto');
    expect(buildAppLaunchEmailHtml('Ann')).not.toContain('<style>');
  });
});

describe('newsletter colored sections, headlines and stats', () => {
  it('renders a [[section]] panel whose text, links and buttons follow its colors', () => {
    const body = `[[section: bg=#003593 accent=#ffd101]]
{{eyebrow: Partner spotlight}}
# Big headline
Call [Josh](tel:+19125550100)
[button: Go](https://example.com)
[[/section]]
After`;
    const blocks = parseNewsletterBody(body);
    expect(blocks[0]).toMatchObject({ kind: 'section', spec: { bg: '#003593', accent: '#ffd101' } });
    expect(blocks[1]).toEqual({ kind: 'paragraph', lines: ['After'] });
    const html = renderNewsletterBodyHtml(body);
    expect(html).toContain('background-color: #003593; color: #ffffff;');
    expect(html).toContain('color: #ffd101;">Partner spotlight</p>');
    expect(html).toContain('font-size: 32px');
    expect(html).toContain('href="tel:+19125550100" style="color: #ffd101;');
    // A yellow button on a dark panel gets the panel's color as its text.
    expect(html).toContain('background-color: #ffd101; color: #003593;');
  });

  it('supports dashed coupon panels and ignores colors that are not hex', () => {
    expect(parseNewsletterBody('[[section: bg=red accent=#003593 ink=#003593 border=dashed]]\nx\n[[/section]]')[0]).toEqual({
      kind: 'section',
      spec: { accent: '#003593', ink: '#003593', dashed: true },
      body: 'x',
    });
    expect(renderNewsletterBodyHtml('[[section: bg=#ffd101 border=dashed]]\nx\n[[/section]]')).toContain('border: 3px dashed');
  });

  it('renders a stats row and keeps ## headings unchanged', () => {
    expect(parseNewsletterBody('{{stats: 50+ = Courts built | Family = Owned}}')).toEqual([
      { kind: 'stats', items: [{ value: '50+', label: 'Courts built' }, { value: 'Family', label: 'Owned' }] },
    ]);
    const html = renderNewsletterBodyHtml('{{stats: 50+ = Courts built | Family = Owned}}');
    expect(html.match(/<td /g)).toHaveLength(2);
    expect(html).toContain('>50+</div>');
    expect(parseNewsletterBody('## Plain')).toEqual([{ kind: 'heading', text: 'Plain' }]);
  });
});
