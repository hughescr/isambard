import { describe, test, expect } from 'bun:test';
import { findLinkFindings } from '@/integrations/email/inbound-findings/links';
import type { Finding } from '@/integrations/email/inbound-findings/types';

const WELL_FORMED_WHY = /^[A-Z].{39,}\.$/s;

function spans(findings: Finding[]): { start: number | undefined, end: number | undefined, evidence: string }[] {
    return findings.map(f => ({ start: f.range?.start, end: f.range?.end, evidence: f.evidence }));
}

describe('findLinkFindings: label names a different host', () => {
    test('flags a label that names one site while the link goes to another, with exact offsets', () => {
        const body = 'Your PayPal account paypal.com [https://evil.example/login] ok';
        const findings = findLinkFindings(body);
        expect(findings).toHaveLength(1);
        expect(findings[0]).toStrictEqual({
            kind:      'link-mismatch',
            label:     'suspicious link',
            why:       'The text in front of the link names a different site than the one the link goes to. Phishing mail often shows one site name and links to another.',
            heuristic: true,
            field:     'body',
            range:     { start: 20, end: 59 },
            evidence:  'paypal.com [https://evil.example/login]'
        });
        expect(findings[0].why).toMatch(WELL_FORMED_WHY);
    });

    test('the explanation names neither host: both are in the evidence', () => {
        const [finding] = findLinkFindings('Your account at paypal.com [https://evil.example/login]');
        expect(finding.why).not.toContain('paypal.com');
        expect(finding.why).not.toContain('evil.example');
        expect(finding.evidence).toBe('paypal.com [https://evil.example/login]');
    });

    test('flags a label that is itself a URL for another host', () => {
        const findings = findLinkFindings('https://paypal.com/login [https://evil.example/]');
        expect(spans(findings)).toEqual([{ start: 0, end: 48, evidence: 'https://paypal.com/login [https://evil.example/]' }]);
    });

    test('the same host with a different path is fine', () => {
        expect(findLinkFindings('https://paypal.com/login [https://paypal.com/other]')).toEqual([]);
    });

    test.each([
        ['paypal.com [https://paypal.com/x]'],
        ['www.paypal.com [https://paypal.com/x]'],
        ['paypal.com [https://www.paypal.com/x]'],
        ['PayPal.COM [https://PAYPAL.com/x]'],
        ['paypal.com. [https://paypal.com./x]'],
        ['paypal.com/login [https://paypal.com/x]'],
        ['(paypal.com), [https://paypal.com/x]']
    ])('treats %j as the same host', (body) => {
        expect(findLinkFindings(body)).toEqual([]);
    });

    test('a host the URL parser does not lower-case (a scheme that is not special) is compared in lower case', () => {
        expect(findLinkFindings('sftp://PayPal.COM/x [https://paypal.com/x]')).toEqual([]);
    });

    test('a different subdomain is a different host', () => {
        expect(findLinkFindings('paypal.com [https://login.paypal.com/]')).toHaveLength(1);
    });

    test('strips only a leading www, and only one trailing dot', () => {
        expect(findLinkFindings('paypal.com [https://awww.paypal.com/]')).toHaveLength(1);
        expect(findLinkFindings('paypal.com [https://paypal.www.com/]')).toHaveLength(1);
    });

    test.each([
        ['a bare host followed by a path', 'paypal.com/login [https://evil.example/]'],
        ['a bare host followed by a query', 'paypal.com?x=1 [https://evil.example/]'],
        ['a bare host followed by a fragment', 'paypal.com#top [https://evil.example/]'],
        ['a bare host in parentheses with a comma', 'see (paypal.com), [https://evil.example/]'],
        ['a host with a hyphenated label', 'my-bank.co.uk [https://evil.example/]'],
        ['a host with a digit in it', 'a1.example [https://evil.example/]'],
        ['a punycode top-level domain', 'example.xn--p1ai [https://evil.example/]'],
        ['an upper-case host', 'PAYPAL.COM [https://evil.example/]'],
        ['a quoted host', '"paypal.com" [https://evil.example/]'],
        ['a host in angle brackets and stars', '<*paypal.com*> [https://evil.example/]'],
        ['a host with a trailing exclamation mark', 'paypal.com! [https://evil.example/]'],
        ['a host followed by a colon', 'paypal.com: [https://evil.example/]'],
        ['a host followed by a semicolon', 'paypal.com; [https://evil.example/]'],
        ['a host followed by a question mark', 'paypal.com? [https://evil.example/]'],
        ['an underscore-wrapped host', '_paypal.com_ [https://evil.example/]'],
        ['an ftp URL', 'ftp://paypal.com [https://evil.example/]']
    ])('flags %s', (_name, body) => {
        expect(findLinkFindings(body)).toHaveLength(1);
    });

    test('does not read a label with only a host-like prefix as a host name', () => {
        expect(findLinkFindings('docs.example_v2 [https://downloads.example/]')).toEqual([]);
    });

    test('reads the host of a label whose path contains another URL', () => {
        const body = 'paypal.com/https://good.example/ [https://evil.example/]';
        expect(spans(findLinkFindings(body))).toEqual([{ start: 0, end: body.length, evidence: body }]);
    });

    test('does not read an email address in a label as a host name', () => {
        expect(findLinkFindings('support@paypal.com [https://evil.example/]')).toEqual([]);
    });

    test('reports the first host-like word that differs, from its own offset', () => {
        const body = 'see good.example and bad.example [https://good.example/]';
        expect(spans(findLinkFindings(body))).toEqual([{ start: 21, end: 56, evidence: 'bad.example [https://good.example/]' }]);
    });

    test('reports once per link even when several words differ', () => {
        const body = 'bad.example worse.example [https://good.example/]';
        expect(spans(findLinkFindings(body))).toEqual([{ start: 0, end: 49, evidence: 'bad.example worse.example [https://good.example/]' }]);
    });

    test('a label with no host-like word is not a mismatch', () => {
        expect(findLinkFindings('Click here [https://evil.example/]')).toEqual([]);
        expect(findLinkFindings('e.g. [https://evil.example/]')).toEqual([]);
        expect(findLinkFindings('localhost [https://evil.example/]')).toEqual([]);
        expect(findLinkFindings('1.2.3.4 [https://evil.example/]')).toEqual([]);
        expect(findLinkFindings('a.b [https://evil.example/]')).toEqual([]);
    });

    test.each(['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'csv', 'png', 'jpg', 'jpeg', 'gif', 'json', 'md', 'js', 'html', 'htm'])(
        'a file name ending .%s is not a host name', (extension) => {
            expect(findLinkFindings(`report.${extension} [https://evil.example/]`)).toEqual([]);
        }
    );

    test('a file-like top level domain is judged on its last label only', () => {
        expect(findLinkFindings('pdf.example [https://evil.example/]')).toHaveLength(1);
        expect(findLinkFindings('report.pdf.example [https://evil.example/]')).toHaveLength(1);
        expect(findLinkFindings('report.pdfx [https://evil.example/]')).toHaveLength(1);
    });

    test('a label word with a scheme that cannot be parsed is ignored', () => {
        expect(findLinkFindings('https:// [https://evil.example/]')).toEqual([]);
    });

    test('a label word with a scheme and no host is ignored', () => {
        expect(findLinkFindings('file:///etc/hosts [https://evil.example/]')).toEqual([]);
    });

    test('a host-like word that is not a valid host name is ignored, not a crash', () => {
        expect(findLinkFindings('xn--.example [https://evil.example/]')).toEqual([]);
    });

    test('the label is only the text before the bracket on the same line', () => {
        expect(findLinkFindings('paypal.com\n[https://evil.example/]')).toEqual([]);
        expect(spans(findLinkFindings('intro line\nsecond paypal.com [https://evil.example/]')))
            .toEqual([{ start: 18, end: 52, evidence: 'paypal.com [https://evil.example/]' }]);
    });

    test('the label starts after the previous link on the same line', () => {
        expect(findLinkFindings('a.example [https://a.example/] [https://b.example/]')).toEqual([]);
        expect(spans(findLinkFindings('a.example [https://a.example/] b.example [https://a.example/]')))
            .toEqual([{ start: 31, end: 61, evidence: 'b.example [https://a.example/]' }]);
    });

    test('a link at the very start of the text has no label', () => {
        expect(findLinkFindings('[https://evil.example/]')).toEqual([]);
    });

    test('finds every link in a body', () => {
        const body = 'one.example [https://x.example/]\ntwo.example [https://y.example/]';
        expect(spans(findLinkFindings(body))).toEqual([
            { start: 0,  end: 32, evidence: 'one.example [https://x.example/]' },
            { start: 33, end: 65, evidence: 'two.example [https://y.example/]' }
        ]);
    });

    test('plain brackets and non-URL brackets are not links', () => {
        expect(findLinkFindings('see [1] and [note] and paypal.com [mailto:a@b.example] and [not a link]')).toEqual([]);
    });

    test('an unparsable bracketed URL is neither a match nor a crash', () => {
        expect(findLinkFindings('paypal.com [https://]')).toEqual([]);
        expect(findLinkFindings('paypal.com [https://:80/]')).toEqual([]);
    });
});

describe('findLinkFindings: link properties', () => {
    test('flags a user name in the link, the bank.com@evil.example trick', () => {
        const body = 'Sign in [https://bank.com@evil.example/]';
        const findings = findLinkFindings(body);
        expect(findings).toHaveLength(1);
        expect(findings[0]).toStrictEqual({
            kind:      'link-mismatch',
            label:     'suspicious link',
            why:       'This link has a user name or password in front of the host name, so that what comes before the @ can pass for the site while the link really goes to the host after it.',
            heuristic: true,
            field:     'body',
            range:     { start: 9, end: 39 },
            evidence:  'https://bank.com@evil.example/'
        });
        expect(findings[0].why).toMatch(WELL_FORMED_WHY);
    });

    test('flags a password in the link', () => {
        expect(findLinkFindings('Sign in [https://:secret@evil.example/]')).toHaveLength(1);
        expect(findLinkFindings('Sign in [https://user:secret@evil.example/]')).toHaveLength(1);
    });

    test('an @ after the host does not count as user-info', () => {
        expect(findLinkFindings('Sign in [https://evil.example/path@x]')).toEqual([]);
    });

    test.each([
        ['an IPv4 address', 'http://192.168.0.1/login'],
        ['a decimal IPv4 address', 'http://2130706433/'],
        ['a short IPv4 address', 'http://127.1/'],
        ['a hexadecimal IPv4 address', 'http://0x7f.0.0.1/'],
        ['an IPv6 address', 'http://[::1]/x'],
        ['an IPv6 address with a port', 'https://[2001:db8::1]:8443/']
    ])('flags %s as the host', (_name, url) => {
        const findings = findLinkFindings(`Open [${url}]`);
        expect(findings).toHaveLength(1);
        expect(findings[0]).toMatchObject({ kind: 'link-mismatch', heuristic: true, range: { start: 6, end: 6 + url.length }, evidence: url });
        expect(findings[0].why).toBe('This link goes to a raw IP address instead of a named site. Legitimate mail rarely links that way.');
    });

    test('a name that merely looks like numbers is not an IP address', () => {
        expect(findLinkFindings('Open [https://192.168.0.1.example/]')).toEqual([]);
        expect(findLinkFindings('Open [https://1234.example/]')).toEqual([]);
    });

    test.each([
        ['a punycode host', 'https://xn--pypal-4ve.example/'],
        ['a punycode subdomain', 'https://login.xn--pypal-4ve.example/'],
        ['a punycode top-level domain', 'https://shop.xn--p1ai/'],
        ['an internationalised host, which becomes punycode', 'https://b\u{00FC}cher.example/']
    ])('flags %s', (_name, url) => {
        const findings = findLinkFindings(`Open [${url}]`);
        expect(findings).toHaveLength(1);
        expect(findings[0]).toMatchObject({ range: { start: 6, end: 6 + url.length }, evidence: url, heuristic: true });
        expect(findings[0].why).toBe("This link's host name is written in punycode, which is how look-alike characters get into a name that seems familiar.");
    });

    test('xn-- elsewhere than at the start of a host label is not punycode', () => {
        expect(findLinkFindings('Open [https://notxn--a.example/]')).toEqual([]);
        expect(findLinkFindings('Open [https://example.com/xn--x]')).toEqual([]);
        expect(findLinkFindings('Open [https://example.com/?q=a.xn--b]')).toEqual([]);
    });

    test('an ordinary link has no findings', () => {
        expect(findLinkFindings('Docs [https://docs.example.com/page?x=1#top] and https://plain.example/')).toEqual([]);
    });

    test('one link can have several findings, in order of position', () => {
        const body = 'bank.com [https://bank.com@xn--pypal-4ve.example/]';
        const findings = findLinkFindings(body);
        expect(findings.map(f => (f.why.includes('user name') ? 'userinfo' : 'other'))).toEqual(['other', 'userinfo', 'other']);
        expect(findings.map(f => f.why.includes('punycode'))).toEqual([false, false, true]);
        expect(findings[0].range).toEqual({ start: 0, end: 50 });
        expect(findings[1].range).toEqual({ start: 10, end: 49 });
        expect(findings[2].range).toEqual({ start: 10, end: 49 });
    });
});

describe('findLinkFindings: spaces inside the brackets and bracketed labels', () => {
    test('spaces just inside the brackets are trimmed, and the offsets stay raw', () => {
        const body = 'example.test [ https://other.test/ ]';
        expect(spans(findLinkFindings(body))).toEqual([{ start: 0, end: body.length, evidence: body }]);
    });

    test('tabs just inside the brackets are trimmed too, and a finding about the URL covers the URL alone', () => {
        const body = 'Open [\t http://192.168.0.1/x \t]';
        expect(spans(findLinkFindings(body))).toEqual([{ start: 8, end: 8 + 'http://192.168.0.1/x'.length, evidence: 'http://192.168.0.1/x' }]);
    });

    test.each([
        ['before', 'example.test [\thttps://other.test/]'],
        ['after', 'example.test [https://other.test/\t]'],
        ['on both sides', 'example.test [\t \thttps://other.test/\t \t]']
    ])('a tab %s the URL inside the brackets still makes a bracketed URL, so the label counts', (_where, body) => {
        expect(spans(findLinkFindings(body))).toEqual([{ start: 0, end: body.length, evidence: body }]);
    });

    test('the user-info reason comes before the raw-address reason, and both are given for one URL', () => {
        const body = 'Go to http://user@192.168.0.1/ now';
        const findings = findLinkFindings(body);
        expect(findings.map(f => f.why.slice(0, 20))).toEqual(['This link has a user', 'This link goes to a ']);
        expect(new Set(findings.map(f => f.evidence))).toEqual(new Set(['http://user@192.168.0.1/']));
    });

    test('all three reasons about one URL come in the order user-info, raw address, punycode', () => {
        const findings = findLinkFindings('[http://user@192.168.0.1/] and http://u@xn--e1afmkfd.test/');
        expect(findings.map(f => f.why.slice(0, 20))).toEqual(['This link has a user', 'This link goes to a ', 'This link has a user', "This link's host nam"]);
    });

    test('a bare URL loses every sentence-ending character after it, not just the last', () => {
        const findings = findLinkFindings('See http://user@evil.example/path). Thanks');
        expect(findings.map(f => f.evidence)).toEqual(['http://user@evil.example/path']);
    });

    test('a newline inside the brackets is not a trimmed space', () => {
        expect(findLinkFindings('example.test [\nhttps://other.test/]')).toEqual([]);
        expect(findLinkFindings('example.test [https://other.test/\n]')).toEqual([]);
    });

    test('a space in the middle of the URL means it is not a bracketed URL', () => {
        expect(findLinkFindings('example.test [https://other.test/ more]')).toEqual([]);
    });

    test('a bracketed URL that is not closed is still checked as a bare URL', () => {
        expect(spans(findLinkFindings('Sign in [https://bank.com@evil.example/ now]'))).toEqual([
            { start: 9, end: 9 + 'https://bank.com@evil.example/'.length, evidence: 'https://bank.com@evil.example/' }
        ]);
    });

    test('a label that is itself one bracketed token is still read as the label', () => {
        const body = '[example.test] [https://other.test/]';
        expect(spans(findLinkFindings(body))).toEqual([{ start: 1, end: body.length, evidence: 'example.test] [https://other.test/]' }]);
    });

    test('a bracket that is not a recognised URL does not end the label', () => {
        const body = '[a] [b.example] [https://other.test/]';
        expect(spans(findLinkFindings(body))).toEqual([{ start: 5, end: body.length, evidence: 'b.example] [https://other.test/]' }]);
        expect(spans(findLinkFindings('see [1] and paypal.com [https://evil.example/]'))).toEqual([{ start: 12, end: 46, evidence: 'paypal.com [https://evil.example/]' }]);
    });

    test('the label starts only after a recognised bracketed URL, not after a bare URL', () => {
        expect(findLinkFindings('a.example [https://a.example/] [https://b.example/]')).toEqual([]);
        expect(spans(findLinkFindings('https://paypal.com/ [https://evil.example/]'))).toEqual([{ start: 0, end: 43, evidence: 'https://paypal.com/ [https://evil.example/]' }]);
    });

    test('an unparsable bracketed URL still ends the label of the next link', () => {
        expect(findLinkFindings('a.example [https://] [https://b.example/]')).toEqual([]);
    });

    test('labels follow line starts across several lines', () => {
        const body = 'a.example [https://a.example/]\nb.example [https://c.example/]\nd.example [https://d.example/]\nplain [https://e.example/]';
        expect(spans(findLinkFindings(body))).toEqual([{ start: 31, end: 61, evidence: 'b.example [https://c.example/]' }]);
    });

    test('the cursor survives several newlines before one link and none after it', () => {
        const body = 'one\ntwo\nthree four.example [https://other.test/] tail';
        expect(spans(findLinkFindings(body))).toEqual([{ start: 14, end: 48, evidence: 'four.example [https://other.test/]' }]);
    });
});

describe('findLinkFindings: letters outside ASCII in a label host', () => {
    test('a label host written with accented letters is compared with the URL host', () => {
        const body = 'ex\u{00E4}mple.test [https://other.test/]';
        expect(spans(findLinkFindings(body))).toEqual([{ start: 0, end: body.length, evidence: body }]);
    });

    test('the same accented host in the label and the link is no mismatch, whatever the case or form of the link: only the punycode host is reported', () => {
        const punycode = "This link's host name is written in punycode, which is how look-alike characters get into a name that seems familiar.";
        expect(findLinkFindings('EX\u{00C4}MPLE.test [https://xn--exmple-cua.test/]').map(f => f.why)).toEqual([punycode]);
        expect(findLinkFindings('ex\u{00E4}mple.test [https://xn--exmple-cua.test/]').map(f => f.why)).toEqual([punycode]);
        expect(findLinkFindings('xn--exmple-cua.test [https://ex\u{00E4}mple.test/]').map(f => f.why)).toEqual([punycode]);
    });

    test('a decomposed accent (a letter and a combining mark) is read as the same host', () => {
        expect(findLinkFindings('exa\u{0308}mple.test [https://xn--exmple-cua.test/]').map(f => f.why)).toHaveLength(1);
    });

    test.each([
        ['B\u{00FC}cher [https://b\u{00FC}cher.de/]'],
        ['b\u{00FC}cher.de [https://b\u{00FC}cher.de/]'],
        ['Visit B\u{00DC}CHER.de [https://b\u{00FC}cher.de/]']
    ])('is not a link mismatch when the label and the link name the same accented host: %j', (body) => {
        const findings = findLinkFindings(body);
        expect(findings).toHaveLength(1);
        expect(findings[0].why).toContain('punycode');
    });

    test('a label host in another script is compared too', () => {
        const body = '\u{043F}\u{0440}\u{0438}\u{043C}\u{0435}\u{0440}.\u{0440}\u{0444} [https://other.test/]';
        expect(findLinkFindings(body)).toHaveLength(1);
    });

    test('ordinary words with accents, and words ending in a dot, are not host names', () => {
        expect(findLinkFindings('Gr\u{00FC}\u{00DF}e [https://a.example/]')).toEqual([]);
        expect(findLinkFindings('\u{00DC}ber. [https://a.example/]')).toEqual([]);
        expect(findLinkFindings('caf\u{00E9}.fr [https://a.example/]')).toHaveLength(1);
        expect(findLinkFindings('caf\u{00E9}.\u{00E9} [https://a.example/]')).toEqual([]);
    });
});

describe('findLinkFindings: bare URLs', () => {
    test('a bare URL with a user name is flagged, from its own offset', () => {
        const body = 'Sign in at https://bank.com@evil.example/ now';
        expect(spans(findLinkFindings(body))).toEqual([{ start: 11, end: 41, evidence: 'https://bank.com@evil.example/' }]);
    });

    test('a bare URL with a raw IP address or punycode host is flagged', () => {
        expect(findLinkFindings('go to http://192.168.0.1/login').map(f => f.why.includes('IP address'))).toEqual([true]);
        expect(findLinkFindings('go to https://xn--pypal-4ve.example/').map(f => f.why.includes('punycode'))).toEqual([true]);
        expect(spans(findLinkFindings('go to http://[::1]/x now'))).toEqual([{ start: 6, end: 20, evidence: 'http://[::1]/x' }]);
    });

    test.each([
        ['a full stop', 'see https://bank.com@evil.example/.'],
        ['a comma', 'see https://bank.com@evil.example/, then'],
        ['a bracket and a full stop', 'see (https://bank.com@evil.example/).'],
        ['a quote and an angle bracket', 'see <https://bank.com@evil.example/>'],
        ['an exclamation mark, a question mark, a colon and a semicolon', 'see https://bank.com@evil.example/?;:!'],
        ['an apostrophe', "see 'https://bank.com@evil.example/'"],
        ['a double quote', 'see "https://bank.com@evil.example/"']
    ])('leaves out %s that ends the sentence', (_name, body) => {
        const [finding] = findLinkFindings(body);
        expect(finding.evidence.startsWith('https://bank.com@evil.example/')).toBe(true);
        expect(finding.evidence.length).toBeLessThanOrEqual('https://bank.com@evil.example/?'.length);
        const start = body.indexOf('https://');
        expect(finding.range).toEqual({ start, end: start + finding.evidence.length });
    });

    test('does not confuse a named SFTP host ending in numeric labels with an IP address', () => {
        expect(findLinkFindings('sftp://docs.192.0.2.1/')).toEqual([]);
    });

    test('ordinary bare URLs have no findings', () => {
        expect(findLinkFindings('See https://docs.example.com/page?x=1#top, http://plain.example/ and ftp://files.example/a.txt.')).toEqual([]);
    });

    test('a bare URL has no label to mismatch', () => {
        expect(findLinkFindings('paypal.com https://evil.example/')).toEqual([]);
    });

    test('a bracketed URL is read once, not again as a bare URL', () => {
        expect(findLinkFindings('Sign in [https://bank.com@evil.example/]')).toHaveLength(1);
    });

    test('a URL inside another URL is not read twice', () => {
        expect(findLinkFindings('[https://a.example/?u=http://192.168.0.1/]')).toEqual([]);
        expect(findLinkFindings('https://a.example/?u=http://192.168.0.1/')).toEqual([]);
    });

    test('a scheme glued to a digit has no scheme, and nothing glued to letters is skipped', () => {
        expect(findLinkFindings('1https://bank.com@evil.example/')).toEqual([]);
        expect(findLinkFindings('linkhttps://bank.com@evil.example/')).toHaveLength(1);
    });

    test('a URL that starts right where a bracketed one ends is read', () => {
        expect(spans(findLinkFindings('[https://a.example/]https://u@evil.example/'))).toEqual([{ start: 20, end: 43, evidence: 'https://u@evil.example/' }]);
    });

    test('an IPv6 host may be in capitals', () => {
        expect(spans(findLinkFindings('go http://[2001:DB8::1]/ now'))).toEqual([{ start: 3, end: 24, evidence: 'http://[2001:DB8::1]/' }]);
    });

    test('a bare scheme with nothing after it is not a URL', () => {
        expect(findLinkFindings('open https:// now, or ftp://')).toEqual([]);
    });
});

describe('findLinkFindings: URLs too long to check', () => {
    const PREFIX = 'https://a.example/';
    const pad = (length: number): string => `${PREFIX}${'p'.repeat(length - PREFIX.length)}`;
    const TOO_LONG = "This link's address is too long to check, so where it goes was not checked.";

    test('2048 units are parsed, and 2049 are not', () => {
        expect(findLinkFindings(`[https://u@a.example/${'p'.repeat(2048 - 'https://u@a.example/'.length)}]`).map(f => f.why)).toEqual([
            'This link has a user name or password in front of the host name, so that what comes before the @ can pass for the site while the link really goes to the host after it.'
        ]);
        const url = `https://u@a.example/${'p'.repeat(2049 - 'https://u@a.example/'.length)}`;
        const findings = findLinkFindings(`[${url}]`);
        expect(findings).toStrictEqual([{
            kind:      'link-mismatch',
            label:     'suspicious link',
            why:       TOO_LONG,
            heuristic: true,
            field:     'body',
            range:     { start: 1, end: 1 + 2049 },
            evidence:  url.slice(0, 255)
        }]);
        expect(findings[0].evidence).toHaveLength(255);
    });

    test('a URL of exactly 2048 units is parsed, and an ordinary one has no finding', () => {
        expect(findLinkFindings(`[${pad(2048)}]`)).toEqual([]);
    });

    test('a too-long URL is not checked for a label mismatch or for its host', () => {
        const url = `https://192.168.0.1/${'p'.repeat(2100)}`;
        expect(findLinkFindings(`paypal.com [${url}]`).map(f => f.why)).toEqual([TOO_LONG]);
    });

    test('a too-long URL still ends the label of the next link', () => {
        expect(findLinkFindings(`a.example [${pad(2049)}] [https://b.example/]`).map(f => f.why)).toEqual([TOO_LONG]);
    });

    test('a bare URL is judged the same way', () => {
        expect(findLinkFindings(`see ${pad(2048)} now`)).toEqual([]);
        const findings = findLinkFindings(`see ${pad(2049)} now`);
        expect(findings.map(f => [f.why, f.range])).toEqual([[TOO_LONG, { start: 4, end: 4 + 2049 }]]);
    });

    test('a very long URL in brackets is reported whatever its size', () => {
        const findings = findLinkFindings(`x [${pad(100_000)}]`);
        expect(findings.map(f => [f.why, f.range])).toEqual([[TOO_LONG, { start: 3, end: 3 + 100_000 }]]);
    });
});

describe('findLinkFindings: the cap on findings', () => {
    test('500 findings are all listed, with no notice', () => {
        const findings = findLinkFindings('Open [http://192.168.0.1/] '.repeat(500));
        expect(findings).toHaveLength(500);
        expect(findings.every(f => f.kind === 'link-mismatch')).toBe(true);
    });

    test('a 501st is counted in one notice that says where it is', () => {
        const unit = 'Open [http://192.168.0.1/] ';
        const findings = findLinkFindings(unit.repeat(501));
        expect(findings).toHaveLength(501);
        expect(findings[499].range!.start).toBe(499 * unit.length + 6);
        expect(findings[500]).toStrictEqual({
            kind:      'analysis-incomplete',
            label:     'unchecked part',
            why:       'Only the first 500 suspicious links are listed. 1 more suspicious link was not listed.',
            heuristic: false,
            field:     'body',
            range:     { start: 500 * unit.length + 6, end: 500 * unit.length + 6 + 'http://192.168.0.1/'.length },
            evidence:  ''
        });
    });
});

describe('findLinkFindings: hostile input', () => {
    test('never throws on odd text', () => {
        expect(() => findLinkFindings('')).not.toThrow();
        expect(() => findLinkFindings('[')).not.toThrow();
        expect(() => findLinkFindings(']]][[[')).not.toThrow();
        expect(() => findLinkFindings('\uD800 [https://\uDC00/]')).not.toThrow();
    });

    test('a very long run of opening brackets does not backtrack', () => {
        expect(findLinkFindings('[http://'.repeat(25_000))).toEqual([]);
    });

    test('a very long label word is handled in linear time', () => {
        expect(findLinkFindings(`${'x'.repeat(100_000)} [https://a.example/]`)).toEqual([]);
        expect(findLinkFindings(`${'a.'.repeat(50_000)} [https://a.example/]`)).toEqual([]);
        expect(findLinkFindings(`${'a.'.repeat(50_000)}a! [https://a.example/]`)).toEqual([]);
    });

    test('a very long run of punctuation around a label word is trimmed in linear time', () => {
        const dots = '.'.repeat(100_000);
        expect(findLinkFindings(`${dots}x${dots} [https://a.example/]`)).toEqual([]);
        expect(findLinkFindings(`${dots}paypal.com${dots} [https://a.example/]`)).toHaveLength(1);
    });

    test('a very long URL without a closing bracket is read as a bare URL, which is too long to check', () => {
        const findings = findLinkFindings(`paypal.com [https://${'a'.repeat(100_000)}`);
        expect(findings.map(f => ({ start: f.range!.start, end: f.range!.end, evidence: f.evidence.length }))).toEqual([{ start: 12, end: 100_020, evidence: 255 }]);
    });

    test('many links on one line stay linear: 500 are listed and the rest are counted', () => {
        const body = 'a.example [https://b.example/] '.repeat(2000);
        const findings = findLinkFindings(body);
        expect(findings).toHaveLength(501);
        expect(findings[500].kind).toBe('analysis-incomplete');
        expect(findings[500].why).toBe('Only the first 500 suspicious links are listed. 1500 more suspicious links were not listed.');
    });

    test('many links with a label that names nothing are all read and none is reported', () => {
        expect(findLinkFindings('go [https://example.test/] '.repeat(20_000))).toEqual([]);
    });

    test('a link in brackets that is over a million characters long is reported, not skipped', () => {
        const findings = findLinkFindings(`x [https://${'a'.repeat(1_300_000)}.example/]`);
        expect(findings).toHaveLength(1);
        expect(findings[0].range).toEqual({ start: 3, end: 3 + 'https://'.length + 1_300_000 + '.example/'.length });
    });
});
